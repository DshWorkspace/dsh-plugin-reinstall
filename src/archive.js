import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { extract, list } from 'tar'

/** pnpm 去掉首层目录。核验与解包必须使用同一个相对路径，绝不接受路径折叠。 */
function relativeFile(path) {
  const parts = path.replace(/^\.\//, '').split('/')
  if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) return
  return parts.slice(1).join('/')
}

/** 只读扫描，摘要与读取的内容来自同一次打开的归档，避免误放行被同名替换的文件。 */
async function scan(file, visit, integrity) {
  const stream = createReadStream(file)
  const checksum = createHash('sha256')
  // pnpm 可能已在解析时读入另一版同路径归档，须核对其本地 tarball 的 SRI。
  const sri = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(integrity)
  const resolved = sri && createHash(sri[1])
  stream.on('data', chunk => {
    checksum.update(chunk)
    resolved?.update(chunk)
  })
  let invalid
  await pipeline(stream, list({ strict: true, onReadEntry(entry) {
    if (entry.type !== 'File' && entry.type !== 'OldFile') return
    const path = relativeFile(entry.path)
    if (!path) {
      invalid = entry.path
      return
    }
    visit(entry, path)
  } }))
  if (invalid) throw new Error('Invalid package path ' + invalid)
  if (resolved && resolved.digest('base64') !== sri[2]) throw new Error('Package changed during resolution')
  return checksum.digest('hex')
}

/** 文件菜单预检只需要清单。真正安装时在写锁内重读归档，并逐文件核验。 */
export async function inspectArchive(file, name, integrity) {
  const files = new Map()
  const json = []
  const sha256 = await scan(file, (entry, path) => {
    if (name === undefined && path !== 'package.json') return
    const hash = createHash('sha256')
    entry.on('data', chunk => {
      hash.update(chunk)
      if (path === 'package.json') json.push(chunk)
    })
    entry.on('end', () => files.set(path, hash.digest('hex')))
  }, integrity)
  const manifest = JSON.parse(Buffer.concat(json).toString('utf8'))
  if (typeof manifest?.name !== 'string' || !manifest.name) throw new Error('Missing package name')
  if (name !== undefined && manifest.name !== name) throw new Error('Expected ' + name + ', found ' + manifest.name)
  return {
    manifest, files,
    identity: { alias: manifest.name, name: manifest.name, file: resolve(file), sha256 },
    /** 补丁可以先于清单出现。第二遍只收集声明的普通文件，不解包、不加载模块。 */
    async read(paths) {
      const contents = new Map()
      const actual = await scan(file, (entry, path) => {
        if (!paths.includes(path)) return
        const chunks = []
        entry.on('data', chunk => chunks.push(chunk))
        entry.on('end', () => contents.set(path, Buffer.concat(chunks).toString('utf8')))
      })
      if (actual !== sha256) throw new Error('Package changed during inspection')
      return contents
    },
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

export async function archiveIdentity(file) {
  return (await inspectArchive(file)).identity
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
