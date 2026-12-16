export const plugin = 'dsh-plugin-reinstall'
export const endpoint = '/api/' + plugin
export const progressType = 'application/x-ndjson'

/** Host 的 source 已按 Profile 展开为绝对路径，受保护的组合包不进入替换流程。 */
export function localPackage(pkg) {
  return pkg?.installed && pkg.availability === 'profile' && pkg.removable && !pkg.readOnlyReason
    && pkg.name !== plugin && pkg.source?.startsWith('file:') && /\.tgz$/i.test(pkg.source)
}

/** 只认管理器实际提交的来源和结构化错误，避免其他安装失败误触发。 */
export function duplicateTarget(install, packages) {
  if (!install.open || install.phase !== 'failed' || install.failure?.error?.code !== 'already-installed'
    || install.subject?.kind !== 'tarball') return
  const path = install.subject.spec.replace(/^file:/, '')
  const matches = packages.filter(pkg => pkg.source === 'file:' + path)
  if (matches.length === 1 && localPackage(matches[0])) return matches[0]
}
