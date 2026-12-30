import { readFile, realpath, stat } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import { inspectArchive, unpackComponent } from './archive.js'
import { installedProviders } from './conflicts.js'
import { localTarget } from './source.js'

const manifestAt = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
const packageName = /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/

function localSource(profile, spec) {
  if (/^file:.*\.(?:tgz|tar\.gz)$/i.test(spec)) {
    return 'file:' + resolve(profile, spec.slice(5).replace(/^~(?=$|[/\\])/, () => homedir()))
  }
}

/** 组件自身须能作为独立的同名单行插件加载。组合包可以另行设置这行的默认开关。 */
async function componentPatch(dir, manifest) {
  const patch = manifest.dsh?.bundle?.patch
  if (typeof patch !== 'string' || isAbsolute(patch) || patch.split(/[/\\]/).includes('..')) return
  const file = join(dir, patch)
  if (await realpath(file) !== file) return
  const operations = parse(await readFile(file, 'utf8'))
  const row = operations?.[0]?.insert?.[0]
  if (row?.id === manifest.name && row.name === manifest.name && isDeepStrictEqual(operations, [{ insert: [row] }])) {
    return operations
  }
}

/** CLI 和 Host 只接管实际内嵌的独立组件。普通共享依赖、别名、子路径和多行插件交给原生安装判重。
 * 不能只凭 bundleDependencies 判断。该字段还可能包含组合包的其他运行依赖。 */
export async function embeddedComponent(profile, source, name) {
  if (!packageName.test(name)) return
  const { dependencies = {} } = await manifestAt(profile)
  const sources = Object.values(dependencies).map(spec => localSource(profile, spec))
  // 同一路径已登记为独立安装或整包来源时，仍由原来的入口处理。
  if (sources.includes(source)) return
  const providers = await installedProviders(profile)
  const related = row => row.rowId === name || row.component === name
  for (const provider of providers) {
    const owner = provider.alias
    const ownerSource = localSource(profile, dependencies[owner])
    if (!ownerSource || owner === name || owner !== provider.name || !packageName.test(owner)) continue
    const rows = provider.rows.filter(related)
    if (rows.length !== 1 || !rows[0].provided || rows[0].rowId !== name
      || rows[0].moduleName !== name || rows[0].component !== name) continue
    const dir = join(profile, 'node_modules', owner)
    if (await realpath(dir) !== dir) throw new Error('Bundle directory is linked')
    const bundle = await manifestAt(dir)
    const included = bundle.bundleDependencies ?? bundle.bundledDependencies
    if (bundle.name !== owner || !Array.isArray(included) || !included.includes(name)
      || !Object.hasOwn(bundle.dependencies ?? {}, name)) continue
    if (Object.hasOwn(dependencies, name) || sources.filter(item => item === ownerSource).length !== 1
      || providers.some(item => item !== provider && (item.name === name || item.rows.some(related)))) {
      return { ambiguous: true }
    }
    const target = join(dir, 'node_modules', name)
    if (await realpath(target) !== target) throw new Error('Component directory is linked')
    const installed = await manifestAt(target)
    if (installed.name !== name) throw new Error('Installed component name mismatch')
    const patch = await componentPatch(target, installed)
    if (patch) return { owner, ownerSource, dir, target, installed, patch }
  }
}

/** 预检未识别为独占组件时由安装入口执行通用判重。进入写锁后只允许与预检相同的来源。 */
export async function componentTarget(ctx, source, ownerSource, name, fromCli = false) {
  const manager = ctx.pluginManager
  const packages = await manager.listBundles()
  const file = source.slice(5)
  if (!source.startsWith('file:') || !isAbsolute(file) || !/\.(?:tgz|tar\.gz)$/i.test(file)
    || (!fromCli && !normalize(file).split(sep).some(part => /^dsh-/i.test(part))) || !(await stat(file)).isFile()) {
    throw new Error('Expected a local plugin archive')
  }
  const profile = await realpath(ctx.profileContext.dir)
  const archive = await inspectArchive(file, name)
  const id = archive.manifest.name
  const match = await embeddedComponent(profile, source, id)
  const owner = match?.ownerSource && localTarget(match.ownerSource, packages)
  const declares = row => row.rowId === id || row.moduleName === id
  const rows = owner?.rows.filter(declares)
  const occupied = packages.some(pkg => pkg.source === source || (pkg !== owner && (pkg.name === id || pkg.rows?.some(declares))))
  if (!owner || owner.error || owner.name !== match.owner || occupied
    || rows.length !== 1 || rows[0].rowId !== id || rows[0].moduleName !== id) {
    if (ownerSource === undefined) return
    throw new Error('Component source unavailable or ambiguous')
  }
  if (ownerSource === undefined) return { name: id, owner: match.owner, ownerSource: owner.source }
  if (ownerSource !== owner.source) throw new Error('Component source changed')
  const { dir, target } = match
  const resolver = manager.ownerContext.get('pluginPackages')
  const resolved = resolver?.packageOf(id, pathToFileURL(join(dir, 'package.json')).href)
  if (resolved?.dir !== target || resolved.name !== id) throw new Error('Component must resolve inside ' + match.owner)
  let enabled = false
  if (owner.enabled) {
    const provider = resolver.resolution.bundlePlugins.find(item => item.name === id)
    const row = (await manager.listPlugins()).find(item => item.entryId === rows[0].entryId)
    if (provider?.bundleDir !== dir || row?.patchId !== id || row.moduleName !== id || row.readOnlyReason) {
      throw new Error('Component is protected or supplied by another source')
    }
    enabled = row.enabled
  }
  return { ...match, name: id, file, archive, enabled, resolver }
}

