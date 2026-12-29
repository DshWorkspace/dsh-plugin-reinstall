import { useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { duplicateTarget, localPackage, localTarget, plugin } from './source.js'
import { run, tryComponent } from './progress.js'
import { CliSwitch } from './CliSwitch.jsx'
import { ReinstallDialog } from './ReinstallDialog.jsx'

export const inject = ['slots', 'locale', 'remoteAccess']
const progressKey = Symbol.for(plugin + '.progress')
const labels = {
  zh: {
    cli: '命令行组件更新', cliSaving: '正在同步命令入口和安装保护…',
    cliHelp: '允许本机同一账号下可写此 Profile 的进程更新总包组件。新启动的本地子进程优先使用以下目录中的 dsh。',
    cliFiles: '同步此 Profile 的 pnpm-workspace.yaml 和 pnpm-lock.yaml，阻止重复安装。卸载前请先关闭。',
    backup: '备份目录', view: '查看重装进度', result: '查看结果', hide: '在后台继续',
    starting: '正在准备重装…', checking: '正在检查来源和安装包…', backingUp: '正在备份原安装…',
    component: 'DSH Workspace 组件', replacing: '正在替换组件文件…', rebuild: '请重新打包全家桶（dsh-workspace）并重装总包。',
    installing: '正在安装插件和依赖…', verifying: '正在核验安装文件…',
    applying: '正在应用配置…', restoring: '正在恢复原安装…', waiting: '等待 pnpm 输出…',
    reinstall: '重装', running: '正在重装…', applied: '重装成功', disabled: '已重装，保持停用',
    restart: '已重装，重启 DSH 后生效', busy: '正在重装其他插件，请稍后重试',
    unchanged: '无法重装，原安装未改动', restored: '重装失败，已恢复原安装',
    recoveryFailed: '重装失败，未能完整恢复，请检查备份', error: '未能确认重装结果，请刷新插件列表',
  },
  en: {
    cli: 'Command-line component updates', cliSaving: 'Updating the command and installation protection…',
    cliHelp: 'Allow local processes running as this user with write access to this profile to update bundle components. New local child processes prefer dsh in this directory.',
    cliFiles: 'Updates pnpm-workspace.yaml and pnpm-lock.yaml in this profile to prevent duplicate installs. Turn off before uninstalling.',
    backup: 'Backup directory', view: 'View reinstall progress', result: 'View result', hide: 'Run in background',
    starting: 'Preparing to reinstall…', checking: 'Checking the source and archive…', backingUp: 'Backing up the installation…',
    component: 'DSH Workspace component', replacing: 'Replacing component files…', rebuild: 'Rebuild dsh-workspace and reinstall the entire bundle.',
    installing: 'Installing the plugin and dependencies…', verifying: 'Verifying installed files…',
    applying: 'Applying configuration…', restoring: 'Restoring the previous installation…', waiting: 'Waiting for pnpm output…',
    reinstall: 'Reinstall', running: 'Reinstalling…', applied: 'Reinstalled', disabled: 'Reinstalled and still disabled',
    restart: 'Reinstalled. Restart DSH to apply.', busy: 'Another reinstall is running. Try again later.',
    unchanged: 'Could not reinstall. Original installation unchanged.', restored: 'Reinstall failed. Original installation restored.',
    recoveryFailed: 'Recovery incomplete. Check the backup.', error: 'Could not confirm the result. Refresh the plugin list.',
  },
}

function Reinstall({ pkg, progress, t, close }) {
  const running = useSyncExternalStore(progress.subscribe, () => {
    const task = progress.getSnapshot()
    return task?.status === 'running' ? task.workspaceSource ?? task.source : null
  })
  return <Button size="sm" variant="outline" title={pkg.source.slice(5)}
    icon={close ? undefined : <IconRefreshOutlineRegular size={13} />}
    disabled={running !== null && running !== pkg.source} onClick={() => {
      close?.()
      run(pkg, progress)
    }}>{t(running === pkg.source ? 'view' : 'reinstall')}</Button>
}

function Detail({ subject, usePluginManager, ...props }) {
  const pkg = usePluginManager(state => subject.kind === 'bundle'
    ? state.packages.find(item => item.name === subject.pkg.name) : undefined)
  return localPackage(pkg) ? <Reinstall {...props} pkg={pkg} /> : null
}

/** DSH 暂未提供安装失败操作插槽。只定位当前失败向导的操作组，不解析文案或生成的类名。 */
function FailureAction(props) {
  const [group, setGroup] = useState(null)
  useEffect(() => {
    const wizard = document.querySelector('[role="dialog"] [data-install-phase="failed"]')
    const actions = wizard?.querySelector('button[aria-expanded] + span')
    if (actions?.querySelector(':scope > button')) setGroup(actions)
  }, [])
  return group && createPortal(<Reinstall {...props} />, group)
}

function Overlay({ usePluginManager, progress, close, t, managerText }) {
  const pkg = usePluginManager(state => duplicateTarget(state.install, state.packages))
  const task = useSyncExternalStore(progress.subscribe, progress.getSnapshot)
  return <>
    {pkg && <FailureAction key={pkg.source} pkg={pkg} progress={progress} close={close} t={t} />}
    {task && <ReinstallDialog task={task} progress={progress} t={t} managerText={managerText} />}
  </>
}

/** 组合包热替换会重新执行 apply，发起重装的旧请求仍在消费响应流。
 * 进度只保留在当前页面的 Cordis 根上下文。新组件接续订阅，关闭结果时清空日志。 */
export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(plugin, labels))
  const progress = ctx[ctx.constructor.root][progressKey] ??= createSnapshotStore(null)
  ctx.remoteAccess.whenAccess('pluginManager/installBundle', function* () {
    yield ctx.slots.inject('plugins.detail.actions', function* () {
      const entry = ctx.slots.entries('main').find(item => item.options.key === 'plugins')
      const manager = entry?.inject()
      if (!manager?.hooks.pluginManager) return
      const managerText = ctx.locale.bind('pluginManager')
      const inject = () => ({ hooks: { pluginManager: manager.hooks.pluginManager }, progress })
      yield ctx.slots.register({
        name: 'plugins.detail.actions', id: plugin, locale: plugin,
        inject,
      }, Detail)
      yield ctx.slots.register({
        name: 'plugins.detail.section', id: plugin, locale: plugin, inject,
      }, CliSwitch)
      yield ctx.slots.register({
        name: 'shell.overlay', id: plugin, locale: plugin, inject: () => ({ ...inject(), close: manager.closeInstall, managerText }),
      }, Overlay)
      yield ctx.reflect.provide('pluginReinstall', {
        /** 用户主动安装时传入 Host 路径和当前 Profile 的 listBundles 结果。
         * 返回 true 表示已接管，最终结果由进度弹框报告，调用方不再提交普通安装。 */
        tryReinstall(path, packages, signal) {
          if (run(localTarget(path, packages), progress)) return true
          return signal ? tryComponent(path, packages, progress, signal) : false
        },
      })
    })
  })
}
