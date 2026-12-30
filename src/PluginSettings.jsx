import { useEffect, useState, useSyncExternalStore } from 'react'
import { IconChevronDownOutlineRegular, Menu, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import row from '@deepseek-ai/dsh-client-ui-settings-general/src/client/DesktopChannelRow.module.css'
import css from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.module.css'
import { plugin } from './source.js'
import { settings } from './ConflictNotice.jsx'

/** 管理页的包快照在首次打开时才加载。沿用实际启用的行 ID，组合包名和行 ID 都可能与模块名不同。 */
function settingsKey(packages) {
  for (const pkg of packages) {
    if (!pkg.enabled) continue
    const owner = pkg.rows.find(item => item.moduleName === plugin && item.enabled)
    if (owner) return pkg.name === plugin ? plugin : pkg.name + '#' + owner.rowId
  }
}

/** 只在归属变化时重新注册，避免刷新插件列表打断正在保存的设置。 */
export function registerSettings(slots, store, progress) {
  let key, remove
  const sync = () => {
    const next = settingsKey(store.getSnapshot().packages)
    if (key === next) return
    key = next
    remove?.()
    remove = key && slots.register({
      name: key === plugin ? 'plugins.bundle.config' : 'plugins.row.config',
      key, locale: plugin, inject: () => ({ progress }),
    }, PluginSettings)
  }
  const unsubscribe = store.subscribe(sync)
  sync()
  return () => { unsubscribe(); remove?.() }
}

function PluginSettings({ view, progress, t }) {
  return view === 'page' ? <SettingsForm progress={progress} t={t} /> : null
}

/** 两项设置属于当前 Profile，沿用 Host 的互斥与即时保存，不写入组件行配置。 */
function SettingsForm({ progress, t }) {
  const running = useSyncExternalStore(progress.subscribe, () => progress.getSnapshot()?.status === 'running')
  const [state, setState] = useState(null)
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (running) {
      setOpen(false)
      return
    }
    let active = true
    settings({ action: 'status' }).then(value => { if (active) setState(value) },
      error => { if (active) setState({ message: error.message }) })
    return () => { active = false }
  }, [running])
  if (!state) return null

  const change = async patch => {
    setSaving(true)
    try {
      const result = await settings({ ...patch, dir: state.dir })
      setState(result?.status === 'busy' ? { ...state, message: t('busy') } : { ...state, message: undefined, ...result })
    } catch (error) {
      setState({ ...state, message: error.message })
    } finally {
      setSaving(false)
    }
  }
  const disabled = saving || running || !state.dir
  // 通用设置由外层分组移除末行分隔线，插件配置区只提供整体的分区间距。
  return <div>
    <div className={row.row} style={state.bin ? undefined : { borderBottom: 0 }}>
      <div className={row.rowText}>
        <div className={row.title}>{t('protection')}</div>
        <div className={row.description}>{t('protectionHelp')}</div>
      </div>
      <Menu open={open} onClose={() => setOpen(false)} portal align="end" selectedId={state.mode}
        items={['ask', 'block', 'off'].map(id => ({ id, label: t(id) }))}
        onSelect={mode => {
          setOpen(false)
          if (!disabled && mode !== state.mode) void change({ mode })
        }}
        anchor={<button type="button" className={row.selector} disabled={disabled}
          aria-label={t('protection')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
          {state.mode && t(state.mode)}
          <IconChevronDownOutlineRegular className={row.chevron} />
        </button>} />
    </div>
    {state.bin && <div className={row.row} style={{ borderBottom: 0 }}>
      <div className={row.rowText}>
        <div className={row.title}>{t('cli')}</div>
        <div className={row.description}>{t('cliHelp')}</div>
        <code className={css.subjectSpec}>{state.bin}/dsh</code>
      </div>
      <Switch label={t('cli')} checked={!!state.enabled} disabled={disabled} onChange={enabled => change({ enabled })} />
    </div>}
    {saving && <span role="status" className={row.description}>{t('cliSaving')}</span>}
    {state.protectionError && <p role="alert" className={css.rowFailure}>
      {t(!state.registered && state.mode !== 'off' ? 'guardUnavailable' : 'guardFailed')} {state.protectionError}
    </p>}
    {state.message && <p className={css.rowFailure} role="alert">{state.message}</p>}
  </div>
}
