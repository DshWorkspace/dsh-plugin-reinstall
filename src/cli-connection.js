import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { plugin } from './source.js'

/** 不信任仅由命令行传来的目录。私有目录不能是链接，也不能通过其他用户可写的 Profile 替换。 */
export async function privateDirectory(dir) {
  const owner = await lstat(dir)
  const data = join(dir, plugin)
  const info = await lstat(data)
  if (dir.includes(':')) throw new Error('PATH cannot include this Profile directory')
  if (!owner.isDirectory() || owner.uid !== process.getuid() || (owner.mode & 0o022) || await realpath(dir) !== dir
    || !info.isDirectory() || info.uid !== owner.uid || (info.mode & 0o077)) {
    throw new Error('Unsafe CLI directory: ' + data)
  }
  return data
}

// 注册文件是套接字本身。按进程区分实例，避免后启动的 Host 抢走另一个实例的请求。
async function hosts(data) {
  const live = []
  for (const entry of await readdir(data, { withFileTypes: true })) {
    const match = /^host-(\d+)-[a-f0-9-]+\.sock$/.exec(entry.name)
    if (!match || !entry.isSocket()) continue
    try {
      process.kill(Number(match[1]), 0)
      live.push(entry.name)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  if (live.length > 1) throw new Error('Multiple DSH Hosts are using this Profile')
  return live[0]
}

// Linux 的 Unix socket 地址有长度限制。使用已打开的目录描述符，长 Profile 路径也能连接。
const socketPath = (directory, name) => '/proc/self/fd/' + directory.fd + '/' + name
const proofPath = (dir, nonce) => join(dir, '.reinstall-' + nonce)

/** 同一账号下的只读沙箱也可能连到 socket。用本次连接的随机文件验证可写权限并绑定本次请求。 */
async function receive(dir, data, host, socket, update) {
  const abort = new AbortController()
  socket.on('close', () => abort.abort())
  await privateDirectory(dir)
  const nonce = randomUUID()
  socket.setTimeout(10000, () => socket.destroy())
  socket.write(nonce + '\n')
  const [ready] = await once(socket, 'data', { signal: abort.signal })
  if (ready.toString() !== '1' || await hosts(data) !== host) throw new Error('CLI authorization failed')
  const path = proofPath(dir, nonce)
  const proof = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let request
  try {
    const info = await proof.stat()
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.nlink !== 1 || info.size > 32768) {
      throw new Error('Invalid CLI authorization file')
    }
    await unlink(path)
    request = JSON.parse(await proof.readFile('utf8'))
  } finally {
    await proof.close()
  }
  if (typeof request?.file !== 'string' || typeof request.name !== 'string' || !request.name) throw new Error('Invalid request')
  socket.setTimeout(0)
  abort.signal.throwIfAborted()
  return update(request.file, request.name, abort.signal)
}

/** 停用或热重载时停止接收新连接。正在重装本插件的请求要能用原连接收取最终结果。 */
export async function listenForUpdates(dir, update) {
  const data = await privateDirectory(dir)
  const directory = await open(data)
  const host = 'host-' + process.pid + '-' + randomUUID() + '.sock'
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    receive(dir, data, host, socket, update)
      .catch(error => ({ status: 'error', message: error.message }))
      .then(result => socket.end(JSON.stringify(result) + '\n'))
  })
  try {
    server.listen(socketPath(directory, host))
    await once(server, 'listening')
  } catch (error) {
    await directory.close()
    throw error
  }
  server.once('close', () => directory.close())
  return () => { server.close() }
}

/** 永不回退到普通安装。提交后断流时不能假设更新尚未执行。 */
export async function requestUpdate(dir, file, name) {
  const data = await privateDirectory(dir)
  const host = await hosts(data)
  if (!host) throw new Error('未找到此 Profile 的 DSH Host，请确认 Web 和本地插件重装已启动。' + dir)
  const directory = await open(data)
  const socket = createConnection(socketPath(directory, host))
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  let proof
  try {
    socket.setTimeout(10000, () => socket.destroy())
    const { value: nonce } = await lines.next()
    if (!/^[a-f0-9-]{36}$/.test(nonce)) throw new Error('DSH Host unavailable for ' + dir)
    const path = proofPath(dir, nonce)
    await writeFile(path, JSON.stringify({ file, name }), { flag: 'wx', mode: 0o600 })
    proof = path
    socket.setTimeout(0)
    socket.write('1')
    const { value } = await lines.next()
    if (!value) throw new Error('DSH Host disconnected. Update result unknown.')
    return JSON.parse(value)
  } finally {
    socket.destroy()
    await directory.close()
    if (proof) await unlink(proof).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}
