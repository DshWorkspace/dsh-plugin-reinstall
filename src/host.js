import { realpath } from 'node:fs/promises'
import { cliEndpoint, endpoint, plugin, progressType } from './source.js'
import { reinstall } from './reinstall.js'
import { componentTarget } from './workspace.js'
import { cliService } from './cli-service.js'
import { protection } from './protection.js'
import { archiveProvider, profileConflicts } from './conflicts.js'
import { issueConflict, readConflict } from './conflict-approval.js'
import { webApprovals } from './web-conflicts.js'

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
  const dir = await realpath(ctx.profileContext.dir)
  const guard = protection(ctx, dir)
  const approve = webApprovals(ctx, dir)
  const cli = process.platform === 'linux' ? await cliService(ctx, (file, name, signal) => exclusive(async () => {
    const source = 'file:' + file
    const match = await componentTarget(ctx, source, undefined, name, true)
    if (!match) return { status: 'unmatched' }
    return reinstall(ctx, name, source, undefined, match.ownerSource, signal)
  })) : undefined

  // 沿用原来的所有者路由。命令入口与保护分别保存，普通用户无需启用本机通信。
  const status = async () => ({ dir, ...cli?.status(), ...await guard.status() })
  ctx.effect(() => ctx.connection.fetch.register({
    path: cliEndpoint, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 })
      const body = await request.json().catch(() => null)
      try {
        const { mode } = await guard.status()
        if (body?.action === 'status') return Response.json(await status())
        if (body?.action === 'details') {
          const conflicts = mode === 'off' ? [] : await profileConflicts(dir)
          return Response.json({ ...await status(), conflicts })
        }
        if (body?.action === 'conflict') {
          const record = mode !== 'off' && await readConflict(dir, body.id)
          return Response.json(record ? { conflicts: record.conflicts, allow: record.mode === 'ask' && mode === 'ask' } : null)
        }
        if (body?.action === 'approve') {
          return Response.json(mode === 'ask' && typeof body.requestId === 'string' && await approve(body.id, body.requestId))
        }
        if (body?.dir !== dir) return new Response(null, { status: 400 })
        return Response.json(await exclusive(async () => {
          if (['ask', 'block', 'off'].includes(body.mode)) await guard.select(body.mode)
          else if (cli && typeof body.enabled === 'boolean') await cli.setEnabled(body.enabled)
          else throw new Error('Invalid setting')
          return status()
        }))
      } catch (error) {
        return Response.json({ ...await status(), message: error.message })
      }
    },
  }))
  ctx.effect(() => ctx.connection.fetch.register({
    path: endpoint, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 })
      const body = await request.json().catch(() => null)
      // 兼容热更新期间仍在运行的旧客户端提交的来源字段。
      const ownerSource = body?.ownerSource ?? body?.workspaceSource
      if (typeof body?.source !== 'string' || (ownerSource !== undefined && typeof ownerSource !== 'string')) {
        return new Response(null, { status: 400 })
      }
      if (root[busy]) return Response.json({ status: 'busy' }, { status: 409 })
      if (body.inspect === true) {
        try {
          const match = await componentTarget(ctx, body.source)
          if (match) return Response.json({ status: 'matched', ...match })
          const { mode } = await guard.status()
          if (mode !== 'off') {
            const pkg = await archiveProvider(body.source.slice(5))
            const conflicts = await profileConflicts(dir, pkg)
            if (conflicts.length) {
              const id = await issueConflict(dir, conflicts, mode, undefined, pkg)
              return Response.json({ status: 'conflict', name: pkg.name, conflicts, id, allow: mode === 'ask' })
            }
          }
          return Response.json({ status: 'unmatched' })
        } catch (error) {
          return Response.json({ status: 'unchanged', message: error.message })
        }
      }
      if (!body.name || typeof body.name !== 'string') return new Response(null, { status: 400 })
      const run = report => exclusive(() => reinstall(ctx, body.name, body.source, report, ownerSource))
      if (request.headers.get('accept') === progressType) return progressResponse(run)
      try {
        return Response.json(await run())
      } catch (error) {
        return Response.json({ status: 'error', message: error.message }, { status: 500 })
      }
    },
  }))
}
