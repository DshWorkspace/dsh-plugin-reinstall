export const plugin = 'dsh-plugin-reinstall'
export const workspace = 'dsh-workspace'
export const endpoint = '/api/' + plugin
export const cliEndpoint = endpoint + '/cli'
export const progressType = 'application/x-ndjson'

/** Host 的 source 已按 Profile 展开为绝对路径，受保护的组合包不进入替换流程。 */
export function localPackage(pkg) {
  return pkg?.installed && pkg.availability === 'profile' && pkg.removable && !pkg.readOnlyReason
    && pkg.name !== plugin && pkg.source?.startsWith('file:') && /\.(?:tgz|tar\.gz)$/i.test(pkg.source)
}

/** 文件入口和安装失败弹框都只接管唯一匹配的来源，不能用文件名猜测包名。 */
export function localTarget(path, packages) {
  const source = 'file:' + path.replace(/^file:/, '')
  const matches = packages.filter(pkg => pkg.source === source)
  if (matches.length === 1 && localPackage(matches[0])) return matches[0]
}

/** 只认管理器实际提交的来源和结构化错误，避免其他安装失败误触发。 */
export function duplicateTarget(install, packages) {
  if (!install.open || install.phase !== 'failed' || install.failure?.error?.code !== 'already-installed'
    || install.subject?.kind !== 'tarball') return
  return localTarget(install.subject.spec, packages)
}

/** 只对独立安装未登记的新来源询问总包。受保护或有歧义的原来源不能借此改装组件。 */
export function workspaceTarget(source, packages) {
  if (packages.some(pkg => pkg.source === source)) return
  const owner = packages.find(pkg => pkg.name === workspace)
  if (localPackage(owner) && localTarget(owner.source, packages) === owner) return owner
}
