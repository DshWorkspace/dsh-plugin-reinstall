import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectArchive } from './archive.js'
import { requestUpdate } from './cli-connection.js'
import { cliFlags, plugin } from './source.js'
import { embeddedComponent } from './workspace.js'

/** 当前入口在 <Profile>/dsh-plugin-reinstall/bin。按调用时的 PATH 查找原命令，
 * 排除同一文件的链接和其他 Profile 的包装，execve 保持标准流、信号和退出状态。 */
async function forward(args) {
  const self = await stat(import.meta.filename)
  for (const entry of process.env.PATH.split(delimiter)) {
    const file = resolve(entry, 'dsh')
    try {
      await access(file, constants.X_OK)
      const candidate = await stat(file)
      if (!candidate.isFile() || (candidate.dev === self.dev && candidate.ino === self.ino)) continue
      if ((await realpath(file)).endsWith('/' + plugin + '/bin/dsh')) continue
    } catch {
      continue
    }
    process.execve(file, [file, ...args])
  }
  throw new Error('PATH 中找不到原始 dsh 命令')
}

function expandHome(path) {
  return /^~(?:[/\\]|$)/.test(path) ? join(homedir(), path.slice(2)) : path
}

/** CLI 按 DSH_HOME 和 --profile 定位。受管 shell 提供的附加信息只能用于交叉核对。 */
async function checkProfile(dir, profile) {
  const { DSH_HOME, DSH_PROFILE, DSH_PROFILE_DIR } = process.env
  const home = DSH_HOME?.trim() ? expandHome(DSH_HOME) : join(homedir(), '.dsh')
  if (await realpath(resolve(home, 'profiles', profile)) !== dir
    || (DSH_PROFILE !== undefined && DSH_PROFILE !== profile)
    || (DSH_PROFILE_DIR !== undefined && await realpath(DSH_PROFILE_DIR) !== dir)) {
    throw new Error('Profile 与当前 dsh 包装入口不一致，请核对 DSH_HOME 和 PATH')
  }
}

const messages = {
  applied: '组件已更新',
  disabled: '组件已更新，保持停用',
  reenable: '组件已更新，请关闭再开启该组件以同步客户端依赖',
  restart: '组件已更新，重启 DSH 后生效',
  unchanged: '原安装未改动',
  restored: '更新失败，已恢复原安装',
  recoveryFailed: '更新失败，未能完整恢复',
  busy: '正在重装其他插件，请稍后重试',
  unmatched: '组件来源已变化，已停止安装',
}

function report(name, result) {
  const title = messages[result.status] ?? '无法确认更新结果，请核对安装状态'
  const summary = [result.owner, name, title].filter(Boolean).join(' · ')
  if (['applied', 'disabled', 'reenable', 'restart'].includes(result.status)) {
    console.log(summary)
    return
  }
  const details = [summary, result.message, result.rebuild && '请重新打包并重装所属组合包。',
    result.backupPath && '备份目录 ' + result.backupPath]
  throw new Error(details.filter(Boolean).join('\n'))
}

/** 只接管单个本地组件。整批参数原样透传或整体拒绝，不能先处理其中一个再运行 pnpm。 */
async function update(args) {
  if (args[0] !== 'plugin') return false
  const separate = args[1] === '--profile'
  const profile = separate ? args[2] : args[1]?.match(/^--profile=(.+)$/)?.[1]
  const dir = resolve(import.meta.dirname, '../..')
  if (profile !== basename(dir)) return false
  const rest = args.slice(separate ? 3 : 2).filter(arg => !cliFlags.includes(arg))
  const add = rest.indexOf('add')
  if (add < 0 || (add > 0 && !rest[0].startsWith('-'))) return false
  for (const arg of rest.slice(add + 1)) {
    if (arg.startsWith('-') || !/\.(?:tgz|tar\.gz)$/i.test(arg)) continue
    const spec = arg.replace(/^(?:@[^/]+\/)?[^@/]+@(?=file:)/, '')
    if (!spec.startsWith('file:') && /^[a-z][a-z0-9+.-]*:/i.test(spec)) continue
    await checkProfile(dir, profile)
    const file = spec.startsWith('file://') ? fileURLToPath(spec) : resolve(expandHome(spec.replace(/^file:/, '')))
    if (!(await stat(file)).isFile()) throw new Error('插件归档必须是普通文件')
    const { manifest } = await inspectArchive(file)
    const match = await embeddedComponent(dir, 'file:' + file, manifest.name)
    if (!match) continue
    if (rest.length !== 2 || add !== 0 || spec !== arg) {
      throw new Error(manifest.name + ' 是组合包组件，请单独添加其归档，仅支持 --offline 和 --ignore-scripts')
    }
    // 一次放行只能请求原生命令新增独立来源。批准内容和时效仍由 Profile 的钩子核对。
    if (process.env.DSH_REINSTALL_ALLOW_CONFLICT) return false
    if (match.ambiguous) throw new Error(manifest.name + ' 存在多个安装来源，请先在插件管理页核对')
    report(manifest.name, await requestUpdate(dir, file, manifest.name))
    return true
  }
  return false
}

try {
  const args = process.argv.slice(2)
  if (!await update(args)) await forward(args)
} catch (error) {
  console.error(plugin + ' · ' + error.message)
  process.exitCode = 1
}
