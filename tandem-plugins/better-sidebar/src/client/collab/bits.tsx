/** Small pieces shared by the tree and the detail: state glyph, model tag, context meter. */
import { useSyncExternalStore, type ReactNode } from 'react'
import clsx from 'clsx'
import { usePendingNextRoute, type NodeRouteAccess } from './node-route.ts'
import { fallbackTookOver, observedModel, routeLabel, routeNames, routeParts, runtimeSource, sameRuntimeRoute, type AgentRoute } from '../agent-runtime.ts'
import { t } from '../locales.ts'
import type { CollabNode, CollabNodeState } from './collab-snapshot.ts'
import css from './collab.module.css'

/**
 * Shape + color double coding: running = filled dot (breathing), waiting
 * children = half disc, waiting user = filled dot with ring, asking parent
 * = ring with up arrow, queued = dashed ring, idle = ring, done = check,
 * error = cross, cancelled = slashed ring.
 */
export function StateGlyph({ state, size = 14 }: { state: CollabNodeState; size?: number }): ReactNode {
  const common = { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true as const, className: clsx(css.glyph, css[`glyph-${state}`]) }
  switch (state) {
    case 'running':
      return <svg {...common}><circle cx="8" cy="8" r="6" className={css.glyphHalo} /><circle cx="8" cy="8" r="3.5" fill="currentColor" /></svg>
    case 'waiting-children':
      return <svg {...common}><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 3a5 5 0 0 1 0 10z" fill="currentColor" /></svg>
    case 'waiting-user':
      return <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.45" /><circle cx="8" cy="8" r="3.5" fill="currentColor" /></svg>
    case 'asking-parent':
      return <svg {...common}><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M8 10.6V5.6M5.9 7.6L8 5.5l2.1 2.1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
    case 'queued':
      return <svg {...common}><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.2 2.2" /></svg>
    case 'unknown':
      return <svg {...common}><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeDasharray="1.5 1.5" /><text x="8" y="11" textAnchor="middle" fontSize="9" fill="currentColor">?</text></svg>
    case 'idle':
      return <svg {...common}><circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
    case 'done':
      return <svg {...common}><path d="M3.5 8.4l2.9 2.9 6-6.3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
    case 'error':
      return <svg {...common}><path d="M4.5 4.5l7 7m0-7l-7 7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
    case 'cancelled':
      return <svg {...common}><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M4.6 11.4l6.8-6.8" stroke="currentColor" strokeWidth="1.3" /></svg>
  }
}

export function sameRoute(a: AgentRoute | undefined, b: AgentRoute | undefined): boolean {
  return a !== undefined && b !== undefined && sameRuntimeRoute(a, b)
}

/** @param route - the route to show. @returns "Provider · Model · Effort" with configured display names. */
export function routeLong(route: AgentRoute): string {
  return routeLabel(route)
}

/** Re-render when the catalog display names are reloaded. */
export function useRouteNames(): number {
  return useSyncExternalStore(routeNames.subscribe, routeNames.getVersion, routeNames.getVersion)
}

/** The live dispatched route (R5 rule 1), or undefined (never configured/assigned). */
export function actualRoute(node: CollabNode): AgentRoute | undefined {
  const source = runtimeSource(node.runtime)
  return source?.kind === 'current' ? source.route : undefined
}

/**
 * The route a node row names: the latest attempt that left the Host, an external node's requested
 * model, or the original assignment; `pending` when a request is being prepared or queued.
 * @param node - the task node.
 */
export function nodeRoute(node: CollabNode): { route?: AgentRoute; pending?: 'preparing' | 'waiting' } {
  const runtime = node.runtime
  const observed = node.backend.kind === 'external' && runtime?.actual ? runtime.actual : observedModel(runtime)?.route
  if (observed) return { route: observed }
  const source = runtimeSource(runtime)
  if (source?.kind === 'preparing' || source?.kind === 'waiting') return { route: source.route, pending: source.kind }
  const fallback = (node.backend.kind === 'external' ? runtime?.configured : undefined) ?? runtime?.assigned ?? runtime?.prepared ?? runtime?.execution?.route
  return fallback ? { route: fallback } : {}
}

/**
 * The node's model line: "Provider · Model · Effort" from configured names. A pending request
 * reads "preparing", a pending model change adds "→ next"; nothing is shown when no route was recorded.
 */
export function ModelTag({ node, routes }: { node: CollabNode; routes?: NodeRouteAccess }): ReactNode {
  useRouteNames()
  const scoped = node.detailLevel === 'summary' || node.detailLevel === 'full'
  const localNext = usePendingNextRoute(scoped ? undefined : routes, node)
  const nextRoute = scoped ? node.runtime?.nextModel : localNext
  const fellBack = fallbackTookOver(node.runtime)
  const { route, pending } = nodeRoute(node)
  if (!route && !pending) return null
  const label = route ? routeLabel(route) : ''
  // An account alias of the same model is not a different next model.
  const pendingNext = nextRoute && routeLabel(nextRoute) !== label ? nextRoute : undefined
  const account = route ? routeParts(route).account : undefined
  const content = pending
    ? <span className={css.modelPending}>{pending === 'waiting' ? t('collabModelWaiting') : route ? t('collabModelPreparing', { model: label }) : t('collabModelWaiting')}</span>
    : <span className={css.modelName}>{label}</span>
  return (
    <span className={css.modelTag} title={account ? `${label} · ${account}` : label} data-collab-model={pending ?? 'route'}>
      {content}
      {fellBack && <span className={css.chipWarn}>{t('collabFallbackChip')}</span>}
      {pendingNext !== undefined && (
        <span className={css.modelNext} data-collab-model-next>{t('collabModelNext', { model: routeLabel(pendingNext) })}</span>
      )}
      {node.backend.kind === 'external' && (
        <span className={css.chipExternal} title={t('collabExternal', { agent: node.backend.agent })} data-collab-external>
          <svg width="9" height="9" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3h7v7M13 3L4 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          {t('collabExternalChip')}
        </span>
      )}
    </span>
  )
}

export function ContextMeter({ percent }: { percent: number }): ReactNode {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  const level = clamped >= 80 ? 'high' : clamped >= 60 ? 'mid' : 'low'
  return (
    <span className={css.ctx} title={t('collabContextShort', { percent: clamped })} data-context-meter>
      <span className={css.ctxTrack}><span className={clsx(css.ctxFill, css[`ctx-${level}`])} style={{ width: `${clamped}%` }} /></span>
      <span>{clamped}%</span>
    </span>
  )
}
