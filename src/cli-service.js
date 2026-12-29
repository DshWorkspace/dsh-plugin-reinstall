import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listenForUpdates, privateDirectory } from './cli-connection.js'
import { readEntry, writeEntry } from './cli-files.js'
import { guardEnabled, setGuard } from './guard-config.js'
import { runPnpm } from './reinstall.js'
import { plugin } from './source.js'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const guard = fileURLToPath(new URL('./guard.mjs', import.meta.url))

/** 开关的持久部分与 pnpm 保护共用 Profile 锁。先确认入口可用，再让两个改动一起生效。 */
async function configure(manager, dir, enabled) {
  const data = join(dir, plugin)
  await privateDirectory(dir)
  const before = await readEntry(data)
  const next = enabled ? await readFile(cli, 'utf8') : undefined
  try {
    if (before !== next) await writeEntry(data, next)
    await setGuard(dir, enabled, guard, args => runPnpm(manager, args))
  } catch (error) {
    if (before !== next) await writeEntry(data, before)
    throw error
  }
}

/** 只改变当前 Host 后续启动的进程，卸载时保留其他插件或用户随后加到 PATH 的目录。 */
function prepend(bin) {
  if (process.env.PATH?.split(':')[0] === bin) return () => {}
  process.env.PATH = bin + ':' + process.env.PATH
  return () => {
    const parts = process.env.PATH.split(':')
    const index = parts.indexOf(bin)
    if (index !== -1) parts.splice(index, 1)
    process.env.PATH = parts.join(':')
  }
}

/** 热重载时不能等待已经持有的 Profile 锁。先接续已授权的入口，辅助文件有变化时再排队同步。 */
export async function cliService(ctx, update) {
  const manager = ctx.pluginManager
  const dir = await realpath(ctx.profileContext.dir)
  const data = join(dir, plugin)
  const bin = join(data, 'bin')
  let stop, restorePath, message
  let disposed = false
  // 与 DSH watchConfig 一样，注册长寿命监听器时退出正在应用的 HMR 事务。
  // 否则热替换重装器后，新连接会一直继承旧事务，不能再次进入 configure。
  function listen() {
    const executing = manager.ownerContext.get('hmr')?.executing
    const start = () => listenForUpdates(dir, async (...args) => {
      if (disposed || !restorePath || !await guardEnabled(dir)) return { status: 'unchanged', message: 'CLI disabled' }
      return update(...args)
    })
    return executing ? executing.exit(start) : start()
  }
  const status = () => ({ enabled: !!restorePath, dir, bin, message })
  function stopListening() {
    restorePath?.()
    stop?.()
    restorePath = stop = undefined
  }
  ctx.effect(() => () => {
    disposed = true
    stopListening()
  })

  async function setEnabled(enabled, refresh = false) {
    const result = await manager.change(async () => {
      if (disposed) throw new Error('Reinstall is no longer active')
      if (refresh && !await guardEnabled(dir)) return
      try {
        if (enabled && !stop) {
          await mkdir(data, { mode: 0o700, recursive: true })
          stop = await listen()
        }
        await configure(manager, dir, enabled)
        if (!enabled || disposed) stopListening()
        else restorePath ??= prepend(bin)
        message = undefined
      } catch (error) {
        if (!restorePath) stopListening()
        throw error
      }
    }, { stage: 'enable', target: plugin, enabled }, 'bundle')
    if (result.application === 'failed') message = result.error?.diagnostic ?? result.error?.code
    return status()
  }

  try {
    const info = await lstat(data).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (info) await privateDirectory(dir)
    if (info && await guardEnabled(dir)) {
      const installed = await readEntry(data)
      if (!installed) throw new Error('Missing CLI entry: ' + bin)
      stop = await listen()
      restorePath = prepend(bin)
      if (installed !== await readFile(cli, 'utf8') || await readFile(join(data, 'guard.mjs'), 'utf8') !== await readFile(guard, 'utf8')) {
        setImmediate(() => {
          if (!disposed) void setEnabled(true, true).catch(error => { message = error.message })
        })
      }
    }
  } catch (error) {
    message = error.message
  }
  return { status, setEnabled }
}
