/** Browser-persisted collaboration view preferences shared by the panel and drawer. */
import { useSyncExternalStore, type ReactNode } from 'react'
import { SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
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
/**
 * The Tasks view preferences, rendered in Settings › right column (spec 04
 * §3.1 / S-14: the panel's own gear is gone). Default view and the
 * "auto-fold finished nodes" switch.
 */
export function CollabSettings(): ReactNode {
  const prefs = useCollabPreferences()
  return <div className={css.settingsPanel} data-collab-settings>
    <div className={css.settingsRow}>
      <span>{t('collabDefaultView')}</span>
      <SegmentedControl
        id="collab-default-view"
        value={prefs.view}
        label={t('collabDefaultView')}
        options={[{ value: 'tree', label: t('collabViewTree') }, { value: 'graph', label: t('collabViewGraph') }]}
        onChange={view => { saveCollabPreferences({ view }) }}
      />
    </div>
    <div className={css.settingsRow}>
      <span>{t('collabAutoFold')}</span>
      <Switch checked={prefs.autoFold} label={t('collabAutoFold')} onChange={autoFold => { saveCollabPreferences({ autoFold }) }} />
    </div>
  </div>
}
