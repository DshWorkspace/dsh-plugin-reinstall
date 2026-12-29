import { useEffect, useState, useSyncExternalStore } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.module.css'
import { cliEndpoint, plugin, workspace } from './source.js'

async function settings(body) {
  const response = await fetch(new URL(cliEndpoint.slice(1), document.baseURI), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (response.status === 404 || response.status === 403) return null
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return response.json()
}

/** 开关属于当前 Host 的 Profile。单装和内嵌时分别只在提供重装器的包详情显示。 */
export function CliSwitch({ subject, usePluginManager, progress, t }) {
  // 整包 HMR 时 Client 可能早于 Host 路由恢复。Web 重装结算后再读，CLI 自更新则跟随管理器刷新。
  const running = useSyncExternalStore(progress.subscribe, () => progress.getSnapshot()?.status === 'running')
  const owner = usePluginManager(state => subject.kind === 'bundle' && state.packages.find(pkg =>
    pkg.name === subject.pkg.name && pkg.enabled && (pkg.name === plugin || (pkg.name === workspace
      && pkg.rows.some(row => row.rowId === plugin && row.moduleName === plugin)))))
  const [state, setState] = useState(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!owner || running) return
    let active = true
    settings({ action: 'status' }).then(value => { if (active) setState(value) },
      error => { if (active) setState({ message: error.message }) })
    return () => { active = false }
  }, [owner, running])
  if (!owner || !state) return null

  const change = async enabled => {
    setSaving(true)
    try {
      const result = await settings({ enabled, dir: state.dir })
      setState(result?.status === 'busy' ? { ...state, message: t('busy') } : result)
    } catch (error) {
      setState({ ...state, message: error.message })
    } finally {
      setSaving(false)
    }
  }
  return <section className={css.detailSection}>
    <div className={css.rowLine}>
      <div className={css.rowMain}>
        <h3 className={css.sectionTitle}>{t('cli')}</h3>
        <span className={css.detailDesc}>{t('cliHelp')}</span>
        <code className={css.rowModule}>{state.bin}</code>
        <span className={css.detailDesc}>{saving ? t('cliSaving') : t('cliFiles')}</span>
      </div>
      <Switch label={t('cli')} checked={!!state.enabled} disabled={saving || running || !state.bin} onChange={change} />
    </div>
    {state.message && <p className={css.rowFailure} role="alert">{state.message}</p>}
  </section>
}
