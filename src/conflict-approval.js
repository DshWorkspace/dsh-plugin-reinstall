import { randomUUID } from 'node:crypto'
import { lstat, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, snapshot, writeAtomic } from './cli-files.js'
import { plugin } from './source.js'

const lifetime = 5 * 60 * 1000
const receipt = (dir, id) => join(dir, plugin, 'conflict-' + id + '.json')
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/
export const preference = dir => join(dir, plugin, 'protection.json')
export const webPermit = (dir, pid) => join(dir, plugin, 'install-' + pid + '.json')

export async function protectionMode(dir) {
  const file = await snapshot(preference(dir))
  const mode = file ? JSON.parse(file.text).mode : 'ask'
  if (!['ask', 'block', 'off'].includes(mode)) throw new Error('无法读取重复安装保护设置')
  return mode
}

function fingerprint(conflicts) {
  return digest(JSON.stringify(conflicts.map(({ component, rowId, providers }) =>
    JSON.stringify([component, rowId, [...providers].sort()])).sort()))
}

const archiveKey = ({ alias, name, file, sha256 }) => digest(JSON.stringify([alias, name, file, sha256]))

/** 右键警告只需读文件。确认时重新检查归档和冲突，只有已登记的钩子需要落盘的单次放行凭证。 */
export async function menuConflict(dir, archive, conflicts, mode, registered, confirmation) {
  const key = digest(JSON.stringify([dir, archiveKey(archive), fingerprint(conflicts)]))
  const allow = mode === 'ask'
  if (allow && confirmation?.key === key && confirmation.expires > Date.now()) {
    const id = registered ? await issueConflict(dir, conflicts, mode, undefined, archive) : undefined
    return { status: 'confirmed', id }
  }
  return { status: 'conflict', name: archive.name, conflicts, allow, confirmation: { key, expires: Date.now() + lifetime } }
}

/** 只保存冲突摘要和目标指纹，避免将含凭据的安装 spec、命令行或环境写入凭证。 */
export async function issueConflict(dir, conflicts, mode, identity, archive) {
  const data = join(dir, plugin)
  const now = Date.now()
  for (const name of await readdir(data)) {
    const match = /^conflict-(.+)\.json$/.exec(name)
    if (!match || !uuid.test(match[1])) continue
    const path = join(data, name)
    const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (stat?.isFile() && now - stat.mtimeMs > lifetime) await rm(path, { force: true })
  }
  const id = randomUUID()
  await writeAtomic(receipt(dir, id), JSON.stringify({
    dir, conflicts, mode, expires: now + lifetime,
    identity: identity && digest(JSON.stringify(identity)),
    archive: archive && archiveKey(archive),
  }))
  return id
}

/** 原子领取后才核验。并发重试最多只有一个能使用该次确认，换包或变更冲突也消耗凭证。 */
export async function readConflict(dir, id, consume = false) {
  if (!uuid.test(id)) return
  const path = receipt(dir, id)
  const file = consume ? path + '.' + randomUUID() : path
  try {
    if (consume) await rename(path, file)
    const content = await snapshot(file)
    if (!content) return
    const item = JSON.parse(content.text)
    if (item.dir === dir && item.expires > Date.now()) return item
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  } finally {
    if (consume) await rm(file, { force: true })
  }
}

/** 只认拥有当前 Profile 安装记录的子进程。并行的 pnpm 和其他 Host 不能沿用 Web 授权。 */
async function approvedRequest(dir) {
  const arg = process.env.DSH_REINSTALL_ALLOW_CONFLICT
  if (arg) return arg
  const permit = await snapshot(webPermit(dir, process.ppid))
  if (!permit) return
  const run = await snapshot(join(dir, '.plugin-manager/run.json'))
  if (!run || JSON.parse(run.text).pid !== process.pid) return
  return JSON.parse(permit.text).id
}

/** pnpm 已经解析完本次完整依赖集合，放行范围不能大于所有者看到的范围。 */
export async function enforceConflicts(dir, conflicts, identity) {
  const id = await approvedRequest(dir)
  if (!id && !conflicts.length) return
  const mode = await protectionMode(dir)
  if (mode === 'off') return
  if (id && mode === 'ask') {
    const saved = await readConflict(dir, id, true)
    if (saved?.mode === 'ask' && fingerprint(saved.conflicts) === fingerprint(conflicts)) {
      if (saved.identity && saved.identity === digest(JSON.stringify(identity))) return
      const files = identity.filter(item => item.changed)
      if (saved.archive && files.length === 1 && saved.archive === archiveKey(files[0])) return
    }
    if (!conflicts.length) throw new Error('安装内容已变更或确认已过期，请重新安装')
  }
  if (!conflicts.length) return
  const token = await issueConflict(dir, conflicts, mode, identity)
  const list = conflicts.map(item => item.component + ' (' + item.providers.join(' / ') + ')').join('、')
  const retry = mode === 'ask' ? '\n若确认仍要安装，仅在本次重试命令前加 DSH_REINSTALL_ALLOW_CONFLICT=' + token : ''
  throw new Error('插件来源冲突，未安装 ' + list + '。请前往插件管理检查已有来源。' +
    ' [DSH_CONFLICT=' + token + ']' + retry)
}
