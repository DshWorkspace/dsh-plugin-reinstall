import { existsSync } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { isAbsolute, join, sep } from 'node:path'
import { parse } from 'yaml'
import { inspectArchive } from './archive.js'
import { plugin } from './source.js'

const packageName = /^(?:@[\w.~-]+\/)?[\w~-][\w.~-]*$/

function patchPaths(manifest) {
  const patch = manifest.dsh?.bundle?.patch
  return (Array.isArray(patch) ? patch : [patch])
    .filter(file => typeof file === 'string')
    .map(file => file.replace(/^\.\//, ''))
    .filter(file => file.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:]/.test(part)))
}

/** 与 DSH 的组合包解析一致，行引用包的子路径仍算同一个包。文件路径和内置模块不提供包名。 */
function modulePackage(name) {
  if (/^[.#/\\]|:/.test(name) || isBuiltin(name)) return
  return name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')
}

/** 仅看 insert。停用不改变组件归属，覆盖行、普通共享库和 peerDependencies 都不产生提供关系。 */
function declaredRows(manifest, patches) {
  const declared = { ...manifest.optionalDependencies, ...manifest.dependencies }
  const rows = []
  const seen = new Set()
  function visit(row) {
    if (!row || seen.has(row)) return
    seen.add(row)
    if (row.group || row.name === 'cordis:group' || row.name === '@deepseek-ai/cordis-plugin-group') {
      if (Array.isArray(row.config)) row.config.forEach(visit)
      return
    }
    if (typeof row.name !== 'string') return
    const key = modulePackage(row.name)
    const provided = !!key && Object.hasOwn(declared, key)
    const alias = provided && /^npm:((?:@[^/]+\/)?[^@]+)(?:@|$)/.exec(declared[key])
    rows.push({
      rowId: typeof row.id === 'string' ? row.id : '', moduleName: row.name,
      component: alias ? alias[1] : key || manifest.name, provided,
    })
  }
  for (const text of patches) {
    // 静态读取，不执行 !!js。不可解析的补丁交由 DSH 报错，不猜测组件归属。
    let list
    try { list = parse(text, { logLevel: 'error' }) } catch { continue }
    if (Array.isArray(list)) {
      for (const operation of list) if (Array.isArray(operation?.insert)) operation.insert.forEach(visit)
    }
  }
  return rows
}

/** Profile 通过顶层键（可以是 npm 别名）管理安装。以实际清单确认真实包名，补丁不得跳出包目录。 */
export async function directoryProvider(directory, alias) {
  const provider = { alias, name: alias, rows: [] }
  try {
    const root = await realpath(directory)
    const read = async file => {
      const path = await realpath(join(root, file))
      if (!path.startsWith(root + sep) || !(await stat(path)).isFile()) return
      return readFile(path, 'utf8')
    }
    const manifest = JSON.parse(await read('package.json'))
    if (typeof manifest.name === 'string') provider.name = manifest.name
    provider.version = manifest.version
    const patches = await Promise.all(patchPaths(manifest).map(file => read(file).catch(() => undefined)))
    provider.rows = declaredRows(manifest, patches.filter(Boolean))
  } catch {
    // 安装损坏、尚未落盘或重装器已移走旧目录时，保留可确定的顶层键。
  }
  return provider
}

export async function installedProvider(dir, alias) {
  if (!packageName.test(alias)) return { alias, name: alias, rows: [] }
  return directoryProvider(join(dir, 'node_modules', alias), alias)
}

/** 内置包只核对 Profile 实际选中的层。沿用 DSH 从安装锚点查找包的顺序，兼容提升布局。 */
async function selectedBuiltins(dir, names) {
  if (!names.length) return []
  const file = join(dir, plugin, 'installation.json')
  let root
  try {
    if (!(await lstat(file)).isFile() || await realpath(file) !== file) return []
    root = JSON.parse(await readFile(file, 'utf8')).dir
    if (typeof root !== 'string' || !isAbsolute(root) || !(await stat(root)).isDirectory()) return []
  } catch { return [] }
  const lookup = createRequire(join(root, 'package.json')).resolve
  const providers = await Promise.all(names.map(alias => {
    const parent = lookup.paths(alias)?.find(path => existsSync(join(path, alias, 'package.json')))
    if (parent) return directoryProvider(join(parent, alias), alias)
  }))
  return providers.filter(item => item?.rows.length)
}

export async function installedProviders(dir, aliases) {
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  const direct = aliases ?? Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies })
  const selected = pkg.dsh?.profile?.bundles
  const builtin = Array.isArray(selected) ? [...new Set(selected)].filter(name =>
    typeof name === 'string' && packageName.test(name) && !direct.includes(name)) : []
  const [provided, installed] = await Promise.all([
    selectedBuiltins(dir, builtin),
    Promise.all(direct.map(name => installedProvider(dir, name))),
  ])
  return [...provided, ...installed]
}

/** 只读归档内声明的补丁，避免安装前执行用户提交的代码。 */
export async function archiveProvider(file, integrity) {
  const archive = await inspectArchive(file, undefined, integrity)
  const paths = patchPaths(archive.manifest)
  const patches = paths.length ? await archive.read(paths) : new Map()
  const rows = declaredRows(archive.manifest, patches.values())
  return { ...archive.identity, rows }
}

/** 同行 ID 和独立安装已提供组件是两种冲突。同一对来源对同一个插件只提示一次同样的原因。 */
function conflicts(packages) {
  const pairs = new Map()
  for (const [index, pkg] of packages.entries()) {
    for (const other of packages.slice(0, index)) {
      if (other.alias === pkg.alias) continue
      const providers = [other.alias, pkg.alias]
      const matched = new Set()
      const add = (component, rowId) => {
        const conflict = { component, rowId, providers }
        pairs.set(JSON.stringify(conflict), conflict)
      }
      for (const row of other.rows) {
        if (row.rowId && pkg.rows.some(entry => entry.rowId === row.rowId)) {
          matched.add(row.component)
          add(row.component, row.rowId)
        }
      }
      for (const [owner, direct] of [[pkg, other], [other, pkg]]) {
        if (!matched.has(direct.name) && owner.rows.some(row => row.provided && row.component === direct.name)) {
          add(direct.name, '')
        }
      }
    }
  }
  return pairs
}

/** 两次安装顺序不影响冲突集合和一次性授权。包的版本和来源另由授权身份核对。 */
export function addedConflicts(previous, next) {
  const compare = (a, b) => a.alias < b.alias ? -1 : a.alias === b.alias ? 0 : 1
  const existing = conflicts([...previous].sort(compare))
  const current = conflicts([...next].sort(compare))
  return [...current].filter(([key]) => !existing.has(key)).map(([, item]) => item)
}

export async function profileConflicts(dir, file) {
  const installed = await installedProviders(dir)
  if (!file) return addedConflicts([], installed)
  const incoming = typeof file === 'string' ? await archiveProvider(file) : file
  return addedConflicts(installed, [...installed.filter(pkg => pkg.alias !== incoming.alias), incoming])
}
