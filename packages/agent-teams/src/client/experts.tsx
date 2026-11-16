import React, { useEffect, useState } from 'react'
import { PRODUCT_NAME } from '../branding.ts'
import { ConsoleRoleEditor } from './console-role.tsx'
import { clientStyles } from './styles.ts'
import { rebaseExperts } from './expert-draft.ts'
import { routeTransition } from '../route-receipt.ts'
import type { FailureText } from './failure-data.ts'
import { FailureCard } from './failure-card.tsx'
import { defaultUiText, type UiText } from './copy.ts'

interface Rpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: any; error?: { message?: string } }> }
const TOOL_NAMES = ['delegate', 'agent_runtime', 'configure_provider_policy', 'provider_capacity', 'collab_status']
const ROLE_NAMES: Record<string, string> = { 'executor-light': 'Executor · Light', executor: 'Executor', mentor: 'Mentor', reviewer: 'Reviewer', consultant: 'Consultant', writer: 'Writer', frontend: 'Frontend', media: 'Media', computer: 'Computer' }

export function TechnicalResult(props: any) {
  const content = props.block?.content ?? props.block?.message?.content
  const text = Array.isArray(content) ? content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('\n') : typeof content === 'string' ? content : JSON.stringify(props.block ?? {})
  let value: any
  try { value = JSON.parse(text) } catch { /* Keep non-JSON tool output readable. */ }
  const sessions = Array.isArray(value?.sessions) ? value.sessions : []
  return <details className="at-technical at-root"><summary>{props.toolName} · {props.phase ?? 'result'}</summary><div className="at-technical-body">{sessions.map((row: any) => <RuntimeCard key={row.sessionId} row={row} t={props.t} ui={props.ui} />)}<pre>{text}</pre></div></details>
}

