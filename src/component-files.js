import { constants } from 'node:fs'
import { cp, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { backupDirectory } from './backup.js'

/** 只移动新文件，绝不覆盖旧 inode。原文件身份同时是 DSH 判断 Host 和 Client 是否要重载的依据。 */
async function replaceFiles(staged, target) {
  const old = new Map((await readdir(target, { withFileTypes: true })).map(entry => [entry.name, entry]))
  old.delete('node_modules')
  for (const entry of await readdir(staged, { withFileTypes: true })) {
    const from = join(staged, entry.name)
    const to = join(target, entry.name)
    const previous = old.get(entry.name)
    old.delete(entry.name)
    if (entry.isDirectory() && previous?.isDirectory()) {
      await replaceFiles(from, to)
    } else if (entry.isFile() && previous?.isFile()) {
      const [a, b] = await Promise.all([readFile(from), readFile(to)])
      if (!a.equals(b)) await rename(from, to)
    } else {
      if (previous) await rm(to, { recursive: true })
      await rename(from, to)
    }
  }
  for (const name of old.keys()) await rm(join(target, name), { recursive: true })
}

/** 只备份组件自己的文件。恢复也先复制到暂存区，保留原件供恢复不完整时手动处理。 */
export async function backupComponent(dir, component) {
  const { target, installed } = component
  const path = await backupDirectory(dir)
  const staged = join(path, 'next')
  const saved = join(path, 'node_modules', installed.name)
  try {
    await mkdir(staged)
    await cp(target, saved, {
      recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true,
      filter: source => basename(source) !== 'node_modules',
    })
    return {
      path, target, staged,
      install: () => replaceFiles(staged, target),
      async restore() {
        const rollback = join(path, 'rollback')
        await cp(saved, rollback, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
        await replaceFiles(rollback, target)
      },
    }
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
}
