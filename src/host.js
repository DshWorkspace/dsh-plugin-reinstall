import { endpoint, plugin, progressType } from './source.js'
import { reinstall } from './reinstall.js'
import { componentTarget } from './workspace.js'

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
export function apply(ctx) {
  // 组合包替换了本路由时，旧请求可能还在回退。互斥与 Host 同作用域。
  const root = ctx[ctx.constructor.root]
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
      root[busy] = true
      // 流式响应会在任务结束前返回，互斥必须跟随重装任务的生命周期。
      const run = report => reinstall(ctx, body.name, body.source, report, body.workspaceSource).finally(() => { delete root[busy] })
      if (request.headers.get('accept') === progressType) return progressResponse(run)
      try {
        return Response.json(await run())
      } catch (error) {
        return Response.json({ status: 'error', message: error.message }, { status: 500 })
      }
    },
  }))
}
