import { workspace } from './source.js'

/** pnpm 传入解析中的锁对象。普通依赖的引用省略包名，别名的引用则是完整的包键。 */
function conflicts(lock) {
  const root = lock.importers?.['.']
  const direct = { ...root?.dependencies, ...root?.devDependencies, ...root?.optionalDependencies }
  const packages = lock.packages ?? {}
  const names = new Map()
  const components = new Set()
  for (const [alias, ref] of Object.entries(direct)) {
    const key = Object.hasOwn(packages, ref) ? ref : alias + '@' + ref
    const name = key.slice(0, key.indexOf('@', 1))
    names.set(alias, name)
    if (name !== workspace) continue
    const owner = packages[key]
    if (/^file:.*\.(?:tgz|tar\.gz)$/i.test(owner?.resolution?.tarball)) {
      for (const member of owner.bundledDependencies ?? []) components.add(member)
    }
  }
  return new Map([...names].filter(([, name]) => components.has(name)))
}

let previous
export const hooks = {
  // pnpm 会原地调整 wantedLockfile。只快照原有冲突，允许用户更新无关插件、移除旧副本。
  preResolution({ wantedLockfile }) {
    previous = conflicts(wantedLockfile)
  },
  // DSH 此时可能持有 Profile 写锁。只能在链接前拒绝，不能再向 Host 请求安装。
  afterAllResolved(lockfile) {
    const added = new Set()
    for (const [alias, name] of conflicts(lockfile)) {
      if (previous?.get(alias) !== name) added.add(name)
    }
    if (added.size) {
      throw new Error(`${workspace} 已包含 ${[...added].join('、')}，无法重复安装。请右键组件归档选择「作为插件安装」，或使用本地插件重装提供的 dsh 命令更新。`)
    }
    return lockfile
  },
}
