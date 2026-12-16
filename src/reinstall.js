import { rm } from 'node:fs/promises'
import { localPackage } from './source.js'
import { backup } from './backup.js'
import { inspectArchive } from './archive.js'

/** 复用 DSH 安装完成时的配置队列，包含要求重启的判断和实际激活检查。 */
function applyFiles(manager, name, enabled) {
  return manager.configure(() => manager.publishAndReload(enabled ? manager.bundleRows(name).map(row => row.id) : []))
}

/** DSH 的 change 持有与 CLI 共用的写锁，结算时清缓存并通知所有管理页。
 * runPnpm 沿用宿主安装器、兼容性检查和脚本审批。仅替代 installBundle 的重复来源处理。 */
export async function reinstall(ctx, name, source) {
  const manager = ctx.pluginManager
  let failure = 'unchanged'
  let backupPath
  let enabled
  const result = await manager.change(async change => {
    const [pkg] = await manager.listBundles({ names: [name] })
    if (!localPackage(pkg) || pkg.source !== source) throw new Error('Installation source unavailable or changed')
    enabled = pkg.enabled
    const file = pkg.source.slice('file:'.length)
    const archive = await inspectArchive(file, name)
    const saved = await backup(ctx.profileContext.dir, name, manager)
    let applying = false
    try {
      const run = await manager.runPnpm(['add', file], undefined, undefined, archive.expected)
      if (run.exitCode !== 0 || run.timedOut) {
        // DSH 对找不到的本地依赖可能只报告 unknown，保留 pnpm 原因供开发者定位。
        const diagnostic = run.output.split(/\r?\n/).find(line => /^\[E|^.*ERR_PNPM|^dsh: installation rejected/.test(line))
        throw new Error(diagnostic ?? run.unmet ?? run.kind ?? run.logPath)
      }
      await archive.verify(saved.target)
      const [installed] = await manager.listBundles({ names: [name] })
      if (installed?.error || installed?.source !== source || installed.enabled !== enabled) {
        throw new Error(installed?.error?.code ?? 'Installation changed the profile')
      }
      change.stage = 'enable'
      change.bundle = name
      change.version = installed.version
      applying = true
      Object.assign(change, await applyFiles(manager, name, enabled))
    } catch (error) {
      try {
        await saved.restore()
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
