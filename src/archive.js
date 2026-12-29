import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { extract, list } from 'tar'

/** pnpm 去掉首层目录。核验与解包必须使用同一个相对路径，绝不接受路径折叠。 */
function relativeFile(path) {
  const parts = path.replace(/^\.\//, '').split('/')
  if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) return
  return parts.slice(1).join('/')
}

/** 文件菜单预检只需要清单。真正安装时在写锁内重读归档，并逐文件核验。 */
export async function inspectArchive(file, name) {
  const files = new Map()
  const json = []
  let invalid
  await list({ file, strict: true, onReadEntry(entry) {
    if (entry.type !== 'File' && entry.type !== 'OldFile') return
    const path = relativeFile(entry.path)
    if (!path) {
      invalid = entry.path
      return
    }
    if (name === undefined && path !== 'package.json') return
    const hash = createHash('sha256')
    entry.on('data', chunk => {
      hash.update(chunk)
      if (path === 'package.json') json.push(chunk)
    })
    entry.on('end', () => files.set(path, hash.digest('hex')))
  } })
  if (invalid) throw new Error('Invalid package path ' + invalid)
  const manifest = JSON.parse(Buffer.concat(json).toString('utf8'))
  if (typeof manifest?.name !== 'string' || !manifest.name) throw new Error('Missing package name')
  if (name !== undefined && manifest.name !== name) throw new Error('Expected ' + name + ', found ' + manifest.name)
  return {
    manifest, files,
    expected: { name: manifest.name, version: manifest.version },
    async verify(dir) {
      for (const [path, digest] of files) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(join(dir, path))) hash.update(chunk)
        if (hash.digest('hex') !== digest) throw new Error('Installed file differs from archive — ' + path)
      }
    },
  }
}

/** 仅解到新的暂存目录。即使两次读取间归档被替换，也不能夹带链接、重复项或未核验的文件。 */
export async function unpackComponent(file, dir, archive) {
  const pending = new Set(archive.files.keys())
  let invalid
  await extract({ file, cwd: dir, strip: 1, strict: true, preserveOwner: false, noMtime: true,
    filter(path, entry) {
      if (entry.type === 'Directory') return false
      const relative = relativeFile(path)
      if ((entry.type === 'File' || entry.type === 'OldFile') && relative && !relative.toLowerCase().split('/').includes('node_modules')
        && pending.delete(relative)) return true
      invalid = path
      return false
    },
  })
  if (invalid !== undefined || pending.size) throw new Error('Invalid component archive — ' + (invalid ?? [...pending][0]))
  await archive.verify(dir)
}
