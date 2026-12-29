import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { enforceConflicts } from './conflict-approval.js'
import { previousBundle } from './backup.js'
import { addedConflicts, archiveProvider, directoryProvider, installedProvider, installedProviders } from './conflicts.js'

/** 普通依赖的 ref 省略包名，别名保留完整的包键。按别名排序使重试与参数次序无关。 */
function directSources(lock) {
  const root = lock.importers?.['.']
  const direct = { ...root?.dependencies, ...root?.devDependencies, ...root?.optionalDependencies }
  const packages = lock.packages ?? {}
  return Object.keys(direct).sort().map(alias => {
    const ref = direct[alias]
    const key = Object.hasOwn(packages, ref) ? ref : alias + '@' + ref
    const index = key.indexOf('@', 1)
    const snapshot = packages[key]
    const resolution = snapshot?.resolution
    return {
      alias, name: key.slice(0, index), ref, specifier: root.specifiers?.[alias],
      version: snapshot?.version ?? key.slice(index + 1).split('(')[0],
      integrity: resolution?.integrity, source: resolution?.tarball ?? resolution?.repo,
      directory: resolution?.directory ?? (ref.startsWith('link:') ? ref.slice(5) : undefined),
    }
  })
}

let dir, previous
export const hooks = {
  // pnpm 原地调整 wantedLockfile。提前记下原始引用，在拿到新锁后再读组件声明。
  preResolution({ wantedLockfile, lockfileDir }) {
    dir = lockfileDir
    previous = new Map(directSources(wantedLockfile).map(entry => [entry.alias, entry]))
  },
  async afterAllResolved(lockfile) {
    const identity = directSources(lockfile)
    const changed = identity.filter(entry => !isDeepStrictEqual(entry, previous.get(entry.alias)))
    if (!changed.length) {
      await enforceConflicts(dir, [], identity)
      return lockfile
    }
    const before = await installedProviders(dir, [...previous.keys()])
    // 重装临时移走旧目录，须用这次备份里的原始声明计算差异，避免把已有冲突判为新增。
    for (const [index, pkg] of before.entries()) {
      if (pkg.version || !previous.has(pkg.alias)) continue
      const saved = await previousBundle(dir, pkg.alias)
      if (saved) before[index] = await installedProvider(saved, pkg.alias)
    }
    const builtin = before.filter(pkg => !previous.has(pkg.alias))
    const next = new Map(before.map(pkg => [pkg.alias, pkg]))
    for (const entry of changed) {
      entry.changed = true
      if (/^file:.*\.(?:tgz|tar\.gz)$/i.test(entry.source)) {
        const file = resolve(dir, entry.source.slice(5))
        const pkg = await archiveProvider(file, entry.integrity)
        if (pkg.name !== entry.name) throw new Error('Package name changed during installation')
        Object.assign(entry, { file, sha256: pkg.sha256 })
        next.set(entry.alias, { ...pkg, alias: entry.alias })
      } else if (entry.directory) {
        const pkg = await directoryProvider(resolve(dir, entry.directory), entry.alias)
        Object.assign(entry, { name: pkg.name, version: pkg.version })
        next.set(entry.alias, pkg)
      } else {
        // 注册表和 Git 新包在链接前不一定能取得补丁，只判断已知包名与现有提供方的冲突。
        next.set(entry.alias, { ...entry, rows: [] })
      }
    }
    const conflicts = addedConflicts(before, [...builtin, ...identity.map(({ alias }) => next.get(alias))])
    // pnpm 可能已持有 Profile 写锁，不能等待用户或请求 Host 重装。
    await enforceConflicts(dir, conflicts, identity)
    return lockfile
  },
}
