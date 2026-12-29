import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { listenForUpdates, requestUpdate } from '../src/cli-connection.js'
import { plugin } from '../src/source.js'

async function profile(t) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(resolve('.runtime/connection-with-a-long-profile-directory-name-'))
  const data = join(dir, plugin)
  await mkdir(data, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  async function listen(handler) {
    const close = await listenForUpdates(dir, handler)
    t.after(close)
  }
  const request = () => requestUpdate(dir, '/home/example.tgz', 'example')
  async function connect() {
    const fd = await open(data)
    const socket = createConnection('/proc/self/fd/' + fd.fd + '/' + (await readdir(data)).find(file => file.endsWith('.sock')))
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    const nonce = (await lines.next()).value
    await fd.close()
    return { socket, lines, proof: join(dir, '.reinstall-' + nonce) }
  }
  return { dir, data, listen, request, connect }
}

test('本机通道只选择同一 Profile 的唯一 Host，临时凭证一次性使用', { skip: process.platform !== 'linux', timeout: 5000 }, async t => {
  const { dir, listen, request } = await profile(t)
  await assert.rejects(request(), /DSH Host/)
  await listen(async (file, name) => ({ file, name }))
  assert.deepEqual(await request(), { file: '/home/example.tgz', name: 'example' })
  assert.deepEqual(await readdir(dir), [plugin])
  await listen(assert.fail)
  await assert.rejects(request(), /Multiple DSH Hosts/)
})

test('无写入证明、链接、公开文件、私有目录权限不符均拒绝', { skip: process.platform !== 'linux', timeout: 5000 }, async t => {
  const { data, connect, listen, request } = await profile(t)
  let updates = 0
  await listen(() => { updates++; return { status: 'applied' } })
  for (const mode of ['none', 'public', 'link']) {
    const { socket, lines, proof } = await connect()
    const payload = JSON.stringify({ file: '/home/a.tgz', name: 'a' })
    if (mode === 'public') {
      await writeFile(proof, payload)
      await chmod(proof, 0o644)
    }
    if (mode === 'link') {
      const target = join(data, 'target')
      await writeFile(target, payload, { mode: 0o600 })
      await symlink(target, proof)
    }
    socket.write('1')
    assert.equal(JSON.parse((await lines.next()).value).status, 'error')
    socket.destroy()
  }
  await chmod(data, 0o755)
  await assert.rejects(request(), /Unsafe/)
  assert.equal(updates, 0)
})

test('调用进程断开时通知等待中的组件更新', { skip: process.platform !== 'linux', timeout: 5000 }, async t => {
  const { connect, listen } = await profile(t)
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  await listen(async (file, name, signal) => {
    started.resolve()
    await once(signal, 'abort')
    stopped.resolve()
    return { status: 'unchanged' }
  })
  const { socket, proof } = await connect()
  await writeFile(proof, JSON.stringify({ file: '/home/a.tgz', name: 'a' }), { mode: 0o600 })
  socket.write('1')
  await started.promise
  socket.destroy()
  await stopped.promise
})
