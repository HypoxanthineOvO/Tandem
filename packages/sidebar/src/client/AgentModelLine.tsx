import type { ReactNode } from 'react'
import { IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentRuntime } from './agent-runtime.ts'
import { runtimeModel, runtimeProvider } from './agent-runtime.ts'
import { t, type CopyKey } from './locales.ts'
import css from './tasks-graph.module.css'

const reasonLabels: Record<string, CopyKey> = {
  QUOTA_EXHAUSTED: 'runtimeQuota', RATE_LIMIT: 'runtimeRateLimit', EMPTY_RESPONSE: 'runtimeEmpty',
  NETWORK_UNAVAILABLE: 'runtimeNetwork', AUTH_UNAVAILABLE: 'runtimeAuth', PROVIDER_FAILURE: 'runtimeFailure',
}

/** The original assignment stays distinct from the latest observed request. */
export function AgentModelLine({ runtime }: { runtime?: AgentRuntime }): ReactNode {
  const assigned = runtime?.assigned
  const actual = runtime?.unavailable ? undefined : runtime?.actual
  const assignment = assigned ? `${t('runtimeAssigned')} · ${runtimeModel(assigned)} · ${runtimeProvider(assigned)}` : t('runtimeAssignmentUnknown')
  const current = actual ? `${t('runtimeCurrent')} · ${runtimeModel(actual)} · ${runtimeProvider(actual)}` : undefined
  return <span className={css.agentModelLine}>
    <span className={css.agentAssignedLabel}>{t('runtimeAssigned')}</span><strong className={css.agentAssigned} data-assigned-model title={assignment} aria-label={assignment}>{assigned ? runtimeModel(assigned) : t('runtimeAssignmentUnknown')}</strong>
    {actual && <span className={css.agentCurrent} data-current-model role="group" title={current} aria-label={current}>{runtimeModel(actual)}</span>}
  </span>
}

/** Routing data is read only when the user opens the node's details. */
export function AgentRuntimeDetails({ runtime }: { runtime?: AgentRuntime }): ReactNode {
  if (!runtime) return null
  if (runtime.unavailable) return <p className={css.runtimeDetailText}>{t('runtimeUnavailable')}</p>
  const history = runtime.history.filter(event => event.sessionId === runtime.sessionId && event.kind !== 'retry' && event.kind !== 'sticky' && event.reasonCode !== 'STICKY_FALLBACK')
  return <div className={css.runtimeDetails}>
    <dl>
      <div><dt>{t('runtimeAssigned')}</dt><dd>{runtime.assigned ? `${runtimeModel(runtime.assigned)} · ${runtimeProvider(runtime.assigned)}` : t('runtimeAssignmentUnknown')}</dd></div>
      <div><dt>{t('runtimeCurrent')}</dt><dd>{runtime.actual ? `${runtimeModel(runtime.actual)} · ${runtimeProvider(runtime.actual)}` : t('runtimeNoRequest')}</dd></div>
    </dl>
    {runtime.requestCount !== undefined && <span className={css.runtimeDetailText}>{t('runtimeRequests', { count: runtime.requestCount })}</span>}
    {history.length > 0 && <details className={css.runtimeHistory}>
      <summary><IconChevronDownOutlineRegular size={12} />{t('runtimeHistory')} · {history.length}</summary>
      <ol>{history.map((event, index) => <li key={`${event.at}-${index}`}>
        <time>{new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {reasonLabels[event.reasonCode] ? t(reasonLabels[event.reasonCode]!) : event.reasonCode}</time>
        <span>{runtimeModel(event.previous)} · {runtimeProvider(event.previous)} → {runtimeModel(event.actual)} · {runtimeProvider(event.actual)}</span>
      </li>)}</ol>
    </details>}
  </div>
}
