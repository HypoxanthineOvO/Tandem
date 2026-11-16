import { defaultUiText, type UiText } from './copy.ts'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { groupPickerModels, pickerSelection, type PickerGroup, type PickerSelection } from './model-picker-data.ts'
import { clientStyles } from './styles.ts'

type Group = PickerGroup
type Selection = PickerSelection
const FAVORITES_KEY = 'tandem.model-picker.starred.v1'
function readFavorites(): string[] { try { const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(0, 200) : [] } catch { return [] } }

export function InstantModelPicker({ groups, current, pending, loading = false, onSelect, onCancel, error, onReload, failures = [], ui = defaultUiText }: { ui?: UiText; groups: readonly Group[]; current: Selection | null; pending: boolean; loading?: boolean; onSelect(selection: Selection): Promise<void>; onCancel(): void; error?: string | null; onReload(): void; failures?: readonly { id: string; name: string; message: string }[] }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [provider, setProvider] = useState('')
  const [favorites, setFavorites] = useState(readFavorites)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [failure, setFailure] = useState('')
  const [sources, setSources] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  useEffect(() => { dialog.current?.showModal(); search.current?.focus() }, [])
  const rows = useMemo(() => groupPickerModels(groups, provider, query), [groups, provider, query])
  const visibleRows = useMemo(() => favoritesOnly ? rows.filter(row => row.sources.some(source => favorites.includes(source.key))) : rows, [rows, favoritesOnly, favorites])
  const select = async (selection: Selection) => { if (busy || pending) return; setBusy(true); setFailure(''); try { await onSelect(selection) } catch (caught) { setFailure(caught instanceof Error ? caught.message : String(caught)) } finally { setBusy(false) } }
  const star = (key: string) => { const next = favorites.includes(key) ? favorites.filter(item => item !== key) : [...favorites, key].slice(-200); setFavorites(next); try { localStorage.setItem(FAVORITES_KEY, JSON.stringify(next)) } catch { /* Storage may be unavailable in private browsing. */ } }
  const effortOptions = groups.find(group => group.id === current?.provider)?.models.find(model => model.id === current?.model)?.reasoning?.efforts ?? []
  return <dialog ref={dialog} className="at-picker at-root" aria-label={ui('modelSelection')} aria-busy={busy || pending} onCancel={event => { event.preventDefault(); if (!busy && !pending) onCancel() }}>
    <header className="at-picker-head"><h2>{ui('modelSelection')}</h2><button className="at-action" type="button" disabled={busy || pending} aria-label={ui('close')} onClick={onCancel}>×</button></header>
    <label className="at-picker-search"><input ref={search} type="search" placeholder={ui('searchModels')} aria-label={ui('searchModels')} value={query} onChange={event => setQuery(event.target.value)} /></label>
    <div className="at-picker-body">
      <nav className="at-picker-providers" aria-label="Provider"><button type="button" aria-pressed={!provider && !favoritesOnly} onClick={() => { setProvider(''); setFavoritesOnly(false) }}>{ui('all')}</button><button type="button" aria-pressed={favoritesOnly} onClick={() => { setProvider(''); setFavoritesOnly(true) }}>{ui('favorites')}</button>{groups.map(group => <button key={group.id} type="button" aria-pressed={provider === group.id} onClick={() => { setProvider(group.id); setFavoritesOnly(false) }}>{group.name || group.id}</button>)}</nav>
      {loading && <p className="at-muted" role="status">{ui('loadingModels')}</p>}
      {!loading && groups.length === 0 ? <p className="at-muted" role="status">{ui('noModels')}</p> : !loading && visibleRows.length === 0 ? <p className="at-muted" role="status">{favoritesOnly ? ui('noFavorites') : ui('noMatches')}</p> : <div className="at-model-list">{visibleRows.map(({ model, key, sources: routes }) => {
        const source = routes.find(route => route.group.id === sources[key]) ?? routes.find(route => route.group.id === current?.provider) ?? routes[0]!
        const selected = routes.some(route => current?.provider === route.group.id && current.model === model.id)
        const starred = routes.some(route => favorites.includes(route.key))
        return <div className="at-model-row" key={key}><button className="at-model-choice" type="button" aria-pressed={selected} disabled={busy || pending} onClick={() => void select(pickerSelection(source.group, source.model, current))}><span>{model.name || model.id}</span><span className="at-muted">{source.group.name || source.group.id} · {model.id}</span>{selected && <strong aria-label={ui('selected')}>✓</strong>}</button>{routes.length > 1 && <label className="at-muted at-model-source">{ui('source')}<select aria-label={`${model.name || model.id} ${ui('source')}`} value={source.group.id} disabled={busy || pending} onChange={event => { const provider = event.target.value; setSources(old => ({ ...old, [key]: provider })); const next = routes.find(route => route.group.id === provider)!; void select(pickerSelection(next.group, next.model, current)) }}>{routes.map(route => <option key={route.group.id} value={route.group.id}>{route.group.name || route.group.id}</option>)}</select></label>}<button className="at-model-star" type="button" disabled={busy || pending} aria-label={`${starred ? ui('unstar') : ui('favorites')} ${model.name || model.id}`} aria-pressed={starred} onClick={() => { if (starred) { const next = favorites.filter(item => !routes.some(route => route.key === item)); setFavorites(next); try { localStorage.setItem(FAVORITES_KEY, JSON.stringify(next)) } catch { /* Storage can be unavailable. */ } } else star(source.key) }}>★</button></div>
       })}</div>}
    </div>
    {failures.length > 0 && <div className="at-alert" role="alert">{failures.map((item, index) => <p key={`${item.id}-${index}`}>{item.name || item.id} ({item.id}) {ui('loadFailed')}: {item.message}</p>)}<button className="at-action" type="button" onClick={onReload}>{ui('retry')}</button></div>}
    {(error || failure) && <div className="at-alert" role="alert">{failure || error}<button className="at-action" type="button" onClick={onReload}>{ui('retry')}</button></div>}
    <footer className="at-picker-foot"><span className="at-muted">{pending || busy ? ui('applying') : current ? `${current.provider} / ${current.model}` : ''}</span><div className="at-picker-options">{current && effortOptions.length > 0 && <label className="at-muted">Effort <select aria-label="Effort" disabled={busy || pending} value={current.reasoningEffort ?? ''} onChange={event => void select({ ...current, ...(event.target.value ? { reasoningEffort: event.target.value } : { reasoningEffort: undefined }) })}><option value="">{ui('modelDefault')}</option>{effortOptions.map((effort: any) => <option key={effort.id} value={effort.id}>{effort.name || effort.id}</option>)}</select></label>}</div></footer>
    <style>{clientStyles}</style>
  </dialog>
}
