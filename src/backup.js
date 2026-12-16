import { constants } from 'node:fs'
import { cp, lstat, mkdtemp, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'

// HMR 对 Host 比较 inode 和 mtime，对客户端还比较 ctime。硬链接会让未变的客户端也刷新。
// 优先使用文件系统写时复制，记录身份以便恢复时只替换 pnpm 真正改动过的文件。
const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE }

async function identity(file) {
  const stat = await lstat(file)
  return stat.isDirectory() ? 'directory' : [stat.ino, stat.size, stat.mtimeMs, stat.mode].join(':')
}

async function restoreTree(saved, current, original) {
  const previous = new Set(await readdir(saved))
  for (const entry of await readdir(current)) {
    const file = join(current, entry)
    if (previous.has(entry) && await identity(file) === original.get(file)) {
      previous.delete(entry)
      if (original.get(file) === 'directory') await restoreTree(join(saved, entry), file, original)
    } else {
      await rm(file, { recursive: true, force: true })
    }
  }
  for (const entry of previous) await cp(join(saved, entry), join(current, entry), copy)
}

/** 仅在持有 Profile 写锁时使用。快照完成后才移走目标，强制 pnpm 从归档重新落盘。
 * 旧安装按目录保存，避免开发者覆盖原压缩包之后回退变成再次安装坏包。 */
export async function backup(dir, name, manager) {
  const modules = join(dir, 'node_modules')
  const target = join(modules, name)
  const parent = join(dir, '.plugin-manager')
  await mkdir(parent, { recursive: true })
  const path = await mkdtemp(join(parent, 'reinstall-'))
  const saved = join(path, 'node_modules')
  try {
    const files = await manager.readRestoredFiles()
    const workspace = join(dir, 'pnpm-workspace.yaml')
    files.set(workspace, await readFile(workspace, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    }))
    for (const [file, contents] of files) {
      if (contents !== undefined) await cp(file, join(path, basename(file)))
    }
    const original = new Map()
    await cp(modules, saved, {
      ...copy,
      async filter(src) {
        if (src === target) return false
        original.set(src, await identity(src))
        return true
      },
    })
    await rename(target, join(saved, name))
    return {
      path, target,
      async restore() {
        await manager.restoreFiles(files)
        await mkdir(modules, { recursive: true })
        await restoreTree(saved, modules, original)
      },
    }
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
}
