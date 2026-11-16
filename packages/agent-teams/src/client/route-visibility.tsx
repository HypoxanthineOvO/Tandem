import { defaultUiText, type UiText } from './copy.ts'
import React, { useEffect, useRef, useState } from 'react'
import { CompactTurnError, FailureCard } from './failure-card.tsx'
import { failureZh, failureEn, type FailureText } from './failure-data.ts'
import { routeTransition } from '../route-receipt.ts'
import { ModelBadge } from './model-badge.tsx'
import { clientStyles } from './styles.ts'
import { routeDefinition, RouteTimeline } from './route-visibility-timeline.tsx'

interface Rpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: any; error?: { message?: string } }> }
export function RouteVisibility({ rpc, sessionId, t, ui = defaultUiText }: { rpc: Rpc; sessionId: string; t?: FailureText; ui?: UiText }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [rows, setRows] = useState<any[]>([])
  const [error, setError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const loadRef = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    if (!open) return
    let active = true, pending = false
    const load = async () => {
      if (pending) return
      pending = true; setLoading(true)
      try {
        const reply = await rpc.call('/api', 'agentTeams.runtime.read', { sessionIds: [sessionId], limit: 1 })
        if (!reply.ok) throw new Error(reply.error?.message ?? ui('readFailed'))
        if (active) { setRows(reply.value?.sessions ?? []); setError('') }
      } catch (caught) { if (active) setError(String(caught)) }
      finally { pending = false; if (active) setLoading(false) }
    }
    setRows([]); setError(''); loadRef.current = load
    dialog.current?.showModal(); closeButton.current?.focus(); void load()
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void load() }, 3000)
    const visible = () => { if (document.visibilityState !== 'hidden') void load() }
    document.addEventListener('visibilitychange', visible)
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', visible); dialog.current?.close(); trigger.current?.focus() }
  }, [open, sessionId, rpc])
  const close = () => { setOpen(false); trigger.current?.focus() }
  const row = rows[0]
  return <div className="at-root"><button ref={trigger} type="button" className="at-runtime-trigger" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{ui('actualModel')}</button>{open && <dialog ref={dialog} className="at-runtime-dialog" aria-label={ui('records')} onCancel={event => { event.preventDefault(); close() }} onClose={close}><header className="at-runtime-head"><strong>{ui('routeRecords')}</strong><button ref={closeButton} className="at-action" type="button" onClick={close}>{ui('close')}</button></header><div className="at-runtime-list" aria-busy={loading}>{loading && <p role="status">{ui('readingRecords')}</p>}{error && <p className="at-alert" role="alert">{row && <strong>{ui('oldSnapshot')} · </strong>}{error} <button className="at-action" onClick={() => void loadRef.current()}>{ui('retry')}</button></p>}{row && <><div>{row.actual?.dispatch ? <ModelBadge ui={ui} actual={row.actual.dispatch} assigned={row.assigned ?? row.configured} /> : row.actualState === 'unavailable' ? ui('recordsUnavailable') : ui('noRequest')}</div>{row.history?.map((event: any, index: number) => <article className="at-runtime-row" key={`${event.at}-${index}`}><strong>{event.kind ?? event.reasonCode}</strong><p>{event.actual ? routeTransition(event) : ''}</p><p className="at-muted">{new Date(event.at).toLocaleString()}</p>{event.failure && <FailureCard failure={event.failure} t={t} />}</article>)}</>}{!loading && !error && !row && <p className="at-muted">{ui('noRecords')}</p>}</div><style>{clientStyles}</style></dialog>}<style>{clientStyles}</style></div>
}
export function installRouteVisibility(ctx: any) {
  const locale = ctx.get('locale')
  ctx.effect(() => locale.register('agent-teams.failure', { zh: failureZh, en: failureEn }), 'AgentTeams failure copy')
  const inject = () => ({ ui: locale.bind('agent-teams.ui') })
  ctx.inject(['slots', 'uiConversation', 'connection'], (scope: any) => {
    scope.effect(() => scope.uiConversation.events.register(routeDefinition), 'AgentTeams route timeline')
    scope.slots.inject('conversation.chat.node', function* () {
      yield scope.slots.register({ name: 'conversation.chat.node', key: 'agent-teams-model-route', priority: -20, locale: 'agent-teams.failure', inject }, RouteTimeline)
      yield scope.slots.register({ name: 'conversation.chat.node', key: 'turn-error', priority: -20, locale: 'agent-teams.failure', inject }, CompactTurnError)
    })
    scope.slots.inject('conversation.session.header.actions', () => scope.slots.register({ name: 'conversation.session.header.actions', id: 'agent-teams-runtime', order: 15, locale: 'agent-teams.failure', inject: (sessionId: string) => ({ rpc: scope.connection.rpc, sessionId, ...inject() }) }, RouteVisibility))
  })
}
export { routeDefinition, RouteTimeline } from './route-visibility-timeline.tsx'