export function RuntimeCard({ row, t, ui = defaultUiText }: { row: any; t?: FailureText; ui?: UiText }) {
  const actual = row.actual?.dispatch
  return <article className="at-runtime-row"><strong>{row.role?.label ?? row.sessionId}</strong><p>{actual ? `${actual.provider} / ${actual.model}` : row.actualState === 'unavailable' ? ui('readUnavailable') : ui('notRequested')}</p>{row.configured && <p className="at-muted">{ui('configured')}: {row.configured.provider} / {row.configured.model}</p>}{row.recentFailure && <FailureCard failure={row.recentFailure.failure} t={t} />}{row.history?.length > 0 && <details className="at-timeline"><summary>{ui('timeline')} ({row.historyCount ?? row.history.length})</summary><div className="at-timeline-detail">{row.history.map((event: any, index: number) => <div key={`${event.at}-${index}`}>{new Date(event.at).toLocaleTimeString()} · {event.kind ?? event.reasonCode} · {event.actual ? routeTransition(event) : ""}</div>)}</div></details>}</article>
}
export function Experts({ rpc, t, ui = defaultUiText }: { rpc: Rpc; t?: FailureText; ui?: UiText }) {
  const [data, setData] = useState<any>()
  const [base, setBase] = useState<any>()
  const [conflict, setConflict] = useState(false)
  const accept = (value: any) => { setData(value); setBase(value); setConflict(false) }
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [poolChoice, setPoolChoice] = useState('')
  async function call(method: string, payload: any = {}) { const result = await rpc.call('/api', `agentTeams.experts.${method}`, payload); if (!result.ok) throw new Error(result.error?.message ?? ui('operationFailed')); return result.value }
  useEffect(() => { let active = true; void call('read').then(value => { if (active) accept(value) }, caught => { if (active) setError(String(caught)) }); return () => { active = false } }, [])
  const update = (role: string, entry: any) => setData((old: any) => ({ ...old, routing: { ...old.routing, roles: { ...old.routing.roles, [role]: entry } } }))
  const ensurePool = (model: any) => setData((old: any) => ({ ...old, enabled: true, desiredPool: old.desiredPool.some((item: any) => item.provider === model.provider && item.model === model.model) ? old.desiredPool : [...old.desiredPool, { provider: model.provider, model: model.model }] }))
  async function run(action: () => Promise<any>) {
    setBusy(true); setError('')
    try { accept(await action()) }
    catch (caught) { const message = String(caught); setError(message); if (/conflict|revision/i.test(message)) setConflict(true) }
    finally { setBusy(false) }
  }
  async function reapply() {
    setBusy(true); setError('')
    try { const latest = await call('read'); setData(rebaseExperts(base, data, latest)); setBase(latest); setConflict(false) }
    catch (caught) { setError(String(caught)) }
    finally { setBusy(false) }
  }
  if (!data) return <section className="at-panel at-root"><h2>{PRODUCT_NAME} · {ui('experts')}</h2><p role="status">{error || ui('readingConfig')}</p>{error && <button className="at-action" onClick={() => void run(() => call('read'))}>{ui('retry')}</button>}<style>{clientStyles}</style></section>
  const routeName = (route?: any) => route ? `${data.catalog.find((item: any) => item.provider === route.provider && item.model === route.model)?.name ?? route.model} · ${route.provider}` : ui('inherit')
  const roles = Object.entries(data.routing.roles) as [string, any][]
  const poolKey = (route: any) => JSON.stringify([route.provider, route.model])
  const poolModels = data.catalog.filter((model: any) => !data.desiredPool.some((route: any) => route.provider === model.provider && route.model === model.model))
  const poolChoiceModel = data.catalog.find((model: any) => poolKey(model) === poolChoice)
  const isRequired = (route: any) => roles.some(([, entry]) => entry.kind === 'exact' && entry.primary?.provider === route.provider && entry.primary?.model === route.model || entry.fallback?.some((item: any) => item.provider === route.provider && item.model === route.model))
  const changePool = (next: any[]) => setData((old: any) => ({ ...old, desiredPool: next, enabled: old.enabled || next.length > 0 }))
  return <section className="at-panel at-root"><h2>{PRODUCT_NAME} · {ui('experts')}</h2>
    <div className="at-toolbar"><button className="at-action" disabled={busy} onClick={() => void run(() => call('read'))}>{ui('refresh')}</button>{data.consistent === false && <span className="at-alert" role="alert">{ui('inconsistent')}</span>}{busy && <span className="at-muted" role="status">{ui('saving')}</span>}</div>
    {conflict ? <div className="at-alert" role="alert"><p>{ui('conflict')}</p><div className="at-toolbar"><button className="at-action" disabled={busy} onClick={() => void run(() => call('read'))}>{ui('loadLatest')}</button><button className="at-action" disabled={busy} onClick={() => void reapply()}>{ui('reapply')}</button></div></div> : error && <p className="at-alert" role="alert">{error}</p>}
    {data.templateStatus?.unmatchedRoles?.length > 0 && <p className="at-alert" role="status">{ui('unmatched')}: {data.templateStatus.unmatchedRoles.join(', ')}</p>}
    <fieldset disabled={busy || conflict} className="at-root"><legend>{ui('templates')}</legend>{data.templates.map((id: string) => <button className="at-action" key={id} onClick={() => void run(() => call('applyTemplate', { id, sourceRevision: data.sourceRevision, poolRevision: data.poolRevision }))}>{ui('apply')} {id}</button>)}</fieldset>
    <section><h3>{ui('roles')}</h3><p className="at-muted">{ui('roleHint')}</p><div className="at-role-grid">{roles.map(([role, entry]) => <div className="at-route" key={role}><ConsoleRoleEditor ui={ui} role={ROLE_NAMES[role] ?? role} entry={entry} models={data.catalog} disabled={busy} onChange={next => { if (next.kind === 'exact' && next.primary) ensurePool(next.primary); next.fallback.forEach(ensurePool); update(role, next) }} /><div className="at-role-row"><span>{ui('primary')}</span><span className="at-role-model">{entry.kind === 'exact' ? routeName(entry.primary) : ui('inherit')}</span></div><div className="at-role-row"><span>{ui('fallback')}</span><span className="at-role-model">{entry.fallback.length ? entry.fallback.map(routeName).join(' → ') : ui('none')}</span></div></div>)}</div></section>
    <section><h3>{ui('pool')}</h3><div className="at-pool-list">{data.desiredPool.map((route: any) => <div className="at-pool-item" key={poolKey(route)}><span>{routeName(route)}</span><button className="at-action" type="button" disabled={busy || isRequired(route)} title={isRequired(route) ? ui('requiredModel') : ui('removeModel')} onClick={() => changePool(data.desiredPool.filter((item: any) => poolKey(item) !== poolKey(route)))}>{ui('remove')}</button></div>)}{data.desiredPool.length === 0 && <p className="at-muted">{ui('emptyPool')}</p>}</div><div className="at-toolbar"><label className="at-pool-select">{ui('addModel')} <select aria-label={ui('addModel')} disabled={busy || poolModels.length === 0} value={poolChoice} onChange={event => setPoolChoice(event.target.value)}><option value="">{ui('chooseRegistered')}</option>{poolModels.map((model: any) => <option key={poolKey(model)} value={poolKey(model)}>{routeName(model)}</option>)}</select></label><button className="at-action" type="button" disabled={busy || !poolChoiceModel} onClick={() => { if (!poolChoiceModel) return; changePool([...data.desiredPool, { provider: poolChoiceModel.provider, model: poolChoiceModel.model }]); setPoolChoice('') }}>{ui('add')}</button></div></section>
    <div className="at-toolbar"><button className="at-action at-action-primary" disabled={busy || conflict} onClick={() => void run(() => call('save', { routing: data.routing, desiredPool: data.desiredPool, enabled: data.enabled, sourceRevision: data.sourceRevision, poolRevision: data.poolRevision }))}>{data.consistent === false ? ui('repair') : ui('save')}</button></div>
    <style>{clientStyles}</style>
  </section>
}

export function installExperts(ctx: any) {
  const rpc = ctx.get('connection').rpc
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'agent-teams', order: 86, locale: 'agent-teams.failure', label: () => ctx.get('locale').bind('agent-teams.ui')('experts'), inject: () => ({ rpc, ui: ctx.get('locale').bind('agent-teams.ui') }) }, Experts))
  ctx.slots.inject('tool.call.toolview', function* () { for (const toolName of TOOL_NAMES) yield ctx.slots.register({ name: 'tool.call.toolview', key: toolName, priority: -20, locale: 'agent-teams.failure', inject: () => ({ ui: ctx.get('locale').bind('agent-teams.ui') }) }, TechnicalResult) })
}
