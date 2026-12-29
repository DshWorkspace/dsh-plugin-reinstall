import { rmSync, writeFileSync } from 'node:fs'
import { readConflict, webPermit } from './conflict-approval.js'

/** DSH 在 Profile 写锁内按 requestId 公告实际安装阶段。只有获准的这次原生重试可领取凭证。
 * 钩子还核对当前运行记录的 pid、父进程和目标指纹。无需暂停 pnpm、修改全局环境或关闭其他钩子。 */
export function webApprovals(ctx, dir) {
  const file = webPermit(dir, process.pid)
  const pending = new Map()
  let active
  let armed = false
  function end() {
    if (active) pending.delete(active)
    active = undefined
    if (armed) rmSync(file, { force: true })
    armed = false
  }
  function arm() {
    const permit = pending.get(active)
    if (armed || !permit || permit.expires <= Date.now()) return
    pending.delete(active)
    writeFileSync(file, JSON.stringify({ id: permit.id, requestId: active }), { flag: 'wx', mode: 0o600 })
    armed = true
  }
  ctx.on('plugin-manager/install-state', ({ requestId, phase }) => {
    if (phase !== 'installing') {
      if (requestId === active) end()
      return
    }
    if (active && active !== requestId) end()
    active = requestId
    arm()
  })
  ctx.on('plugin-manager/changed', () => { if (active) end() })
  ctx.effect(() => () => { if (active) end() })
  return async (id, requestId) => {
    const record = await readConflict(dir, id)
    if (!record || record.mode !== 'ask' || !requestId) return false
    for (const [key, grant] of pending) {
      if (grant.expires <= Date.now()) pending.delete(key)
    }
    pending.set(requestId, { id, expires: record.expires })
    if (active === requestId) arm()
    return true
  }
}
