import { endpoint, progressType } from './source.js'

/** 进度行可能被网络拆分或合并。只有 Host 给出的最终状态才能确认结果，断流不代表完成。 */
export async function readProgress(response, update) {
  // 并发拒绝和未升级的 Host 仍返回单个 JSON 结果。
  if (!response.headers.get('content-type')?.startsWith(progressType)) return response.json()
  let pending = ''
  let result
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    for (const line of lines) {
      const event = JSON.parse(line)
      // 读完响应再退出迭代，避免浏览器在收到结果行后主动取消尚未结束的请求。
      if (event.status) result = event
      else update(event)
    }
  }
  return result ?? { status: 'error' }
}

/** 各入口共用一份任务。后台重装时再次安装只展示当前任务，避免并发修改 Profile。
 * 没有任务也没有匹配的包时，返回 false 让调用方打开原生向导。 */
export function run(pkg, progress) {
  const active = progress.getSnapshot()
  if (active?.status === 'running') {
    progress.set({ ...active, hidden: false })
    return true
  }
  if (!pkg) return false
  void start(pkg, progress)
  return true
}

function submit(body, signal) {
  return fetch(new URL(endpoint.slice(1), document.baseURI), {
    method: 'POST', headers: { 'content-type': 'application/json', accept: progressType },
    body: JSON.stringify(body), signal,
  })
}

/** 只有明确等待异步结果的文件菜单才走预检。只有 Host 明确确认非成员时才交回原生安装。 */
export async function tryComponent(path, packages, progress, signal) {
  const source = 'file:' + path
  if (packages.some(pkg => pkg.source === source)) return false
  let result
  try {
    const response = await submit({ inspect: true, source }, signal)
    result = await response.json()
  } catch (error) {
    if (signal.aborted) return true
    throw error
  }
  if (signal.aborted || run(undefined, progress)) return true
  if (result.status === 'unmatched') return false
  if (result.status === 'matched') return run({ name: result.name, owner: result.owner, source, ownerSource: result.ownerSource }, progress)
  progress.set({ name: path, source, ...result })
  return true
}

/** 用户阅读提示期间文件可能已被覆盖。取消、换包或模式变化都不能沿用刚才的确认。 */
export async function confirmInstall(task, progress) {
  const { source, confirmation } = task
  try {
    const result = await (await submit({ inspect: true, source, confirmation })).json()
    if (progress.getSnapshot() !== task) return
    if (result.status === 'confirmed') return result
    if (result.status === 'conflict') progress.set({ source, ...result })
    else progress.set({ ...task, status: 'unchanged', message: result.message })
  } catch (error) {
    if (progress.getSnapshot() === task) progress.set({ ...task, status: 'error', message: error.message })
  }
}

async function start({ name, owner, source, ownerSource }, progress) {
  progress.set({ name, owner, source, ownerSource, status: 'running', phase: 'starting' })
  try {
    const response = await submit({ name, source, ownerSource })
    const result = await readProgress(response, ({ phase, log }) => {
      const task = progress.getSnapshot()
      if (phase) progress.set({ ...task, phase })
      if (log) {
        // 分开保留安装和恢复的命令、输出与退出码。
        const logs = [...(task.logs ?? [])]
        const previous = logs.at(-1)?.command === log.command ? logs.pop() : undefined
        logs.push({ ...log, output: (previous?.output ?? '') + log.output })
        progress.set({ ...task, logs })
      }
    })
    progress.set({ ...progress.getSnapshot(), ...result })
  } catch (error) {
    progress.set({ ...progress.getSnapshot(), status: 'error', message: error.message })
  }
}