// 独立包的构建脚本、文档和开发依赖不参与总包的运行时解析。
const runtimeFields = [
  'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bundleDependencies',
  'bundledDependencies', 'engines', 'os', 'cpu', 'libc', 'type', 'main', 'imports', 'bin',
]

/** 总包可能已经带有其他组件用到的传递依赖。按目标组件的实际解析顺序核对，
 * 不能跳过较近的旧版本，也不能借用 Profile 顶层或 DSH 自带的同名包。 */
async function checkDependencies({ installed, archive, resolver, target, dir }) {
  const { dependencies: before = {} } = installed
  const { dependencies: after = {} } = archive.manifest
  if (isDeepStrictEqual(before, after)) return
  if (!after || typeof after !== 'object' || Array.isArray(after)) throw new Error('Invalid package.json dependencies')
  for (const [name, spec] of Object.entries(before)) {
    if (after[name] !== spec) throw new Error('Changed dependency — ' + name)
  }
  const parent = pathToFileURL(join(target, 'package.json')).href
  const modules = join(dir, 'node_modules') + sep
  const { default: satisfies } = await import('semver/functions/satisfies.js')
  for (const [name, spec] of Object.entries(after)) {
    if (Object.hasOwn(before, name)) continue
    if (!packageName.test(name) || isBuiltin(name) || name === installed.name || typeof spec !== 'string' || !spec.trim()) {
      throw new Error('Invalid dependency — ' + name)
    }
    const pkg = resolver.packageOf(name, parent)
    if (!pkg || !pkg.dir.startsWith(modules) || !(await realpath(join(pkg.dir, 'package.json'))).startsWith(modules)) {
      throw new Error('Dependency not bundled — ' + name + '@' + spec)
    }
    // DSH 缓存的包信息可能早于当前安装，使用磁盘清单核对身份和版本。
    const actual = await manifestAt(pkg.dir)
    if (actual.name !== name || !satisfies(actual.version, spec)) {
      throw new Error('Incompatible dependency — expected ' + name + '@' + spec + ', found ' + actual.name + '@' + actual.version)
    }
  }
}

/** DSH 直接读取语言 JSON 和图标。只有包内的静态资源映射可忽略，保留代码及条件导出。 */
function moduleExports(exports) {
  const entries = Object.entries(exports ?? {})
  return Object.fromEntries(entries.filter(([key, target]) => {
    if (typeof target !== 'string' || !target.startsWith('./') || /[\\%?#]/.test(target)
      || target.split('/').includes('..')) return true
    if (key === './icon') return !/\.(?:png|svg|jpe?g|webp)$/i.test(target)
    if (/^\.\/locale\/[^/]+\.json$/.test(key)) return !target.endsWith('.json')
    return true
  }))
}

function clientOptions(dsh) {
  if (!dsh?.client) return dsh
  const { external, ...client } = dsh.client
  return { ...dsh, client }
}

/** 总包固化了加载方式和插件行。按 YAML 语义核对原单行补丁，允许总包单独配置默认开关。 */
export async function stageComponent(component, staged) {
  const { installed, archive } = component
  const next = archive.manifest
  for (const key of runtimeFields) {
    if (!isDeepStrictEqual(installed[key], next[key])) throw new Error('Changed package.json field — ' + key)
  }
  await checkDependencies(component)
  if (!isDeepStrictEqual(moduleExports(installed.exports), moduleExports(next.exports))) {
    throw new Error('Changed package.json field — exports')
  }
  if (!isDeepStrictEqual(clientOptions(installed.dsh), clientOptions(next.dsh))) {
    throw new Error('Changed package.json field — dsh')
  }
  const external = next.dsh?.client?.external
  if (external !== undefined && (!Array.isArray(external) || external.some(item => typeof item !== 'string' || item === next.name))) {
    throw new Error('Invalid dsh.client.external')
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
  if (!isDeepStrictEqual(await componentPatch(staged, next), component.patch)) throw new Error('Changed plugin patch')
}
