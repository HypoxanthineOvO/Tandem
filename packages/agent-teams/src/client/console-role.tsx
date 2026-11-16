import React from 'react'
import { defaultUiText, type UiText } from './copy.ts'

type Model = { provider: string; model: string; name?: string; efforts?: string[] }
type Route = { provider: string; model: string; effort?: string }
type Entry = { kind: 'inherit-parent' | 'exact'; primary?: Route; fallback: Route[]; onUnavailable: 'stop' | 'fallback' }
export function ConsoleRoleEditor({ role, entry, models, disabled, onChange, ui = defaultUiText }: { ui?: UiText; role: string; entry: Entry; models: readonly Model[]; disabled: boolean; onChange(value: Entry): void }) {
  const key = (route?: Route) => route ? JSON.stringify([route.provider, route.model]) : ''
  const selected = models.find(model => key(model) === key(entry.primary))
  const routeSelect = (value: Route | undefined, label: string, change: (route?: Route) => void, index?: number) => <label className="at-field" key={label}>{label}<select aria-label={label} disabled={disabled || index !== undefined && index > entry.fallback.length} value={key(value)} onChange={event => { const model = models.find(candidate => key(candidate) === event.target.value); change(model ? { provider: model.provider, model: model.model } : undefined) }}><option value="">{index === undefined ? ui('inherit') : ui('noneRemove')}</option>{models.map(model => <option key={key(model)} value={key(model)} disabled={index !== undefined && (key(model) === key(entry.primary) || entry.fallback.some((route, position) => position !== index && key(route) === key(model)))}>{model.name || model.model} · {model.provider}</option>)}</select></label>
  const setPrimary = (route?: Route) => onChange(route ? { ...entry, kind: 'exact', primary: route, fallback: entry.fallback.filter(item => key(item) !== key(route)) } : { kind: 'inherit-parent', fallback: entry.fallback, onUnavailable: entry.onUnavailable })
  return <article className="at-role at-root">
    <h3>{role}</h3>
    {routeSelect(entry.kind === 'exact' ? entry.primary : undefined, ui('primaryModel'), setPrimary)}
    {entry.kind === 'exact' && <>
      <label className="at-field">Effort<select disabled={disabled} value={entry.primary?.effort ?? ''} onChange={event => onChange({ ...entry, primary: { ...entry.primary!, ...(event.target.value ? { effort: event.target.value } : { effort: undefined }) } })}><option value="">{ui('modelDefault')}</option>{selected?.efforts?.map(effort => <option key={effort}>{effort}</option>)}</select></label>
      <label className="at-field">{ui('unavailableAction')}<select disabled={disabled} value={entry.onUnavailable} onChange={event => onChange({ ...entry, onUnavailable: event.target.value as Entry['onUnavailable'] })}><option value="stop">{ui('stop')}</option><option value="fallback">{ui('orderedFallback')}</option></select></label>
      {entry.onUnavailable === 'fallback' && [0, 1, 2].map(index => routeSelect(entry.fallback[index], `${ui('fallback')} ${index + 1}`, route => {
        if (index > entry.fallback.length || route && (key(route) === key(entry.primary) || entry.fallback.some((item, position) => position !== index && key(item) === key(route)))) return
        const fallback = [...entry.fallback]
        if (route) fallback.splice(index, 1, route); else fallback.splice(index, 1)
        onChange({ ...entry, fallback: fallback.slice(0, 3) })
      }, index))}
    </>}
  </article>
}
