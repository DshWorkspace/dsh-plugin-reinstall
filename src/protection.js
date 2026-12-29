import { mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { plugin } from './source.js'
import { snapshot, writeAtomic } from './cli-files.js'
import { guardEnabled, setGuard } from './guard-config.js'
import { preference, protectionMode } from './conflict-approval.js'
import { runPnpm } from './reinstall.js'

const artifact = fileURLToPath(new URL('./guard.mjs', import.meta.url))

/** 只在首次登记、显式切换或保护脚本有变动时通过管理器锁定 Profile。
 * 重装器可在安装事务中被热替换，插件 apply 不能等这把锁。 */
export function protection(ctx, dir) {
  const manager = ctx.pluginManager
  const data = join(dir, plugin)
  const anchor = join(data, 'installation.json')
  const installation = JSON.stringify({ dir: dirname(ctx.profileContext.installAnchor) })
  let disposed = false
  ctx.effect(() => () => { disposed = true })
  let message
  let mode = 'off'

  async function change(requested) {
    const result = await manager.change(async () => {
      if (disposed) return
      await mkdir(data, { recursive: true, mode: 0o700 })
      if (await realpath(data) !== data) throw new Error('Unsafe plugin directory')
      const selected = requested ?? await protectionMode(dir)
      const paths = [preference(dir), anchor]
      const saved = await Promise.all(paths.map(snapshot))
      try {
        if (requested) await writeAtomic(paths[0], JSON.stringify({ mode: selected }))
        if (selected !== 'off') await writeAtomic(anchor, installation)
        await setGuard(dir, selected !== 'off', artifact, args => runPnpm(manager, args))
        if (selected === 'off') await rm(anchor, { force: true })
      } catch (error) {
        for (const [index, file] of paths.entries()) {
          const original = saved[index]
          if (original) await writeAtomic(file, original.text, original.mode)
          else await rm(file, { force: true })
        }
        throw error
      }
      mode = selected
      message = undefined
    }, { stage: 'enable', target: plugin }, 'bundle')
    if (result.application === 'failed') message = result.error?.diagnostic ?? result.error?.code
  }

  async function reconcile() {
    const selected = await protectionMode(dir)
    if (selected === 'off') return
    if (await guardEnabled(dir)) {
      mode = selected
      if ((await snapshot(anchor))?.text === installation &&
        (await snapshot(join(data, 'guard.mjs'))).text === await readFile(artifact, 'utf8')) return
    }
    if (!disposed) await change()
  }
  const ready = reconcile().catch(error => { message = error.message })
  return {
    async status() {
      await ready
      return { mode, protectionError: message }
    },
    async select(next) {
      await ready
      await change(next)
    },
  }
}
