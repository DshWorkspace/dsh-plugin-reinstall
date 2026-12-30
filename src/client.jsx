import { useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { duplicateTarget, localPackage, localTarget, plugin } from './source.js'
import { run, tryComponent } from './progress.js'
import { registerSettings } from './PluginSettings.jsx'
import { ConflictPrompt, InstalledConflicts, PackageConflicts, failureId } from './ConflictNotice.jsx'
import { ReinstallDialog } from './ReinstallDialog.jsx'

export const inject = ['slots', 'locale', 'remoteAccess', 'pluginNavigation']
const progressKey = Symbol.for(plugin + '.progress')
const labels = {
  zh: {
    cli: '命令行组件更新', cliSaving: '正在同步命令入口和安装保护…',
    cliHelp: '允许本机同一账号下可写此 Profile 的进程更新组合包组件。开启后，继承 DSH Web 环境的新终端会优先使用此入口。其他终端和 Agent 可直接用下方绝对路径替换命令开头的 dsh，无需修改 PATH。',
    protection: '重复安装保护', ask: '询问', block: '始终阻止', off: '关闭',
    protectionHelp: '阻止同一插件新增重复来源。「询问」允许你确认后继续本次安装。保护会同步当前 Profile 的 pnpm 配置和锁文件，卸载前请先关闭。',
    guardUnavailable: 'pnpm 保护未就绪。右键更新和 Web 冲突提示仍可用，原生安装或命令行可能无法提前拦截。',
    guardFailed: '未能同步保护设置。', conflict: '插件来源冲突', manage: '前往管理', force: '仍要安装（仅本次）', cancel: '取消',
    conflictHelp: '多个来源声明了同一插件，实际加载的版本或设置可能与预期不同。',
    incoming: '本次安装', inactive: '已停用', active: '运行中', installed: '已安装',
    backup: '备份目录', view: '查看重装进度', result: '查看结果', hide: '在后台继续',
    starting: '正在准备重装…', checking: '正在检查来源和安装包…', backingUp: '正在备份原安装…',
    replacing: '正在替换组件文件…', rebuild: '请重新打包并重装组合包',
    installing: '正在安装插件和依赖…', verifying: '正在核验安装文件…',
    applying: '正在应用配置…', restoring: '正在恢复原安装…', waiting: '等待 pnpm 输出…',
    reinstall: '重装', running: '正在重装…', applied: '已重装', disabled: '已重装，保持停用',
    reenable: '已重装，请关闭再开启该组件以同步客户端依赖',
    restart: '已重装，重启 DSH 后生效', busy: '正在重装其他插件，请稍后重试',
    unchanged: '无法重装，原安装未改动', restored: '重装失败，已恢复原安装',
    recoveryFailed: '重装失败，未能完整恢复，请检查备份', error: '未能确认重装结果，请刷新插件列表',
  },
  en: {
    cli: 'Command-line component updates', cliSaving: 'Updating the command and installation protection…',
    cliHelp: 'Allow local processes running as this user with write access to this profile to update bundle components. New terminals that inherit the DSH Web environment prefer this command. In other terminals and agents, replace dsh at the start of the command with the full path below. No PATH changes are needed.',
    protection: 'Duplicate installation protection', ask: 'Ask', block: 'Always block', off: 'Off',
    protectionHelp: 'Prevent duplicate plugin sources. Ask lets you confirm one install. Protection updates this profile’s pnpm settings and lockfile. Turn off before uninstalling.',
    guardUnavailable: 'pnpm protection is unavailable. File menu updates and Web warnings still work. Native and command-line installs may proceed without a prior warning.',
    guardFailed: 'Could not sync protection settings.', conflict: 'Conflicting plugin sources', manage: 'Manage plugins', force: 'Install anyway (once)', cancel: 'Cancel',
    conflictHelp: 'Multiple sources declare the same plugin. The version or settings that take effect may differ from what you expect.',
    incoming: 'New install', inactive: 'Disabled', active: 'Running', installed: 'Installed',
    backup: 'Backup directory', view: 'View reinstall progress', result: 'View result', hide: 'Run in background',
    starting: 'Preparing to reinstall…', checking: 'Checking the source and archive…', backingUp: 'Backing up the installation…',
    replacing: 'Replacing component files…', rebuild: 'Rebuild',
    installing: 'Installing the plugin and dependencies…', verifying: 'Verifying installed files…',
    applying: 'Applying configuration…', restoring: 'Restoring the previous installation…', waiting: 'Waiting for pnpm output…',
    reinstall: 'Reinstall', running: 'Reinstalling…', applied: 'Reinstalled', disabled: 'Reinstalled and still disabled',
    reenable: 'Reinstalled. Turn this component off and back on to sync client dependencies.',
    restart: 'Reinstalled. Restart DSH to apply.', busy: 'Another reinstall is running. Try again later.',
    unchanged: 'Could not reinstall. Original installation unchanged.', restored: 'Reinstall failed. Original installation restored.',
    recoveryFailed: 'Recovery incomplete. Check the backup.', error: 'Could not confirm the result. Refresh the plugin list.',
  },
}

function Reinstall({ pkg, progress, t, close }) {
  const running = useSyncExternalStore(progress.subscribe, () => {
    const task = progress.getSnapshot()
    return task?.status === 'running' ? task.ownerSource ?? task.source : null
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

function Overlay({ usePluginManager, progress, manager, navigation, t, managerText }) {
  const pkg = usePluginManager(state => duplicateTarget(state.install, state.packages))
  const id = usePluginManager(state => failureId(state.install))
  const installed = usePluginManager(({ install }) => install.open && install.phase === 'done' && install.installed)
  const packages = usePluginManager(state => state.packages)
  const task = useSyncExternalStore(progress.subscribe, progress.getSnapshot)
  const prompt = task?.status === 'conflict' ? task : undefined
  return <>
    {installed && <InstalledConflicts key={installed} name={installed} packages={packages} t={t} />}
    {pkg && <FailureAction key={pkg.source} pkg={pkg} progress={progress} close={manager.closeInstall} t={t} />}
    {(id || prompt) && <ConflictPrompt key={prompt?.id ?? id} task={prompt} id={id} progress={progress}
      manager={manager} navigation={navigation} usePluginManager={usePluginManager} t={t} />}
    {task && !prompt && <ReinstallDialog task={task} progress={progress} t={t} managerText={managerText} />}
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
      yield registerSettings(ctx.slots, manager.hooks.pluginManager, progress)
      yield ctx.slots.register({
        name: 'plugins.detail.section', id: plugin, locale: plugin, inject,
      }, PackageConflicts)
      yield ctx.slots.register({
        name: 'shell.overlay', id: plugin, locale: plugin, inject: () => ({ ...inject(), manager, navigation: ctx.pluginNavigation, managerText }),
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
