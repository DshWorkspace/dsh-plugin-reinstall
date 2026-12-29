import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import { inspectArchive, unpackComponent } from './archive.js'
import { workspace, workspaceTarget } from './source.js'

const manifestAt = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))

/** 只允许文件菜单支持的 Host 归档。预检不授予写权限，安装时在 Profile 锁内重新判断。 */
export async function componentTarget(ctx, source, workspaceSource, name) {
  const manager = ctx.pluginManager
  const packages = await manager.listBundles()
  const owner = workspaceTarget(source, packages)
  if (!owner || owner.source !== workspaceSource || owner.error) throw new Error('Workspace source unavailable or changed')
  const file = source.slice(5)
  if (!source.startsWith('file:') || !isAbsolute(file) || !/\.(?:tgz|tar\.gz)$/i.test(file)
    || !normalize(file).split(sep).some(part => /^dsh-/i.test(part)) || !(await stat(file)).isFile()) {
    throw new Error('Expected a local plugin archive')
  }
  const profile = await realpath(ctx.profileContext.dir)
  const dir = join(profile, 'node_modules', workspace)
  if (await realpath(dir) !== dir) throw new Error('Workspace directory is linked')
  const bundle = await manifestAt(dir)
  if (bundle.name !== workspace || !Array.isArray(bundle.bundleDependencies)) throw new Error('Invalid workspace manifest')
  const archive = await inspectArchive(file, name)
  const id = archive.manifest.name
  const rows = owner.rows.filter(row => row.rowId === id || row.moduleName === id)
  const included = bundle.bundleDependencies.includes(id)
  if (!included && !rows.length && name === undefined) return
  if (!included || !Object.hasOwn(bundle.dependencies ?? {}, id) || rows.length !== 1
    || rows[0].rowId !== id || rows[0].moduleName !== id || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(id)) {
    throw new Error('Workspace component declaration unavailable or changed')
  }
  // 已独立安装或多个包声明同一行时，不能凭同名子目录猜测当前代码来源。
  if (Object.hasOwn((await manifestAt(profile)).dependencies ?? {}, id)
    || packages.some(pkg => pkg.name !== workspace && (pkg.name === id || pkg.rows?.some(row => row.rowId === id || row.moduleName === id)))) {
    throw new Error('Ambiguous component source')
  }
  if (name === undefined) return { name: id }
  const target = join(dir, 'node_modules', id)
  const resolver = manager.ownerContext.get('pluginPackages')
  const resolved = resolver?.packageOf(id, pathToFileURL(join(dir, 'package.json')).href)
  if (await realpath(target) !== target || resolved?.dir !== target || resolved.name !== id) {
    throw new Error('Component must resolve inside dsh-workspace')
  }
  const installed = await manifestAt(target)
  if (installed.name !== id) throw new Error('Installed component name mismatch')
  let enabled = false
  if (owner.enabled) {
    const provider = resolver.resolution.bundlePlugins.find(item => item.name === id)
    const row = (await manager.listPlugins()).find(item => item.entryId === rows[0].entryId)
    if (provider?.bundleDir !== dir || row?.patchId !== id || row.moduleName !== id || row.readOnlyReason) {
      throw new Error('Component is protected or supplied by another source')
    }
    enabled = row.enabled
  }
  return { name: id, file, target, archive, installed, enabled }
}

// 独立包的构建脚本、文档和开发依赖不参与总包的运行时解析。
const runtimeFields = [
  'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bundleDependencies',
  'bundledDependencies', 'engines', 'os', 'cpu', 'libc', 'type', 'main', 'exports', 'imports', 'bin', 'dsh',
]

/** 总包固化了加载方式和插件行。按 YAML 语义核对原单行补丁，允许总包单独配置默认开关。 */
export async function stageComponent(component, staged) {
  const { installed, archive, target } = component
  const next = archive.manifest
  for (const key of runtimeFields) {
    if (!isDeepStrictEqual(installed[key], next[key])) throw new Error('Changed package.json field — ' + key)
  }
  for (const script of ['preinstall', 'install', 'postinstall']) {
    if (next.scripts?.[script] !== installed.scripts?.[script]) throw new Error('Changed installation script — ' + script)
  }
  const entries = [next.dsh?.bundle?.patch, next.exports?.['.']]
  if (next.dsh?.client) entries.push(next.exports?.['./client'])
  for (const entry of entries) {
    if (typeof entry !== 'string' || !archive.files.has(entry.replace(/^\.\//, ''))) throw new Error('Missing entry — ' + entry)
  }
  await unpackComponent(component.file, staged, archive)
  const readPatch = async dir => parse(await readFile(join(dir, next.dsh.bundle.patch), 'utf8'))
  const [before, after] = await Promise.all([readPatch(target), readPatch(staged)])
  const row = before?.[0]?.insert?.[0]
  if (row?.id !== next.name || row.name !== next.name || !isDeepStrictEqual(before, [{ insert: [row] }])
    || !isDeepStrictEqual(after, before)) throw new Error('Changed plugin patch')
}
