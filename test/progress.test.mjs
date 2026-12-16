import assert from 'node:assert/strict'
import test from 'node:test'
import { readProgress } from '../src/progress.js'
import { progressType } from '../src/source.js'

const headers = { 'content-type': progressType + '; charset=utf-8' }

test('阶段先于结果到达，分片穿过中文字符时保留整段日志', async () => {
  const stream = new TransformStream()
  const writer = stream.writable.getWriter()
  const events = []
  const ready = Promise.withResolvers()
  const reading = readProgress(new Response(stream.readable, { headers }), event => {
    events.push(event)
    ready.resolve()
  })
  const encode = text => new TextEncoder().encode(text)
  const prefix = '{"phase":"installing"}\n{"log":{"output":"'
  const data = encode(prefix + '本地包\\n"}}\n{"phase":"verifying"}\n{"status":"applied","version":"1.2.3"}\n')
  const split = encode(prefix).length + 1
  await writer.write(data.slice(0, split))
  await ready.promise
  assert.deepEqual(events, [{ phase: 'installing' }])
  await writer.write(data.slice(split))
  await writer.close()
  assert.deepEqual(await reading, { status: 'applied', version: '1.2.3' })
  assert.deepEqual(events.slice(1), [{ log: { output: '本地包\n' } }, { phase: 'verifying' }])
})

test('pnpm 已退出但结果行被截断时不能确认重装成功', async () => {
  const response = new Response('{"log":{"exitCode":0}}\n{"phase":"applying"}\n{"status":"applied"', { headers })
  const events = []
  const result = await readProgress(response, event => events.push(event))
  assert.deepEqual(events, [{ log: { exitCode: 0 } }, { phase: 'applying' }])
  assert.equal(result.status, 'error')
})

test('单次 JSON 兼容旧 Host 和并发拒绝，保留实际结果', async () => {
  for (const response of [Response.json({ status: 'busy' }, { status: 409 }), Response.json({ status: 'disabled' })]) {
    const expected = await response.clone().json()
    assert.deepEqual(await readProgress(response, assert.fail), expected)
  }
})
