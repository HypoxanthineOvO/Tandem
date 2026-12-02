import { useState, type ReactNode } from 'react'
import { DisclosureRow, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentRuntime } from './agent-runtime.ts'
import { runtimeModel, runtimeProvider, runtimeSource } from './agent-runtime.ts'

/** The details' current-source line under the R5 display rules. */
function currentLine(runtime: AgentRuntime): string {
  const source = runtimeSource(runtime)
  if (source === undefined) return t('runtimeNoRequest')
  if (source.kind === 'waiting' || source.kind === 'preparing' || source.route === undefined) {
    return source.kind === 'preparing' && source.route ? t('collabModelPreparing', { model: runtimeModel(source.route) }) : t('collabModelWaiting')
  }
  const line = `${runtimeModel(source.route)} · ${runtimeProvider(source.route)}`
  return source.kind === 'last' ? `${t('collabModelLast')} · ${line}` : line
}
import { t, type CopyKey } from './locales.ts'
import css from './tasks-graph.module.css'

const reasonLabels: Record<string, CopyKey> = {
  QUOTA_EXHAUSTED: 'runtimeQuota', RATE_LIMIT: 'runtimeRateLimit', EMPTY_RESPONSE: 'runtimeEmpty',
  NETWORK_UNAVAILABLE: 'runtimeNetwork', AUTH_UNAVAILABLE: 'runtimeAuth', PROVIDER_FAILURE: 'runtimeFailure',
}

/** The original assignment stays distinct from the latest observed request. */
export function AgentModelLine({ runtime }: { runtime?: AgentRuntime }): ReactNode {
  const assigned = runtime?.assigned
  const source = runtimeSource(runtime)
  const route = source?.kind === 'current' ? source.route : undefined
  const assignment = assigned ? `${t('runtimeAssigned')} · ${runtimeModel(assigned)} · ${runtimeProvider(assigned)}` : t('runtimeAssignmentUnknown')
  const current = route ? `${t(runtime?.actual || runtime?.execution?.actual ? 'runtimeCurrent' : 'runtimeDispatched')} · ${runtimeModel(route)} · ${runtimeProvider(route)}` : undefined
  return <span className={css.agentModelLine}>
    <span className={css.agentAssignedLabel}>{t('runtimeAssigned')}</span><strong className={css.agentAssigned} data-assigned-model title={assignment} aria-label={assignment}>{assigned ? runtimeModel(assigned) : t('runtimeAssignmentUnknown')}</strong>
    {route && <span className={css.agentCurrent} data-current-model role="group" title={current} aria-label={current}>{runtimeModel(route)}</span>}
  </span>
}

/** Routing data is read only when the user opens the node's details. */
/** The routing history, folded by default (H-7 unified fold control). */
function HistoryDisclosure({ count, children }: { count: number; children: ReactNode }): ReactNode {
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<IconChevronDownOutlineRegular size={12} />} title={`${t('runtimeHistory')} · ${count}`}
    open={open} expandable onToggle={() => setOpen(value => !value)} className={css.runtimeHistory}>
    {children}
  </DisclosureRow>
}

export function AgentRuntimeDetails({ runtime }: { runtime?: AgentRuntime }): ReactNode {
  if (!runtime) return null
  if (runtime.unavailable) return <p className={css.runtimeDetailText}>{t('runtimeUnavailable')}</p>
  const source = runtimeSource(runtime)
  const history = runtime.history.filter(event => event.sessionId === runtime.sessionId && event.kind !== 'retry' && event.kind !== 'sticky' && event.reasonCode !== 'STICKY_FALLBACK')
  return <div className={css.runtimeDetails}>
    <dl>
      <div><dt>{t('runtimeAssigned')}</dt><dd>{runtime.assigned ? `${runtimeModel(runtime.assigned)} · ${runtimeProvider(runtime.assigned)}` : t('runtimeAssignmentUnknown')}</dd></div>
      {runtime.prepared && <div><dt>{t('runtimePrepared')}</dt><dd>{runtimeModel(runtime.prepared)} · {runtimeProvider(runtime.prepared)}</dd></div>}
      {runtime.dispatched && <div><dt>{t('runtimeSent')}</dt><dd>{runtimeModel(runtime.dispatched)} · {runtimeProvider(runtime.dispatched)}</dd></div>}
      {source?.kind === 'current' && <div><dt>{t(runtime.actual || runtime.execution?.actual ? 'runtimeCurrent' : 'runtimeDispatched')}</dt><dd>{currentLine(runtime)}</dd></div>}
      {source?.kind === 'last' && <div><dt>{t('collabModelLast')}</dt><dd>{runtimeModel(source.route)} · {runtimeProvider(source.route)}</dd></div>}
    </dl>
    {runtime.requestCount !== undefined && <span className={css.runtimeDetailText}>{t('runtimeRequests', { count: runtime.requestCount })}</span>}
    {history.length > 0 && <HistoryDisclosure count={history.length}>
      <ol>{history.map((event, index) => <li key={`${event.at}-${index}`}>
        <time>{new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {reasonLabels[event.reasonCode] ? t(reasonLabels[event.reasonCode]!) : event.reasonCode}</time>
        <span>{runtimeModel(event.previous)} · {runtimeProvider(event.previous)} → {runtimeModel(event.actual)} · {runtimeProvider(event.actual)}</span>
      </li>)}</ol>
    </HistoryDisclosure>}
  </div>
}
