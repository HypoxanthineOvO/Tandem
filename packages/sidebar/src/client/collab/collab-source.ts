/**
 * Data-source injection point. The Host plugin `dsh-hypo-collaboration`
 * publishes an optional client service `hypoCollaboration`
 * ({@link HypoCollaborationService}); Better Sidebar looks it up per context
 * the same way it reaches `uiWorkspace` / `sidebarRight` (`ctx.get`, no
 * module-level singleton). Absent → callers fall back to the native adapter.
 */
import { useEffect, useMemo, useState } from 'react'
import type { Context } from '../../context-types.ts'
import { normalizeRuntime } from '../agent-runtime.ts'
import type { CollabActions, CollabDataSource, CollabSnapshot, HypoCollaborationService } from './collab-snapshot.ts'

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
export function useHostCollab(ctx: Context, sessionId: string): { source: CollabDataSource; actions: CollabActions | undefined } | undefined {
  const generation = useCollabServiceGeneration(ctx)
  return useMemo(() => {
    const service = collabService(ctx)
    const source = service?.source(sessionId)
    if (service === undefined || source === undefined) return undefined
    return { source, actions: service.actions(sessionId) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, sessionId, generation])
}

/**
 * Read once, then follow the subscription. A lower revision never replaces
 * a higher one. Inactive (hidden) → no subscription (steady-state rule).
 */
export function useCollabSnapshot(source: CollabDataSource | undefined, active: boolean): CollabSnapshot | undefined {
  const [snapshot, setSnapshot] = useState<CollabSnapshot>()
  useEffect(() => {
    setSnapshot(undefined)
  }, [source])
  useEffect(() => {
    if (source === undefined || !active) return
    let alive = true
    const accept = (next: CollabSnapshot): void => {
      if (!alive) return
      const normalized: CollabSnapshot = { ...next, nodes: Object.fromEntries(Object.entries(next.nodes).map(([id, node]) => [id, {
        ...node,
        ...(node.runtime === undefined ? {} : { runtime: normalizeRuntime(node.runtime) ?? { sessionId: id, history: [], unavailable: true as const } }),
      }])) }
      setSnapshot(current => (current && current.revision > normalized.revision ? current : normalized))
    }
    const unsubscribe = source.subscribe(accept)
    source.getSnapshot().then(accept, () => { /* keep the last snapshot */ })
    return () => { alive = false; unsubscribe() }
  }, [source, active])
  return snapshot
}
