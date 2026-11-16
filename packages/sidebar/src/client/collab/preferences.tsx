/** Browser-persisted collaboration view preferences shared by the panel and drawer. */
import { useSyncExternalStore, type ReactNode } from 'react'
import { t } from '../locales.ts'
import css from './collab.module.css'

const KEY = 'dsh-better-sidebar.collaboration-view.v1'
const EVENT = 'dsh-better-sidebar:collaboration-preferences'
export interface CollabPreferences { view: 'tree' | 'graph'; autoFold: boolean }
export function readCollabPreferences(): CollabPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<CollabPreferences>
    return { view: value.view === 'graph' ? 'graph' : 'tree', autoFold: value.autoFold !== false }
  } catch (_error) { return { view: 'tree', autoFold: true } }
}
export function saveCollabPreferences(patch: Partial<CollabPreferences>): void {
  localStorage.setItem(KEY, JSON.stringify({ ...readCollabPreferences(), ...patch }))
  window.dispatchEvent(new Event(EVENT))
}
function subscribe(listener: () => void): () => void {
  window.addEventListener(EVENT, listener)
  window.addEventListener('storage', listener)
  return () => { window.removeEventListener(EVENT, listener); window.removeEventListener('storage', listener) }
}
function snapshot(): string { return JSON.stringify(readCollabPreferences()) }
export function useCollabPreferences(): CollabPreferences {
  return JSON.parse(useSyncExternalStore(subscribe, snapshot, () => '{"view":"tree","autoFold":true}')) as CollabPreferences
}
export function CollabSettings(): ReactNode {
  const prefs = useCollabPreferences()
  return <details className={css.settings} data-collab-settings>
    <summary aria-label={t('collabSettings')} title={t('collabSettings')}>⚙</summary>
    <div className={css.settingsBody}>
      <label>{t('collabDefaultView')}<select value={prefs.view} onChange={event => saveCollabPreferences({ view: event.target.value === 'graph' ? 'graph' : 'tree' })}>
        <option value="tree">{t('collabViewTree')}</option><option value="graph">{t('collabViewGraph')}</option>
      </select></label>
      <label><input type="checkbox" checked={prefs.autoFold} onChange={event => saveCollabPreferences({ autoFold: event.target.checked })} />{t('collabAutoFold')}</label>
    </div>
  </details>
}
