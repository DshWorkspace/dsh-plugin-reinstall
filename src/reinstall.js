import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { localPackage } from './source.js'
import { backup } from './backup.js'
import { inspectArchive } from './archive.js'

/** 复用 DSH 安装完成时的配置队列，包含要求重启的判断和实际激活检查。 */
function applyFiles(manager, name, enabled) {
  return manager.configure(() => manager.publishAndReload(enabled ? manager.bundleRows(name).map(row => row.id) : []))
}

/** 回退时重装器自己可能已被卸载。用仍持有写锁的管理器订阅本次命令的日志，
 * 并在命令结束时显式解除订阅，避免在旧插件上下文里创建 effect。 */
async function runPnpm(manager, args, report, expected) {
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

/** DSH 的 change 持有与 CLI 共用的写锁，结算时清缓存并通知所有管理页。
 * runPnpm 沿用宿主安装器、兼容性检查和脚本审批。仅替代 installBundle 的重复来源处理。 */
export async function reinstall(ctx, name, source, report) {
  const manager = ctx.pluginManager
  let failure = 'unchanged'
  let backupPath
  let enabled
  const result = await manager.change(async change => {
    report?.({ phase: 'checking' })
    const [pkg] = await manager.listBundles({ names: [name] })
    if (!localPackage(pkg) || pkg.source !== source) throw new Error('Installation source unavailable or changed')
    enabled = pkg.enabled
    const file = pkg.source.slice('file:'.length)
    const archive = await inspectArchive(file, name)
    report?.({ phase: 'backingUp' })
    const saved = await backup(ctx.profileContext.dir, name, manager)
    let applying = false
    try {
      report?.({ phase: 'installing' })
      await runPnpm(manager, ['add', file], report, archive.expected)
      report?.({ phase: 'verifying' })
      await archive.verify(saved.target)
      const [installed] = await manager.listBundles({ names: [name] })
      if (installed?.error || installed?.source !== source || installed.enabled !== enabled) {
        throw new Error(installed?.error?.code ?? 'Installation changed the profile')
      }
      change.stage = 'enable'
      change.bundle = name
      change.version = installed.version
      report?.({ phase: 'applying' })
      applying = true
      Object.assign(change, await applyFiles(manager, name, enabled))
    } catch (error) {
      try {
        report?.({ phase: 'restoring' })
        await saved.restore()
        // 先放回旧包，再按原锁文件恢复依赖。仅凭清单会重新解析已被覆盖的本地归档。
        if (!saved.hasLockfile) throw new Error('Cannot restore dependencies without the original pnpm-lock.yaml')
        await runPnpm(manager, ['install', '--frozen-lockfile'], report)
        if (applying) {
          const recovery = await applyFiles(manager, name, enabled)
          if (recovery.restartReason) throw new Error(recovery.restartReason)
        }
        failure = 'restored'
      } catch (recovery) {
        backupPath = saved.path
        failure = 'recoveryFailed'
        throw new Error(error.message + ' — ' + recovery.message)
      }
      throw error
    } finally {
      if (!backupPath) await rm(saved.path, { recursive: true, force: true }).catch(error => ctx.logger.warn(error))
    }
  }, { stage: 'install', target: name }, 'install')
  if (result.application === 'failed') return { status: failure, message: result.error?.diagnostic ?? result.error?.code, backupPath }
  return { status: result.application === 'restart-required' ? 'restart' : enabled ? 'applied' : 'disabled',
    version: result.version, reason: result.restartReason }
}
