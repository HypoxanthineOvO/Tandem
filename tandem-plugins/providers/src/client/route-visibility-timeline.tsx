import React, { useState } from 'react';
import { Disclosure } from '@deepseek-ai/dsh-client-ui-primitives';
import { FailureBlock, FailureCard, failureReason, fill, useFailureDetail, type FailureDetailLoader } from './failure-card.js';
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { ROUTE_EVENT_TYPE, parseRouteEvent, type PolicyRouteEvent } from '../route-events-contract.js';
import { timelineRoute, routeLabel, routeStatusKey } from './route-visibility-data.js';
interface RouteTimelineState extends PolicyRouteEvent {
  readonly transitions?: readonly PolicyRouteEvent[];
}
/** One originating model request owns every hop in its recovery chain. */
export const routeDefinition: ConversationNodeDefinition<RouteTimelineState> = {
  kind: 'vsp-model-route', target: 'chat',
  match(event) { const route = String(event.type) === ROUTE_EVENT_TYPE ? parseRouteEvent(event.data) : undefined; return route && timelineRoute(route) ? { id: JSON.stringify([route.sessionId, route.turn, route.step]), role: 'start' } : null; },
  start(_context, match) { const route = parseRouteEvent(match.event.data); if (!route) throw new Error('Invalid route record'); return { ...route, transitions: [route] }; },
  update(context, match) {
    const route = parseRouteEvent(match.event.data);
    if (!route) return context.state;
    const transitions = [...(context.state.transitions ?? [context.state]), route];
    const first = transitions[0]!;
    const kind = route.kind === 'stop' ? 'stop' : transitions.some(item => item.kind === 'model-fallback') ? 'model-fallback' : route.kind;
    return { ...route, requested: first.requested, previous: first.previous, ...(kind ? { kind } : {}), transitions };
  },
  buildViewNode(context) {
    const start = context.start ?? context.matches[0];
    if (!context.state || !start) return null;
    return { key: context.key, kind: 'vsp-model-route', id: context.id, target: 'chat', anchorSeq: start.event.seq, location: start.location, visibility: 'visible', groupTree: 'turn', data: context.state };
  },
};
interface TimelineProjectionValues {
  subagentCatalog?: { id: string; label?: string }[];
  subagentTiming?: { settledMs?: number; lastTurnCompleted?: boolean };
}
interface TimelineSessionSummary {
  title?: string;
  displayTitle?: string;
  running?: boolean;
  updatedAt?: number;
  lastSeq?: number;
  projectionValues?: TimelineProjectionValues;
}
export function RouteTimeline({ sessionId, node, t, useSessions, loadFailure, providerName }: { sessionId: string; node: { data: RouteTimelineState }; t(key: string): string; loadFailure?: FailureDetailLoader; providerName?(id: string): string; useSessions: <T>(selector: (state: { byId: Record<string, TimelineSessionSummary | undefined>; projectionsBySession?: Record<string, { values?: TimelineProjectionValues }> }) => T) => T }) {
  const event = node.data;
  const [open, setOpen] = useState(false);
  const childTitle = useSessions(state => state.byId[event.sessionId]?.title
    ?? (state.projectionsBySession?.[sessionId]?.values?.subagentCatalog ?? state.byId[sessionId]?.projectionValues?.subagentCatalog)?.find(child => child.id === event.sessionId)?.label
    ?? state.byId[event.sessionId]?.displayTitle);
  const isChild = event.sessionId !== sessionId;
  const stoppedChild = event.kind === 'stop' && isChild;
  const childRefreshKey = useSessions(state => {
    if (!stoppedChild) return '';
    const child = state.byId[event.sessionId];
    const timing = state.projectionsBySession?.[event.sessionId]?.values?.subagentTiming ?? child?.projectionValues?.subagentTiming;
    return `${child?.running === true ? 1 : 0}:${child?.updatedAt ?? 0}:${child?.lastSeq ?? 0}:${timing?.settledMs ?? 0}:${timing?.lastTurnCompleted === true ? 1 : 0}`;
  });
  const detail = useFailureDetail(stoppedChild ? loadFailure : undefined, { sessionId: event.sessionId, turn: event.turn, step: event.step }, childRefreshKey);
  if (event.kind === 'retry' || event.kind === 'sticky') return null;
  if (event.kind === 'stop' && !isChild) return null;
  const title = `${t(routeStatusKey(event))}${isChild ? ` · ${t('agents')} · ${childTitle ?? event.sessionId}` : ''}`;
  if (event.kind === 'stop') {
    const name = childTitle ?? event.sessionId;
    const route = providerName?.(event.actual.provider) ?? event.actual.provider;
    const time = new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return <FailureBlock headline={fill(t('failureHeadlineChild'), { name, route })} code={event.failure?.code}
      when={`${fill(t('failureStep'), { step: event.step })} · ${time}`}
      reason={failureReason({ status: detail?.status ?? event.failure?.status, cause: detail?.cause ?? event.failure?.cause }, t)}
      raw={detail?.message} recovered={detail?.recovered ? fill(t('failureRecoveredChild'), { name, step: event.step }) : undefined} t={t} />;
  }
  return <div className="vsp-route-timeline" role="note"><Disclosure open={open} onOpenChange={setOpen} rowClassName="vsp-disclosure-row" icon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4"/></svg>} label={<strong>{title}</strong>} meta={<span>{routeLabel(event.actual)}</span>}><div className="vsp-route-timeline-detail">{(event.transitions ?? [event]).map((transition, index) => <div className="vsp-route-transition" key={index}><div>{routeLabel(transition.previous)} → {routeLabel(transition.actual)}</div><div>{t(transition.reasonCode)} · {new Date(transition.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {t('step')} {transition.step}</div>{transition.failure && <FailureCard message={transition.failure.message ?? ''} code={transition.failure.code} title={t('routeDetails')} t={t} />}</div>)}</div></Disclosure></div>;
}
