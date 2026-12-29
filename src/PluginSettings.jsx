import { useEffect, useState, useSyncExternalStore } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.module.css'
import { plugin } from './source.js'
import { ConflictNotice, settings } from './ConflictNotice.jsx'

/** 当前 Profile 的开关只在真正提供重装器的包上显示。其他包只展示与自己相关的冲突。 */
export function PluginSettings({ subject, usePluginManager, progress, t }) {
  const running = useSyncExternalStore(progress.subscribe, () => progress.getSnapshot()?.status === 'running')
  const packages = usePluginManager(state => state.packages)
  const pkg = subject.kind === 'bundle' && packages.find(item => item.name === subject.pkg.name)
  const owner = pkg?.enabled && (pkg.name === plugin || pkg.rows.some(row => row.moduleName === plugin && row.enabled))
  const [state, setState] = useState(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!pkg || running || (!pkg.enabled && !pkg.installed)) return
    let active = true
    settings({ action: 'details' }).then(value => { if (active) setState(value) },
      error => { if (active) setState({ message: error.message }) })
    return () => { active = false }
  }, [pkg, running])
  if (!pkg || !state) return null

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
  const conflicts = state.conflicts?.filter(item => item.providers.includes(pkg.name))
  if (!owner && !conflicts?.length) return null
  return <section className={css.detailSection}>
    <ConflictNotice conflicts={conflicts} packages={packages} t={t} />
    {owner && <>
      <div className={css.rowLine}>
        <div className={css.rowMain}>
          <h3 className={css.sectionTitle}>{t('protection')}</h3>
          <span className={css.detailDesc}>{t('protectionHelp')}</span>
        </div>
        <select aria-label={t('protection')} value={state.mode} disabled={saving || running || !state.dir}
          onChange={event => change({ mode: event.target.value })}>
          {['ask', 'block', 'off'].map(value => <option key={value} value={value}>{t(value)}</option>)}
        </select>
      </div>
      {state.bin && <div className={css.rowLine}>
        <div className={css.rowMain}>
          <h3 className={css.sectionTitle}>{t('cli')}</h3>
          <span className={css.detailDesc}>{t('cliHelp')}</span>
          <code className={css.rowModule}>{state.bin}</code>
        </div>
        <Switch label={t('cli')} checked={!!state.enabled} disabled={saving || running}
          onChange={enabled => change({ enabled })} />
      </div>}
      {saving && <span role="status" className={css.detailDesc}>{t('cliSaving')}</span>}
      {state.protectionError && <p role="alert" className={css.rowFailure}>
        {t(!state.registered && state.mode !== 'off' ? 'guardUnavailable' : 'guardFailed')} {state.protectionError}
      </p>}
      {state.message && <p className={css.rowFailure} role="alert">{state.message}</p>}
    </>}
  </section>
}
