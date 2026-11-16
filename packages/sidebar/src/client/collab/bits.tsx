/** Small pieces shared by the tree and the detail: state glyph, model tag, context meter. */
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { runtimeModel, runtimeProvider, sameRuntimeRoute, type AgentRoute } from '../agent-runtime.ts'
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

export function routeLong(route: AgentRoute): string {
  return `${runtimeModel(route)} · ${runtimeProvider(route)}`
}

/** The VERIFIED actual route, or undefined (never configured/assigned). */
export function actualRoute(node: CollabNode): AgentRoute | undefined {
  return node.runtime?.unavailable === true ? undefined : node.runtime?.actual
}

/** Actual model; "模型未知" when not verified; "备用" when it differs from the assignment. */
export function ModelTag({ node }: { node: CollabNode }): ReactNode {
  const runtime = node.runtime
  const actual = actualRoute(node)
  const fellBack = actual !== undefined && runtime?.assigned !== undefined && !sameRoute(actual, runtime.assigned)
  const title = actual
    ? `${t('collabDetailActual')}: ${routeLong(actual)}${runtime?.assigned ? `\n${t('collabDetailAssigned')}: ${routeLong(runtime.assigned)}` : ''}`
    : t('collabModelUnknownHint')
  return (
    <span className={css.modelTag} title={title} data-collab-model={actual ? 'actual' : 'unknown'}>
      {actual
        ? <span className={css.modelName}>{runtimeModel(actual)}</span>
        : <span className={css.modelUnknown}>{t('collabModelUnknown')}</span>}
      {fellBack && <span className={css.chipWarn}>{t('collabFallbackChip')}</span>}
      {node.backend.kind === 'external' && (
        <span className={css.chipExternal} title={t('collabExternal', { agent: node.backend.agent })}>
          <svg width="9" height="9" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3h7v7M13 3L4 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          {node.backend.agent}
        </span>
      )}
    </span>
  )
}

export function ContextMeter({ percent }: { percent: number }): ReactNode {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  const level = clamped >= 80 ? 'high' : clamped >= 60 ? 'mid' : 'low'
  return (
    <span className={css.ctx} title={t('collabContextShort', { percent: clamped })}>
      <span className={css.ctxTrack}><span className={clsx(css.ctxFill, css[`ctx-${level}`])} style={{ width: `${clamped}%` }} /></span>
      <span>{clamped}%</span>
    </span>
  )
}
