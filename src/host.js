import { endpoint } from './source.js'
import { reinstall } from './reinstall.js'

export const inject = ['connection', 'pluginManager', 'profileContext']

/** Connection 的精确路由仅允许当前 Host 的所有者。路径只用于确认，没有指定安装源的权限。 */
export function apply(ctx) {
  let busy = false
  ctx.effect(() => ctx.connection.fetch.register({
    path: endpoint, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 })
      const body = await request.json().catch(() => null)
      if (typeof body?.name !== 'string' || typeof body.source !== 'string') return new Response(null, { status: 400 })
      if (busy) return Response.json({ status: 'busy' }, { status: 409 })
      busy = true
      try {
        return Response.json(await reinstall(ctx, body.name, body.source))
      } catch (error) {
        return Response.json({ status: 'error', message: error.message }, { status: 500 })
      } finally {
        busy = false
      }
    },
  }))
}
