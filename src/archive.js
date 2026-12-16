import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { list } from 'tar'

/** 只读检查 npm 归档。锁文件和版本号都无法证明同路径文件已重新装入。 */
export async function inspectArchive(file, name) {
  const files = new Map()
  const json = []
  let invalid
  await list({ file, strict: true, onReadEntry(entry) {
    if (entry.type !== 'File' && entry.type !== 'OldFile') return
    const parts = entry.path.replace(/^\.\//, '').split('/')
    // pnpm 去掉压缩包的首层目录。只在目标包目录内校验普通文件。
    parts.shift()
    if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
      invalid = entry.path
      return
    }
    const path = parts.join('/')
    const hash = createHash('sha256')
    entry.on('data', chunk => {
      hash.update(chunk)
      if (path === 'package.json') json.push(chunk)
    })
    entry.on('end', () => files.set(path, hash.digest('hex')))
  } })
  if (invalid) throw new Error('Invalid package path ' + invalid)
  const manifest = JSON.parse(Buffer.concat(json).toString('utf8'))
  if (manifest.name !== name) throw new Error('Expected ' + name + ', found ' + manifest.name)
  if (!manifest.dsh?.bundle?.patch) throw new Error('Missing dsh.bundle.patch')
  return {
    expected: { name, version: manifest.version },
    async verify(dir) {
      for (const [path, digest] of files) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(join(dir, path))) hash.update(chunk)
        if (hash.digest('hex') !== digest) throw new Error('Installed file differs from archive — ' + path)
      }
    },
  }
}
