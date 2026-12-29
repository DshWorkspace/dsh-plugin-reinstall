import { mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { plugin } from './source.js'
import { snapshot, writeAtomic } from './cli-files.js'
import { guardEnabled, setGuard } from './guard-config.js'
import { preference, protectionMode } from './conflict-approval.js'
import { runPnpm } from './reinstall.js'

/** Web 的判重选择独立于 pnpm 钩子。组件热替换时可能仍持有 Profile 锁，
 * 右键预检只等待读取偏好，不能在插件启动期间等待登记作业完成。 */
export function protection(ctx, dir, artifact = fileURLToPath(new URL('./guard.mjs', import.meta.url))) {
  const manager = ctx.pluginManager
  const data = join(dir, plugin)
  const anchor = join(data, 'installation.json')
  const installation = JSON.stringify({ dir: dirname(ctx.profileContext.installAnchor) })
  let disposed = false
  ctx.effect(() => () => { disposed = true })
  let message
  let mode = 'ask'
  let registered = false

  async function change(requested) {
    const result = await manager.change(async () => {
      if (disposed) return
      await mkdir(data, { recursive: true, mode: 0o700 })
      if (await realpath(data) !== data) throw new Error('Unsafe plugin directory')
      const next = requested ?? await protectionMode(dir)
      const sync = enabled => setGuard(dir, enabled, artifact, args => runPnpm(manager, args))
      // 撤销失败时保留原选择，让用户可以再次关闭。首次登记失败也要保留 Web 判重所需的偏好和安装位置。
      if (next === 'off') {
        await sync(false)
        registered = false
      }
      if (requested) await writeAtomic(preference(dir), JSON.stringify({ mode: next }))
      mode = next
      if (mode === 'off') await rm(anchor, { force: true })
      else {
        await writeAtomic(anchor, installation)
        await sync(true)
        registered = true
      }
      message = undefined
    }, { stage: 'enable', target: plugin }, 'bundle')
    if (result.application === 'failed') message = result.error?.diagnostic ?? result.error?.code
  }

  async function reconcile() {
    if (mode === 'off') return
    if (await guardEnabled(dir) && (await snapshot(join(data, 'guard.mjs'))).text === await readFile(artifact, 'utf8')) {
      registered = true
      if ((await snapshot(anchor))?.text === installation) return
    }
    if (!disposed) await change()
  }
  const initial = protectionMode(dir).then(value => { mode = value }, error => { message = error.message })
  const ready = initial.then(() => { if (!message) return reconcile() }).catch(error => { message = error.message })
  return {
    async mode() {
      await initial
      return mode
    },
    get registered() { return registered },
    async status() {
      await ready
      return { mode, registered, protectionError: message }
    },
    async select(next) {
      await ready
      await change(next)
    },
  }
}
