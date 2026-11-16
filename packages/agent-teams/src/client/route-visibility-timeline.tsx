import { defaultUiText, type UiText } from './copy.ts'
import React from 'react'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { parseRouteReceipt as parse, routeTransition, type RouteReceipt } from '../route-receipt.ts'
import { FailureCard } from './failure-card.tsx'
import type { FailureText } from './failure-data.ts'

type RouteTimelineState = RouteReceipt & { transitions: readonly RouteReceipt[]; terminalError?: boolean }
const REASONS: Record<string, import('./copy.ts').UiKey> = { POLICY_PRIMARY: 'policyPrimary', POLICY_REDIRECT: 'policyRedirect', MODEL_UNAVAILABLE: 'modelUnavailable', PROVIDER_FAILURE: 'providerFailure', EMPTY_RESPONSE: 'emptyResponse', RATE_LIMIT: 'rateLimit', QUOTA_EXHAUSTED: 'quotaExhausted', AUTH_UNAVAILABLE: 'authUnavailable', NETWORK_UNAVAILABLE: 'networkUnavailable', STICKY_FALLBACK: 'sticky' }
function noteworthy(event: RouteReceipt) {
  return event.kind === 'stop' || event.kind === 'model-fallback' || event.kind === 'sticky' || event.reasonCode === 'POLICY_REDIRECT' || !!event.previous && (event.previous.provider !== event.actual.provider || event.previous.model !== event.actual.model || event.previous.effort !== event.actual.effort)
}
/** One turn owns its terminal status, so the native turn-error replaces a stop card. */
export const routeDefinition: ConversationNodeDefinition<RouteTimelineState> = {
  kind: 'agent-teams-model-route', target: 'chat',
  match(event) {
    if (event.type === 'turn/end') return { id: String(event.data.turn), role: 'update' }
    const route = String(event.type) === 'plugin:agent-teams/model-route' ? parse(event.data) : undefined
    return route && noteworthy(route) ? { id: String(route.turn), role: 'start' } : null
  },
  start(_context, match) { const route = parse(match.event.data); if (!route) throw new Error('Invalid AgentTeams route receipt'); return { ...route, transitions: [route] } },
  update(context, match) {
    if (match.event.type === 'turn/end') {
      const reason = match.event.data.reason
      const terminalError = reason.kind === 'error' || reason.kind === 'interrupted' || reason.kind === 'aborted' && reason.reason.kind === 'hook' && reason.reason.reason === 'deepseek-account/signed-out'
      return { ...context.state, terminalError }
    }
    const route = parse(match.event.data)
    if (!route) return context.state
    return { ...route, requested: context.state.requested, transitions: [...context.state.transitions, route] }
  },
  buildLocationData(context, scope, previous) {
    const state = context.state
    if (scope !== 'turn' || !state?.terminalError || state.kind !== 'stop' || !state.failure) return null
    if (previous?.kind === 'turn' && previous.key === 'agent-teams-terminal-failure' && previous.value.failure === state.failure && previous.value.step === state.step) return previous
    return { kind: 'turn', turn: state.turn, key: 'agent-teams-terminal-failure', value: { step: state.step, failure: state.failure } }
  },
  buildViewNode(context) {
    const start = context.start ?? context.matches[0]
    if (!context.state || !start) return null
    return { key: context.key, kind: 'agent-teams-model-route', id: context.id, target: 'chat', anchorSeq: start.event.seq, location: start.location, visibility: 'visible', groupTree: 'turn', data: context.state }
  },
}
export function RouteTimeline({ node, t, ui = defaultUiText }: { node: { data: RouteTimelineState }; t?: FailureText; ui?: UiText }) {
  const event = node.data
  const transitions = (event.transitions ?? [event]).filter(item => !event.terminalError || item.kind !== 'stop')
  if (!transitions.length) return null
  if (event.kind === 'stop' && !event.terminalError) return <FailureCard title={ui('callStopped')} failure={event.failure ?? { code: event.reasonCode }} t={t} />
  return <details className="at-timeline" role="note"><summary><strong>{event.kind === 'sticky' ? ui('sticky') : ui('routeAdjusted')}</strong><span>{event.actual.provider} / {event.actual.model}</span></summary><div className="at-timeline-detail">{transitions.map((transition, index) => <div className="at-route-transition" key={`${transition.at}-${index}`}><div>{routeTransition(transition)}</div><div>{REASONS[transition.reasonCode] ? ui(REASONS[transition.reasonCode]!) : transition.reasonCode} · {new Date(transition.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · step {transition.step}</div>{transition.failure && <FailureCard title={ui('routeFailure')} failure={transition.failure} t={t} />}</div>)}</div></details>
}
