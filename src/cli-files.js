import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const digest = text => createHash('sha256').update(text).digest('hex')

/** 在同一目录原子替换，不写穿旧 inode。调用方先检查文件归属。 */
export async function writeAtomic(path, contents, mode = 0o600) {
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, contents, { flag: 'wx', mode })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function snapshot(file) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return
  if (!stat.isFile()) throw new Error('需要普通文件，无法安全更新 ' + file)
  return { text: await readFile(file, 'utf8'), mode: stat.mode & 0o777 }
}

/** PATH 只允许引入插件自己的 dsh。不能把已有目录中的其他命令一起提到前面。 */
export async function readEntry(data) {
  const bin = join(data, 'bin')
  const info = await lstat(bin).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (info && (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)
    || (await readdir(bin)).some(name => name !== 'dsh'))) throw new Error('Unsafe CLI bin directory: ' + bin)
  const entry = await snapshot(join(bin, 'dsh'))
  const record = await snapshot(join(data, 'cli.sha256'))
  if (entry || record) {
    if (!entry || record?.text !== digest(entry.text)) throw new Error('CLI entry was modified: ' + bin)
    return entry.text
  }
}

export async function writeEntry(data, text) {
  const bin = join(data, 'bin')
  const file = join(bin, 'dsh')
  const record = join(data, 'cli.sha256')
  if (text !== undefined) {
    await mkdir(bin, { recursive: true, mode: 0o700 })
    await writeAtomic(file, text, 0o700)
    await writeAtomic(record, digest(text))
  } else {
    await rm(file, { force: true })
    await rm(record, { force: true })
    await rmdir(bin).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}
