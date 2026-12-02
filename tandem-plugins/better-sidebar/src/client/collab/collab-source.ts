/**
 * Data-source injection point. The Host plugin `dsh-hypo-collaboration`
 * publishes an optional client service `hypoCollaboration`
 * ({@link HypoCollaborationService}); Better Sidebar looks it up per context
 * the same way it reaches `uiWorkspace` / `sidebarRight` (`ctx.get`, no
 * module-level singleton). Absent → callers fall back to the native adapter.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '../../context-types.ts'
import type { CollabActions, CollabBadgeSource, CollabBadgeSnapshot, CollabDataSource, CollabSnapshot, HypoCollaborationService } from './collab-snapshot.ts'

/** The client service name the Host plugin provides. */
export const COLLAB_SERVICE = 'hypoCollaboration'

/** The Host service when it is loaded and well-formed. */
export function collabService(ctx: Context): HypoCollaborationService | undefined {
  let service: unknown
  try {
    service = (ctx.get as (name: string) => unknown)(COLLAB_SERVICE)
  } catch {
    return undefined
  }
  const face = service as Partial<HypoCollaborationService> | undefined
  return typeof face?.source === 'function' && typeof face.actions === 'function'
    ? face as HypoCollaborationService
    : undefined
}

/**
 * Bump on every (un)registration of the Host service, so a plugin that
 * loads after Better Sidebar — or is hot-reloaded / disabled — re-binds the
 * views. `ctx.get` itself is not reactive (cordis re-evaluates only declared
 * `inject` deps); cordis announces service changes as `internal/service`.
 */
export function useCollabServiceGeneration(ctx: Context): number {
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const on = (ctx as unknown as { on?: (event: string, listener: (name: string) => void) => (() => void) | undefined }).on
    if (typeof on !== 'function') return
    let dispose: (() => void) | undefined
    try {
      dispose = on.call(ctx, 'internal/service', (name: string) => {
        if (name === COLLAB_SERVICE) setGeneration(value => value + 1)
      }) ?? undefined
    } catch {
      return
    }
    return () => { dispose?.() }
  }, [ctx])
  return generation
}

/** The Host data source + actions for one session, or undefined. Re-binds on service changes. */
export function useHostCollab(ctx: Context, sessionId: string, store?: { actions: CollabActions | undefined }): { source?: CollabDataSource; actions: CollabActions | undefined; badge?: CollabBadgeSource } | undefined {
  const generation = useCollabServiceGeneration(ctx)
  return useMemo(() => {
    // TODO(backend-06 PERF-002): with the viewer's tree store bound (see
    // tree-read.ts `useTreeBinding`), the legacy poll source is never created —
    // old and new never mount together; writes go through `treeActions`.
    if (store !== undefined) return { actions: store.actions }
    const service = collabService(ctx)
    const source = service?.source(sessionId)
    if (service === undefined || source === undefined) return undefined
    return { source, actions: service.actions(sessionId), badge: service.badgeSource?.(sessionId) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, sessionId, generation, store])
}

/** Public business failure from the Host; unstructured transport failures have no public text. */
interface CollabReadError { code?: string; message?: string; retryable: boolean }

interface ReadState {
  status: 'loading' | 'ready' | 'partial' | 'stale' | 'error'
  snapshot?: CollabSnapshot
  lastSuccessAt?: number
  lastError?: CollabReadError
  retryable: boolean
  retrying?: boolean
  /** Verification of authorized cached rows; independent of transport errors. */
  refreshState?: 'refreshing' | 'failed'
  /** Base visible-poll interval in ms reported by the source. */
  pollMs?: number
}

/** The visible state and retry action of one viewer's snapshot read. */
export interface CollabRead extends ReadState { retry(): void }

function publicReadError(error: unknown): CollabReadError {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && 'retryable' in error && typeof error.retryable === 'boolean') {
    return { code: error.code, message: error.message, retryable: error.retryable }
  }
  return { retryable: true }
}

/** Read and follow the current viewer only. Retain the last accepted tree on read failure. */
export function useCollabSnapshot(source: CollabDataSource | undefined, sessionId: string, active: boolean): CollabRead | undefined {
  const visible = usePageVisible()
  const scope = useMemo(() => ({ source, sessionId }), [source, sessionId])
  const retryHandle = useRef<{ scope: typeof scope; start(): void }>(undefined)
  const [result, setResult] = useState<{ scope: typeof scope; generation?: number; state: ReadState }>()
  const retry = useCallback(() => {
    if (retryHandle.current?.scope === scope) retryHandle.current.start()
  }, [scope])
  useEffect(() => {
    if (source === undefined || !active || !visible) return
    let alive = true
    let pending = false
    const currentReader = () => alive && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    const accept = (next: CollabSnapshot): void => {
      if (!currentReader() || next.currentSessionId !== sessionId) return
      const freshness = source.freshness?.()
      const lastSuccessAt = freshness?.lastSuccessAt ?? Date.now()
      const generation = freshness?.generation
      const pollMs = freshness?.pollMs
      setResult(current => {
        if (!alive || current?.scope === scope && current.generation === generation && (current.state.snapshot?.revision ?? -1) > next.revision) return current
        return { scope, generation, state: { status: next.partial?.length ? 'partial' : 'ready', snapshot: next, lastSuccessAt, retryable: false, ...(pollMs === undefined ? {} : { pollMs }) } }
      })
    }
    const reject = (error: unknown): void => {
      if (!currentReader()) return
      const lastError = publicReadError(error)
      setResult(current => {
        if (!alive) return current
        const previous = current?.scope === scope ? current : undefined
        const snapshot = previous?.state.snapshot
        return { scope, generation: previous?.generation, state: { status: snapshot ? 'stale' : 'error', snapshot, lastSuccessAt: previous?.state.lastSuccessAt, lastError, retryable: lastError.retryable } }
      })
    }
    const start = (explicit: boolean): void => {
      if (pending || !currentReader()) return
      pending = true
      if (explicit) setResult(current => current?.scope === scope ? { ...current, state: { ...current.state, retrying: true } } : current)
      void source.getSnapshot().then(accept, reject).finally(() => { pending = false })
    }
    const unsubscribe = source.subscribe(accept, reject)
    retryHandle.current = { scope, start: () => start(true) }
    start(false)
    return () => { alive = false; retryHandle.current = undefined; unsubscribe() }
  }, [source, sessionId, scope, active, visible])
  if (source === undefined) return undefined
  const state = result?.scope === scope ? result.state : { status: 'loading' as const, retryable: false }
  return { ...state, retry }
}

/** Page visibility gates timers; returning to the page immediately refreshes consumers. */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
  useEffect(() => {
    const sync = (): void => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  return visible
}

/** Counts stay live independently of the tree and its drawer. */
export function useCollabBadge(source: CollabBadgeSource | undefined, active: boolean): CollabBadgeSnapshot | undefined {
  const [value, setValue] = useState<CollabBadgeSnapshot>()
  useEffect(() => {
    setValue(undefined)
    if (!source || !active) return
    let alive = true
    const accept = (next: CollabBadgeSnapshot) => { if (alive) setValue(current => current && current.revision > next.revision ? current : next) }
    const unsubscribe = source.subscribe(accept)
    void source.getSnapshot().then(accept, () => { /* Native counts remain visible until Host counts arrive. */ })
    return () => { alive = false; unsubscribe() }
  }, [source, active])
  return value
}
