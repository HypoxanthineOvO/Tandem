/**
 * The live-preview route of the Subagent page ('subagents.live'): one
 * request per refresh instead of N per-child `subagents.history` calls.
 *
 * The route takes the already-resolved topology root (`rootSessionId`),
 * enumerates the whole descendant tree ONCE through the host subagent
 * runtime (`ctx.get('subagents')` / `listDescendants`), and folds EVERY child
 * session's newest process range with {@link foldProcess} — the plugin's port
 * of the main agent's merged process summary (category counts + the one
 * running call + its detail). It never touches DSH source and never reads the
 * model's `job_output` cursor.
 *
 * Folding a settled child is cheap by construction: the default fold stops at
 * the first range boundary it can report, so a child that is idle between
 * turns costs a handful of event reads (`snapshotEvents()` itself returns the
 * session's cached frozen snapshot, not a per-call copy).
 *
 * Degradation contract:
 * - `ctx.get('subagents')` missing or `listDescendants` failure → 503 (the
 *   Subagent page has no topology to show in such deployments anyway).
 * - A missing or corrupt receipt leaves that child's execution unknown and
 *   does not affect the rest of the batch.
 */
import type {
  Context,
  SidebarChildLiveView,
  SidebarChildLifecycle,
  SidebarAgentsService,
  SidebarSubagentsService,
} from './context-types.ts'
import { externalLifecycle, nativeLifecycle } from './subagent-lifecycle.ts'
import { SIDE_LABEL_PREFIX } from './sidechat-core.ts'
import { foldProcess } from './process-activity.ts'
import { requireString, SidebarError } from './wire.ts'
import { createTreeCatalogCache, type TreeCatalogCache, type TreeCatalogStatus } from './tree-catalog-cache.ts'

/** The live-preview routes of the /sidebar JSON API. */
export interface SidebarSubagentLiveRoutes {
  /**
   * Fold one tree's subagent activity into a compact live map.
   * @param payload - `{ rootSessionId }`.
   * @returns `{ live: Record<sessionId, SidebarChildLiveView> }` over the
   *   whole descendant catalog plus the topology root.
   */
  live(payload: unknown): Promise<{ live: Record<string, SidebarChildLiveView>; catalog: TreeCatalogStatus }>
}

/**
 * Build the live-preview routes bound to the plugin context.
 * @param ctx - host plugin context.
 */
export function buildSubagentLiveApi(ctx: Context, catalog: TreeCatalogCache = createTreeCatalogCache(ctx)): SidebarSubagentLiveRoutes {
  const processStartedAt = Date.now() - process.uptime() * 1000
  return {
    async live(payload) {
      const rootSessionId = requireString(payload, 'rootSessionId')
      const subagents = ctx.get('subagents') as SidebarSubagentsService | undefined
      if (subagents === undefined || typeof subagents.listDescendants !== 'function') {
        throw new SidebarError(
          'subagents-unavailable',
          'the subagent service is not mounted in this deployment',
          503,
        )
      }
      let topology
      try {
        topology = await catalog.inspect(rootSessionId, subagents)
      } catch (error) {
        throw new SidebarError(
          'subagents-unavailable',
          `subagent catalog read failed`,
          503,
        )
      }

      const live: Record<string, SidebarChildLiveView> = {}
      const agents = ctx.get('agents') as SidebarAgentsService | undefined
      const observed = new Map<string, { events: readonly import('./context-types.ts').SidebarSessionEvent[]; own: number }>()
      const observe = (id: string) => {
        const saved = observed.get(id)
        if (saved) return saved
        const session = ctx.sessions.get(id)
        const value = { events: session?.snapshotEvents() ?? [], own: session?.inheritedEventCount ?? 0 }
        observed.set(id, value); return value
      }
      const viewOf = (lifecycle: SidebarChildLifecycle): SidebarChildLiveView => ({ lifecycle,
        ...(lifecycle.status === 'unknown' ? {} : { running: lifecycle.status === 'running' }) })
      const foldInto = (id: string, mode?: 'one-shot' | 'continuable'): void => {
        const status = agents?.get(id)?.status
        let view = viewOf(nativeLifecycle(status, mode, [], 0))
        try {
          const { events, own } = observe(id)
          view = viewOf(nativeLifecycle(status, mode, events, own))
          const fold = foldProcess(events, { live: view.running === true })
          if (fold.current.counts.length > 0 || fold.current.running !== undefined) view.summary = fold.current
          if (fold.text !== undefined) view.text = fold.text
          if (fold.lastEventTime !== undefined) view.lastEventTime = fold.lastEventTime
        } catch (_error) { /* A missing log does not erase a verified live Agent state. */ }
        live[id] = view
      }

      foldInto(rootSessionId)
      for (const entry of topology.rows) {
        if (entry.kind !== 'child' || entry.label?.startsWith(SIDE_LABEL_PREFIX)) continue
        if (entry.mode === 'external') {
          try {
            const { events, own } = observe(entry.parentId)
            live[entry.id] = viewOf(externalLifecycle(entry.id, events, own, processStartedAt))
          } catch (_error) { live[entry.id] = viewOf({ status: 'unknown', source: 'unverified' }) }
        } else foldInto(entry.id, entry.mode)
      }
      return { live, catalog: topology.catalog }
    },
  }
}
