import { useState } from 'react'
import {
  Button, IconCheckCircleFillRegular, IconChevronDownOutlineRegular, IconCloseOutlineMedium,
  IconWarningOutlineRegular, Input, Modal, StateDot, TerminalBlock, Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.module.css'

/** TerminalBlock 由调用方提供文案，直接使用插件管理页当前语言的安装词条。 */
function terminalLabels(text) {
  return {
    commandLine: n => text('terminalCommandLine', { n: String(n) }),
    exitCode: code => text('terminalExitCode', { code: String(code) }),
    signal: signal => text('terminalSignal', { signal }),
    noExitCode: text('terminalNoExitCode'), noOutput: text('terminalNoOutput'),
    running: text('terminalRunning'), failed: text('terminalFailed'), done: text('terminalDone'),
    copy: text('terminalCopy'), copied: text('terminalCopied'),
    collapse: text('terminalCollapse'), collapseAria: text('terminalCollapseAria'),
    expand: n => text('terminalExpand', { n: String(n) }),
    expandAria: n => text('terminalExpandAria', { n: String(n) }),
  }
}

/** 沿用安装向导的布局与原生控件。重装有独立的回退流程，关闭弹框不会取消 Host 的操作。 */
export function ReinstallDialog({ task, progress, t, managerText }) {
  const [expanded, setExpanded] = useState(false)
  const { name, source, logs = [], status, version, message, backupPath } = task
  const running = status === 'running'
  const ok = status === 'applied' || status === 'disabled'
  const title = t(status)
  const close = () => progress.set(running ? { ...task, hidden: true } : null)
  // 恢复不完整时必须让用户看到并能复制备份目录。
  if (task.hidden && !backupPath) {
    if (running) return null
    return <Toast text={name + ' · ' + title} holdMs={ok ? 3000 : 10000} tone={ok ? 'success' : undefined}
      actions={[{ prefix: ' · ', label: t('result'), onClick: () => progress.set({ ...task, hidden: false }) }]}
      onDone={close} />
  }
  const action = running ? t('hide') : managerText('installClose')
  return <Modal open headless className={css.installDialog} title={title} onClose={close}>
    <div className={css.wizard}>
      <div className={css.wizardHead}>
        <span />
        <button type="button" className={css.wizardClose} aria-label={managerText('close')} title={action} onClick={close}>
          <IconCloseOutlineMedium size={14} />
        </button>
      </div>
      <div className={css.wizardScroll}>
        <div className={css.wizardHero}>
          <span className={css.wizardIcon} data-state={running ? 'ongoing' : ok ? 'done' : 'error'} aria-hidden="true">
            {running ? <StateDot state="ongoing" size={28} /> : ok
              ? <IconCheckCircleFillRegular size={28} /> : <IconWarningOutlineRegular size={28} />}
          </span>
          <h2 className={css.wizardTitle} role={running || ok ? 'status' : 'alert'}>{title}</h2>
          {running && <p className={css.wizardSub} role="status">{t(task.phase)}</p>}
          {task.rebuild && <p className={css.wizardSub}>{t('rebuild') + ' ' + task.owner}</p>}
          {message && <p className={css.wizardSub}>{message}</p>}
        </div>
        <div className={css.subject}>
          <p className={css.subjectName}>{name}</p>
          {task.ownerSource && <p className={css.subjectMeta}>{task.owner}</p>}
          {version && <p className={css.subjectMeta}>{managerText('installVersion', { version })}</p>}
          <p className={css.subjectSpec}>{source.slice('file:'.length)}</p>
        </div>
        {backupPath && <label className={css.installField}>
          {t('backup')}
          <Input aria-label={t('backup')} readOnly value={backupPath} onFocus={event => event.target.select()} />
        </label>}
        {(running || logs.length > 0) && <div className={css.wizardFoot}>
          {!task.ownerSource && <button type="button" className={css.detailsToggle} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {managerText(expanded ? 'installDetailsHide' : 'installDetailsShow')}
            <IconChevronDownOutlineRegular className={css.detailsChevron} />
          </button>}
          {running && <Button size="sm" variant="outline" className={css.footAction} onClick={close}>{action}</Button>}
        </div>}
        {expanded && (logs.length ? <div className={css.detailsBody}>
          <p className={css.installLocation}>{managerText('installLocation', { dir: logs[0].cwd })}</p>
          {logs.map(log => <TerminalBlock key={log.command} command={log.command} output={log.output}
            exitCode={running ? log.exitCode : log.exitCode ?? null}
            running={running && log.exitCode === undefined} maxLines={12} className={css.terminal}
            labels={terminalLabels(managerText)} />)}
        </div> : running && <p className={css.installLocation}>{t('waiting')}</p>)}
      </div>
      {!running && <Button variant="primary" className={css.wide} onClick={close}>{action}</Button>}
    </div>
  </Modal>
}
