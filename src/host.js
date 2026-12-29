import { cliEndpoint, endpoint, plugin, progressType, workspaceTarget } from './source.js'
import { reinstall } from './reinstall.js'
import { componentTarget } from './workspace.js'
import { cliService } from './cli-service.js'

export const inject = ['connection', 'pluginManager', 'profileContext']
const busy = Symbol.for(plugin + '.busy')

/** 每行是一次阶段变化、一段 pnpm 输出或最终结果。断开连接只停止推送，不能打断安装和恢复。 */
function progressResponse(run) {
  const encoder = new TextEncoder()
  let open = true
  const body = new ReadableStream({
    async start(controller) {
      const send = event => {
        if (open) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
      }
      try {
        send(await run(send))
      } catch (error) {
        send({ status: 'error', message: error.message })
      } finally {
        if (open) controller.close()
      }
    },
    cancel() { open = false },
  })
  return new Response(body, { headers: {
    'content-type': progressType + '; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'x-accel-buffering': 'no',
  } })
}

/** Connection 的精确路由仅允许当前 Host 的所有者。新归档只允许替换核实过的本地总包组件。 */
export async function apply(ctx) {
  // 组合包替换了本路由时，旧请求可能还在回退。互斥与 Host 同作用域。
  const root = ctx[ctx.constructor.root]
  // CLI、开关和 Web 安装共用互斥。流式响应开始发送并不代表操作已经结束。
  async function exclusive(task) {
    if (root[busy]) return { status: 'busy' }
    root[busy] = true
    try { return await task() } finally { delete root[busy] }
  }
  if (process.platform === 'linux') {
    const cli = await cliService(ctx, (file, name, signal) => exclusive(async () => {
      const source = 'file:' + file
      const owner = workspaceTarget(source, await ctx.pluginManager.listBundles())
      if (!owner) return { status: 'unmatched' }
      // CLI 不能指定安装目录或升级为整包操作。实际包名、组件和来源由同一重装流程在锁内核对。
      return reinstall(ctx, name, source, undefined, owner.source, signal)
    }))
    ctx.effect(() => ctx.connection.fetch.register({
      path: cliEndpoint, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 })
        const body = await request.json().catch(() => null)
        if (body?.action === 'status') return Response.json(cli.status())
        if (typeof body?.enabled !== 'boolean' || body.dir !== cli.status().dir) return new Response(null, { status: 400 })
        try {
          return Response.json(await exclusive(() => cli.setEnabled(body.enabled)))
        } catch (error) {
          return Response.json({ ...cli.status(), message: error.message })
        }
      },
    }))
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: endpoint, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 })
      const body = await request.json().catch(() => null)
      if (typeof body?.source !== 'string' || (body.workspaceSource !== undefined && typeof body.workspaceSource !== 'string')) {
        return new Response(null, { status: 400 })
      }
      if (root[busy]) return Response.json({ status: 'busy' }, { status: 409 })
      if (body.inspect === true && body.workspaceSource) {
        try {
          const match = await componentTarget(ctx, body.source, body.workspaceSource)
          return Response.json(match ? { status: 'matched', name: match.name } : { status: 'unmatched' })
        } catch (error) {
          return Response.json({ status: 'unchanged', message: error.message })
        }
      }
      if (!body.name || typeof body.name !== 'string') return new Response(null, { status: 400 })
      const run = report => exclusive(() => reinstall(ctx, body.name, body.source, report, body.workspaceSource))
      if (request.headers.get('accept') === progressType) return progressResponse(run)
      try {
        return Response.json(await run())
      } catch (error) {
        return Response.json({ status: 'error', message: error.message }, { status: 500 })
      }
    },
  }))
}
