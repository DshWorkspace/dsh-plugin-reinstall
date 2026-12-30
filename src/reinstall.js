import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { localPackage } from './source.js'
import { backup } from './backup.js'
import { inspectArchive } from './archive.js'
import { componentTarget, stageComponent } from './workspace.js'
import { backupComponent } from './component-files.js'

/** 回退时重装器自己可能已被卸载。用仍持有写锁的管理器订阅本次命令的日志，
 * 并在命令结束时显式解除订阅，避免在旧插件上下文里创建 effect。 */
export async function runPnpm(manager, args, report, expected) {
  const requestId = randomUUID()
  const stop = report && manager.ownerContext.on('plugin-manager/install-log', chunk => {
    if (chunk.requestId !== requestId) return
    const { argv, cwd, text, exitCode } = chunk
    report({ log: { command: argv.join(' '), cwd, output: text, exitCode } })
  })
  try {
    const run = await manager.runPnpm(args, undefined, requestId, expected)
    if (run.exitCode !== 0 || run.timedOut) {
      // DSH 对找不到的本地依赖可能只报告 unknown，保留 pnpm 原因供开发者定位。
      const diagnostic = run.output.split(/\r?\n/).find(line => /^\[E|^.*ERR_PNPM|^dsh: installation rejected/.test(line))
      throw new Error(diagnostic ?? run.unmet ?? run.kind ?? run.logPath)
    }
  } finally {
    stop?.()
  }
}

async function bundleTarget(manager, name, source) {
  const [pkg] = await manager.listBundles({ names: [name] })
  if (!localPackage(pkg) || pkg.source !== source) throw new Error('Installation source unavailable or changed')
  const file = source.slice('file:'.length)
  const archive = await inspectArchive(file, name)
  if (!archive.manifest.dsh?.bundle?.patch) throw new Error('Missing dsh.bundle.patch')
  return { file, archive, enabled: pkg.enabled }
}

/** 整包走原生安装器、兼容性检查和脚本审批。单组件不运行 pnpm，也不修改 Profile 清单。 */
async function installBundle(manager, target, source, report) {
  const { archive, enabled, file } = target
  await runPnpm(manager, ['add', file], report, archive.expected)
  const [installed] = await manager.listBundles({ names: [archive.expected.name] })
  if (installed?.error || installed?.source !== source || installed.enabled !== enabled) {
    throw new Error(installed?.error?.code ?? 'Installation changed the profile')
  }
}

/** 仅替换 Client 时，DSH 的 rebuilt 会沿用旧 external。Host 已重载时通常已同步。
 * 仍有差异才在 HMR 队列内复用 DSH 的清单重读和发布流程，不代为停用组件。 */
async function syncClientModules(ctx, { enabled, name, installed, archive }) {
  const client = archive.manifest.dsh.client
  if (!enabled || !client) return true
  const matches = row => isDeepStrictEqual(row.external ?? [], client.external ?? [])
  try {
    const modules = ctx.get('clientModules')
    const current = () => modules?.graph().entries.find(entry => entry.id === name)
    const live = current()
    if (!live) return matches(installed.dsh.client)
    if (matches(live)) return true

    // 0.3 / 0.4 暂无公开的清单刷新入口。flush 会消费整个队列，不能抢走其他行。
    const { dirty } = modules
    if (!(dirty instanceof Set) || dirty.size || typeof modules.flush !== 'function') return false
    let failed = false
    dirty.add(name)
    try {
      await modules.flush(error => {
        failed = true
        ctx.logger?.warn(error)
      })
    } finally {
      // 接口异常时撤销本次标记，保留 DSH 自己排队的新事件。
      if (!modules.flushQueued) dirty.delete(name)
    }
    const updated = current()
    return !failed && !!updated && matches(updated)
  } catch (error) {
    // 文件已核验且原生应用成功，无法确认清单时只提示用户重新启用这一行。
    ctx.logger?.warn(error)
    return false
  }
}

/** DSH 的 change 持有与 CLI 共用的写锁，结算时清缓存并通知所有管理页。 */
export async function reinstall(ctx, name, source, report, ownerSource, cliSignal) {
  const manager = ctx.pluginManager
  const component = ownerSource !== undefined
  let failure = 'unchanged'
  let backupPath
  let rebuild
  let reenable = false
  let target
  const result = await manager.change(async change => {
    cliSignal?.throwIfAborted()
    report?.({ phase: 'checking' })
    target = component ? await componentTarget(ctx, source, ownerSource, name, !!cliSignal) : await bundleTarget(manager, name, source)
    const { enabled, archive } = target
    const dir = ctx.profileContext.dir
    report?.({ phase: 'backingUp' })
    const saved = component ? await backupComponent(dir, target) : await backup(dir, name, manager)
    // 单组件文件替换和回退共用一次 HMR 队列操作。整包仍在 pnpm 完成后才进入队列。
    const reload = () => component ? manager.publishAndReload(enabled ? [name] : [])
      : manager.configure(() => manager.publishAndReload(enabled ? manager.bundleRows(name).map(row => row.id) : []))
    const apply = async () => {
      // CLI 可能在等待文件锁或 HMR 队列时离开。写入开始后必须完整提交或恢复。
      cliSignal?.throwIfAborted()
      let applying = false
      try {
        report?.({ phase: component ? 'replacing' : 'installing' })
        if (component) await saved.install()
        else await saved.install(() => installBundle(manager, target, source, report))
        report?.({ phase: 'verifying' })
        await archive.verify(saved.target)
        change.stage = 'enable'
        change.bundle = target.owner ?? name
        change.version = archive.expected.version
        report?.({ phase: 'applying' })
        applying = true
        Object.assign(change, await reload())
        if (component && !change.restartReason && change.application !== 'restart-required') {
          reenable = !await syncClientModules(manager.ownerContext, target)
        }
      } catch (error) {
        try {
          report?.({ phase: 'restoring' })
          await saved.restore()
          if (!component) {
            // 先放回旧包，再按原锁文件恢复依赖。仅凭清单会重新解析已被覆盖的本地归档。
            if (!saved.hasLockfile) throw new Error('Cannot restore dependencies without the original pnpm-lock.yaml')
            await runPnpm(manager, ['install', '--frozen-lockfile'], report)
          }
          if (applying) {
            const recovery = await reload()
            if (recovery.restartReason) throw new Error(recovery.restartReason)
          }
          failure = 'restored'
        } catch (recovery) {
          backupPath = saved.path
          failure = 'recoveryFailed'
          throw new Error(error.message + ' — ' + recovery.message)
        }
        throw error
      }
    }
    try {
      if (component) {
        try {
          await stageComponent(target, saved.staged)
        } catch (error) {
          rebuild = true
          throw error
        }
        await manager.configure(apply)
      } else await apply()
    } finally {
      if (!backupPath) await rm(saved.path, { recursive: true, force: true }).catch(error => ctx.logger.warn(error))
    }
  }, { stage: 'install', target: name }, 'install')
  const owner = target?.owner
  if (result.application === 'failed') return { status: failure, message: result.error?.diagnostic ?? result.error?.code, backupPath, rebuild, owner }
  let status = target.enabled ? 'applied' : 'disabled'
  if (result.application === 'restart-required') status = 'restart'
  else if (reenable) status = 'reenable'
  return { status, version: result.version, reason: result.restartReason, owner }
}
