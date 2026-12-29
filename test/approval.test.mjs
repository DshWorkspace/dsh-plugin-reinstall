import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { enforceConflicts, issueConflict, preference, readConflict, webPermit } from '../src/conflict-approval.js'
import { webApprovals } from '../src/web-conflicts.js'
import { plugin } from '../src/source.js'
import { EventEmitter } from 'node:events'

const conflicts = [{ component: 'editor', rowId: 'tool', providers: ['toolkit', 'editor'] }]
const archive = { name: 'editor', alias: 'editor', file: '/local/test.tgz', sha256: 'first' }
const identity = [{ ...archive, changed: true }]

async function setup(t) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(resolve('.runtime/approval-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, plugin))
  await mkdir(join(dir, '.plugin-manager'))
  const run = pid => writeFile(join(dir, '.plugin-manager/run.json'), JSON.stringify({ pid }))
  await run(process.pid)
  const permit = async (target, mode = 'ask') => {
    const id = await issueConflict(dir, conflicts, mode, target, target ? undefined : archive)
    await writeFile(webPermit(dir, process.ppid), JSON.stringify({ id }))
    return id
  }
  return { dir, run, permit }
}

test('一次确认不覆盖并发命令、其他进程、不同冲突、混装或换包', async t => {
  const { dir, run, permit } = await setup(t)
  const check = (rows = conflicts, packages = identity) => enforceConflicts(dir, rows, packages)
  await permit(identity)
  await run(process.pid + 1)
  await assert.rejects(check(), /插件来源冲突/)
  await run(process.pid)
  const results = await Promise.allSettled([check(), check()])
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  await assert.rejects(check(), /插件来源冲突/)
  await permit()
  await check()
  for (const [rows, packages] of [
    [[...conflicts, { ...conflicts[0], rowId: 'other' }], identity],
    [conflicts, [...identity, { alias: 'more', changed: true }]],
    [conflicts, [{ ...archive, changed: true, sha256: 'changed' }]],
    [[], [{ name: 'other', changed: true }]],
  ]) {
    await permit()
    await assert.rejects(check(rows, packages))
    await assert.rejects(check())
  }
})

test('过期记录和始终阻止模式无法授权，审批不跨 Profile', async t => {
  const { dir, permit } = await setup(t)
  const id = await permit(identity)
  const other = await setup(t)
  assert.equal(await readConflict(other.dir, id), undefined)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 310000)
  assert.equal(await readConflict(dir, id), undefined)
  await assert.rejects(enforceConflicts(dir, conflicts, identity), /插件来源冲突/)
  await permit(identity)
  await writeFile(preference(dir), JSON.stringify({ mode: 'block' }))
  await assert.rejects(enforceConflicts(dir, conflicts, identity), error =>
    error.message.includes('插件来源冲突') && !error.message.includes('DSH_REINSTALL_ALLOW_CONFLICT'))
})

test('Web 先授权或先开始均绑定同一请求，操作结算后不再沿用', async t => {
  const { dir, permit } = await setup(t)
  const ctx = new EventEmitter()
  ctx.effect = start => t.after(start())
  const approve = webApprovals(ctx, dir)
  const file = webPermit(dir, process.pid)
  const start = requestId => ctx.emit('plugin-manager/install-state', { requestId, phase: 'installing' })
  const end = () => ctx.emit('plugin-manager/changed', { reason: 'install' })
  const id = await permit(identity)
  await approve(id, 'new')
  start('other')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  end()
  start('new')
  assert.equal(JSON.parse(await readFile(file)).id, id)
  end()
  start('another')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  await approve(id, 'another')
  assert.equal(JSON.parse(await readFile(file)).requestId, 'another')
  end()
  await assert.rejects(readFile(file), { code: 'ENOENT' })
})
