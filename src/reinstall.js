import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { localPackage } from './source.js'
import { backup } from './backup.js'
import { inspectArchive } from './archive.js'
import { clientRestartNeeded, componentTarget, stageComponent } from './workspace.js'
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

/** 整包走原生安装器、兼容性检查和脚本审批。单组件不参与依赖解析，也不修改 Profile 清单。 */
async function installBundle(manager, target, source, report) {
  const { archive, enabled, file } = target
  await runPnpm(manager, ['add', file], report, archive.expected)
  const [installed] = await manager.listBundles({ names: [archive.expected.name] })
  if (installed?.error || installed?.source !== source || installed.enabled !== enabled) {
    throw new Error(installed?.error?.code ?? 'Installation changed the profile')
  }
}

/** DSH 的 change 持有与 CLI 共用的写锁，结算时清缓存并通知所有管理页。 */
export async function reinstall(ctx, name, source, report, ownerSource, cliSignal) {
  const manager = ctx.pluginManager
  const component = ownerSource !== undefined
  let failure = 'unchanged'
  let backupPath
  let rebuild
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
        if (component && clientRestartNeeded(manager, target)) change.application = 'restart-required'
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
  return { status: result.application === 'restart-required' ? 'restart' : target.enabled ? 'applied' : 'disabled',
    version: result.version, reason: result.restartReason, owner }
}
