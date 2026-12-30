import { useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.module.css'
import { cliEndpoint } from './source.js'
import { confirmInstall } from './progress.js'

export async function settings(body) {
  const response = await fetch(new URL(cliEndpoint.slice(1), document.baseURI), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (response.status === 404 || response.status === 403) return null
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return response.json()
}

/** 原生重试会重新检查来源并生成新的 requestId。仅将这次确认关联到同一向导的新请求。 */
function retry(manager, id, spec) {
  const store = manager.hooks.pluginManager
  const previous = store.getSnapshot().install.requestId
  const stop = store.subscribe(() => {
    const install = store.getSnapshot().install
    if (!install.open || install.spec !== spec || !['checking', 'starting'].includes(install.phase)) return stop()
    if (install.phase !== 'starting' || !install.requestId || install.requestId === previous) return
    stop()
    // 传递失败时钩子将再次拒绝，不切换保护策略。
    void settings({ action: 'approve', id, requestId: install.requestId }).catch(() => {})
  })
  manager.runInstall()
}

function sourceLabel(pkg, rowId, component, t, incoming) {
  if (!pkg) return t(incoming ? 'incoming' : 'installed')
  if (!pkg.enabled) return t('inactive')
  const row = pkg.rows.find(item => rowId ? item.rowId === rowId : item.moduleName === component)
  if (row?.phase === 'active') return t('active')
  if (row?.enabled === false) return t('inactive')
  return t('installed')
}

/** 安装前、安装失败和已安装详情共用同一份来源说明。 */
export function ConflictNotice({ conflicts, packages, t, cancel, manage, force, incoming }) {
  if (!conflicts?.length) return null
  return <section className={css.approval}>
    <h3 className={css.approvalTitle}>{t('conflict')}</h3>
    {conflicts.map(({ component, rowId, providers }) => (
      <div className={css.rowMain} key={JSON.stringify([component, rowId, providers])}>
        <strong className={css.rowId}>{component}{rowId && rowId !== component && ' · ' + rowId}</strong>
        {providers.map(name => <span key={name} className={css.rowModule}>
          {name} · {sourceLabel(packages.find(pkg => pkg.name === name), rowId, component, t, !incoming || incoming === name)}
        </span>)}
      </div>
    ))}
    <p className={css.approvalText}>{t('conflictHelp')}</p>
    {cancel && <>
      <div className={css.actions}>
        <Button size="sm" variant="outline" onClick={manage}>{t('manage')}</Button>
        <Button size="sm" variant="outline" onClick={cancel}>{t('cancel')}</Button>
      </div>
      {force && <Button size="sm" variant="outline" onClick={force}>{t('force')}</Button>}
    </>}
  </section>
}

/** 失败信息仅用于定位 Host 产生的冲突记录，不能据此授权。 */
export function failureId(install) {
  if (!install.open || install.phase !== 'failed') return
  const text = [install.failure?.reason, ...install.runs.map(run => run.output)].join('\n')
  return /\[DSH_CONFLICT=([a-f0-9-]{36})\]/.exec(text)?.[1]
}

export function ConflictPrompt({ task, id, manager, navigation, usePluginManager, progress, t }) {
  const packages = usePluginManager(state => state.packages)
  const [failure, setFailure] = useState()
  useEffect(() => {
    // 从文件树进入时管理页可能尚未打开，仍需取得已有来源的实际开关。
    manager.ensure()
    if (!id) return
    let active = true
    settings({ action: 'conflict', id }).then(record => {
      // 复用 DSH 失败向导可滚动的内容区，保留原生重试、取消和脚本审批。
      const area = document.querySelector('[role="dialog"] [data-install-phase="failed"] [role="alert"]')?.parentElement?.parentElement
      if (active && record?.conflicts && area) setFailure({ ...record, area })
    }).catch(() => {})
    return () => { active = false }
  }, [id])
  const conflict = task ?? failure
  if (!conflict) return null
  const cancel = () => task ? progress.set(null) : manager.closeInstall()
  const manage = () => {
    cancel()
    const target = conflict.conflicts.flatMap(item => item.providers).find(name => packages.some(pkg => pkg.name === name))
    if (target) navigation.openBundle(target)
    else navigation.openList()
  }
  const force = async () => {
    let permit = id
    if (task) {
      const confirmation = await confirmInstall(task, progress)
      if (!confirmation) return
      cancel()
      const current = manager.hooks.pluginManager.getSnapshot().install
      if (current.open || current.requestId) return
      navigation.openList()
      manager.openInstall()
      manager.editInstallSpec(task.source.slice(5))
      if (!confirmation.id) return manager.runInstall()
      permit = confirmation.id
    }
    retry(manager, permit, manager.hooks.pluginManager.getSnapshot().install.spec)
  }
  const content = <ConflictNotice conflicts={conflict.conflicts} packages={packages} t={t} incoming={task?.name} cancel={cancel}
    manage={manage} force={conflict.allow ? force : undefined} />
  return task ? <Modal open title={t('conflict')} onClose={cancel}>{content}</Modal> : createPortal(content, failure.area)
}

/** 包列表刷新或重装完成后重新核对实际来源，向导和详情只展示当前包涉及的冲突。 */
function useRelatedConflicts(name, packages, running) {
  const [conflicts, setConflicts] = useState()
  useEffect(() => {
    if (!name || running) return
    let active = true
    settings({ action: 'details' }).then(result => {
      if (active) setConflicts(result?.conflicts)
    }).catch(() => {})
    return () => { active = false }
  }, [name, packages, running])
  return conflicts?.filter(item => item.providers.includes(name))
}

/** 冲突提示属于实际涉及的包，包括停用的包，独立于重装器自己的配置入口。 */
export function PackageConflicts({ subject, usePluginManager, progress, t }) {
  const packages = usePluginManager(state => state.packages)
  const pkg = subject.kind === 'bundle' && packages.find(item => item.name === subject.pkg.name)
  const running = useSyncExternalStore(progress.subscribe, () => progress.getSnapshot()?.status === 'running')
  const conflicts = useRelatedConflicts(pkg?.enabled || pkg?.installed ? pkg.name : undefined, packages, running)
  return <ConflictNotice conflicts={conflicts} packages={packages} t={t} />
}

/** 新下载的包可能到安装后才能读取完整声明。在原生向导提供启用操作前展示实际冲突。 */
export function InstalledConflicts({ name, packages, t }) {
  const conflicts = useRelatedConflicts(name, packages)
  if (!conflicts?.length) return null
  const area = document.querySelector('[role="dialog"] [data-install-phase="done"] [role="status"]')?.parentElement?.parentElement
  return area && createPortal(<ConflictNotice conflicts={conflicts} packages={packages} t={t} />, area)
}
