import { constants } from 'node:fs'
import { cp, mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { snapshot } from './cli-files.js'

const activeBackup = (dir, pid) => join(dir, '.plugin-manager', 'previous-bundle-' + pid + '.json')

/** 仅在本次持锁的 pnpm add 期间指出已移走的包，不扫描其他历史或恢复失败的备份。 */
export async function previousBundle(dir, name) {
  const record = await snapshot(activeBackup(dir, process.ppid))
  if (!record) return
  const saved = JSON.parse(record.text)
  if (saved.name === name && /^reinstall-[a-zA-Z0-9]+$/.test(saved.directory)) {
    return join(dir, '.plugin-manager', saved.directory)
  }
}

export async function backupDirectory(dir) {
  const parent = join(dir, '.plugin-manager')
  await mkdir(parent, { recursive: true })
  return mkdtemp(join(parent, 'reinstall-'))
}

/** 仅在持有 Profile 写锁时使用。原归档已被覆盖，保留旧插件目录也能让 pnpm 重新落盘。
 * 只移动目标包，作用域目录内的其他插件保持原位。 */
export async function backup(dir, name, manager) {
  const target = join(dir, 'node_modules', name)
  const path = await backupDirectory(dir)
  const saved = join(path, 'node_modules', name)
  try {
    const files = await manager.readRestoredFiles()
    for (const [file, contents] of files) {
      if (contents !== undefined) await writeFile(join(path, basename(file)), contents)
    }
    await mkdir(dirname(saved), { recursive: true })
    await rename(target, saved)
    return {
      path, target,
      hasLockfile: files.get(join(dir, 'pnpm-lock.yaml')) !== undefined,
      async install(run) {
        const record = activeBackup(dir, process.pid)
        await writeFile(record, JSON.stringify({ name, directory: basename(path) }), { flag: 'wx', mode: 0o600 })
        try { return await run() } finally { await rm(record, { force: true }) }
      },
      async restore() {
        await manager.restoreFiles(files)
        // 清除新版独有文件。只在失败时复制旧包，依赖恢复或旧版启动失败时仍有原件。
        await rm(target, { recursive: true, force: true })
        await cp(saved, target, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
      },
    }
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
}
