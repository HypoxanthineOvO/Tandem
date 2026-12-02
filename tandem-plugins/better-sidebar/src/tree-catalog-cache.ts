import { symbols } from '@deepseek-ai/cordis'
import type { Context, SidebarSessionEvent, SidebarSubagentDescendantEntry, SidebarSubagentsService } from './context-types.ts'

/** Compatibility catalog freshness. Partial branches are not verified leaves. */
export interface TreeCatalogStatus {
  status: 'ready' | 'partial' | 'stale' | 'error'
  partial: string[]
  lastSuccessAt?: number
  lastError?: 'catalog-unavailable'
  retryAt?: number
}

function serviceOwner(service: SidebarSubagentsService): object {
  return (service as SidebarSubagentsService & { [key: symbol]: object | undefined })[symbols.original] ?? service
}

/** Share durable topology between route consumers; live activity remains uncached. */
export function createTreeCatalogCache(ctx: Context) {
  type Entry = {
    owner: object
    rows?: SidebarSubagentDescendantEntry[]
    lastSuccessAt?: number
    dirty: boolean
    version: number
    retryAt?: number
    pending?: Promise<SidebarSubagentDescendantEntry[]>
  }
  const entries = new Map<string, Entry>()
  const maxRoots = 64, revalidateMs = 300_000
  let disposed = false
  const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const onEvent = (session: unknown, event: SidebarSessionEvent) => {
    if (event.type !== 'subagent/catalog') return
    const parent = record(session).id, data = record(event.data)
    if (typeof parent !== 'string') return
    for (const [root, entry] of entries) {
      const index = entry.rows?.findIndex(row => row.id === parent) ?? -1
      if (root !== parent && index < 0 && !entry.pending) continue
      entry.version++
      if (!entry.rows || entry.pending) { entry.dirty = true; continue }
      const id = data.childId, mode = data.mode
      if (typeof id !== 'string' || !['one-shot', 'continuable'].includes(String(mode)) || entry.rows.some(row => row.id === id) || id === root) { entry.dirty = true; continue }
      const parentRow = index < 0 ? undefined : entry.rows[index]
      if (parentRow?.kind === 'diagnostic') { entry.dirty = true; continue }
      const depth = parentRow ? parentRow.depth + 1 : 1
      let insert = index + 1
      while (insert < entry.rows.length && entry.rows[insert]!.depth >= depth) insert++
      const row: SidebarSubagentDescendantEntry = { kind: 'child', id, parentId: parent, depth, mode: mode as 'one-shot' | 'continuable', activity: 'inactive', hasChildren: false, ...(typeof data.label === 'string' ? { label: data.label } : {}) }
      const rows = [...entry.rows]; rows.splice(insert, 0, row)
      if (parentRow?.kind === 'child') rows[index] = { ...parentRow, hasChildren: true }
      entry.rows = rows
    }
  }
  if (typeof ctx.on === 'function' && typeof ctx.effect === 'function') {
    const dispose = ctx.on('session/event', (session, event) => onEvent(session, event as unknown as SidebarSessionEvent), { global: true })
    ctx.effect(() => () => { disposed = true; dispose() }, 'dsh-better-sidebar: descendant catalog cache')
  }
  // Cold reads run with bounded FIFO concurrency (up to 8 in flight) with no
  // artificial sleep floor, so a large cold tree finishes promptly while
  // interleaving fairly across roots.
  const maxColdConcurrency = 8
  let activeCold = 0
  const coldWaiters: Array<() => void> = []
  function acquireColdSlot(): Promise<void> {
    if (activeCold < maxColdConcurrency) {
      activeCold++
      return Promise.resolve()
    }
    return new Promise<void>(resolve => { coldWaiters.push(resolve) })
  }
  function releaseColdSlot(): void {
    const next = coldWaiters.shift()
    if (next) next()
    else activeCold--
  }
  function runColdSlot<T>(task: () => Promise<T>): Promise<T> {
    return acquireColdSlot().then(async () => {
      try {
        if (disposed) throw new Error('descendant catalog disposed')
        return await task()
      } finally {
        releaseColdSlot()
      }
    })
  }
  const coldReads = new WeakMap<object, Map<string, Promise<Array<{ id: string; mode: string; label?: string }>>>>()
  const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  function coldChildren(id: string, subagents: SidebarSubagentsService): Promise<Array<{ id: string; mode: string; label?: string }>> {
    const owner = serviceOwner(subagents)
    let reads = coldReads.get(owner)
    if (!reads) { reads = new Map(); coldReads.set(owner, reads) }
    const existing = reads.get(id); if (existing) return existing
    const pending = runColdSlot(() => subagents.listChildren!(id))
      .finally(() => { if (reads!.get(id) === pending) reads!.delete(id) })
    reads.set(id, pending)
    return pending
  }
  async function walk(root: string, subagents: SidebarSubagentsService): Promise<SidebarSubagentDescendantEntry[]> {
    if (!subagents.listChildren) {
      return runColdSlot(() => subagents.listDescendants(root))
    }
    type Outcome = { ok: true; value: Array<{ id: string; mode: string; label?: string }> } | { ok: false; error: unknown }
    type Position = { id: string; parentId: string; depth: number; mode: string; label?: string; prefetched?: Promise<Outcome> }
    const children = async (id: string) => {
      const live = ctx.sessions.get(id)
      const projections = ctx.get('sessionProjections') as unknown as { snapshot(session: unknown, keys: string[]): { values?: { subagentCatalog?: Array<{ id: string; mode: string; label?: string }> } } } | undefined
      let cached: Array<{ id: string; mode: string; label?: string }> | undefined
      try { cached = live ? projections?.snapshot(live, ['subagentCatalog']).values?.subagentCatalog : undefined } catch { /* Fall back to the authoritative reader. */ }
      return cached ?? await coldChildren(id, subagents)
    }
    const roots = await children(root), stack: Position[] = roots.map(item => ({ ...item, parentId: root, depth: 1 })).reverse()
    const visited = new Set([root]), rows: SidebarSubagentDescendantEntry[] = []
    const prefetchAhead = () => {
      let count = 0
      for (let i = stack.length - 1; i >= 0 && count < maxColdConcurrency; i--) {
        const candidate = stack[i]!
        if (visited.has(candidate.id) || candidate.mode === 'external') continue
        candidate.prefetched ??= children(candidate.id).then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        )
        count++
      }
    }
    let visitedCount = 0
    while (stack.length) {
      if (disposed) throw new Error('descendant catalog disposed')
      if (++visitedCount % 64 === 0) await pause(0)
      prefetchAhead()
      const node = stack.pop()!; if (visited.has(node.id)) continue; visited.add(node.id)
      let nested: Array<{ id: string; mode: string; label?: string }> = []
      try {
        if (node.mode !== 'external') {
          if (node.prefetched) {
            const outcome = await node.prefetched
            if (!outcome.ok) throw outcome.error
            nested = outcome.value
          } else {
            nested = await children(node.id)
          }
        }
      }
      catch (error) {
        const code = record(error).code
        if (error instanceof Error && error.name === 'SubagentError' || typeof code === 'string' && code.startsWith('SUBAGENT_CONTROL_')) throw error
        rows.push({ kind: 'diagnostic', id: node.id, parentId: node.parentId, depth: node.depth, reason: code === 'SESSION_QUERY_CORRUPT_SESSION' || code === 'SESSION_QUERY_SOURCE_CONFLICT' ? 'corrupt' : 'unavailable' }); continue
      }
      if (node.mode === 'unknown') rows.push({ kind: 'diagnostic', id: node.id, parentId: node.parentId, depth: node.depth, reason: 'unsupported' })
      else rows.push({ kind: 'child', id: node.id, parentId: node.parentId, depth: node.depth, mode: node.mode as 'one-shot' | 'continuable' | 'external', activity: 'inactive', hasChildren: nested.length > 0, ...(node.label ? { label: node.label } : {}) })
      for (const child of [...nested].reverse()) stack.push({ ...child, parentId: node.id, depth: node.depth + 1 })
    }
    return rows
  }
  function start(root: string, entry: Entry, subagents: SidebarSubagentsService): Promise<SidebarSubagentDescendantEntry[]> {
    if (entry.pending) return entry.pending
    const version = entry.version
    const pending = Promise.resolve().then(() => { if (disposed) throw new Error('descendant catalog disposed'); return walk(root, subagents) }).then(rows => {
      entry.rows = rows; entry.retryAt = undefined; entry.lastSuccessAt = Date.now(); entry.dirty = entry.version !== version
      return rows
    }, error => { entry.retryAt = Date.now() + 30_000; throw error }).finally(() => { if (entry.pending === pending) entry.pending = undefined })
    entry.pending = pending
    return pending
  }
  async function inspect(root: string, subagents: SidebarSubagentsService): Promise<{ rows: SidebarSubagentDescendantEntry[]; catalog: TreeCatalogStatus }> {
    if (disposed) throw new Error('descendant catalog disposed')
    const owner = serviceOwner(subagents)
    let entry = entries.get(root)
    if (entry && entry.owner !== owner) { entries.delete(root); entry = undefined }
    if (!entry) {
      if (entries.size >= maxRoots) {
        const victim = [...entries].find(([, item]) => !item.pending)?.[0]
        if (victim !== undefined) entries.delete(victim)
        else throw new Error('descendant catalog capacity reached')
      }
      entry = { owner, dirty: true, version: 0 }; entries.set(root, entry)
    } else { entries.delete(root); entries.set(root, entry) }
    const now = Date.now()
    const backedOff = entry.retryAt !== undefined && now < entry.retryAt
    const hadRows = entry.rows !== undefined
    if (!hadRows) {
      if (!entry.pending && backedOff) throw new Error('descendant catalog temporarily unavailable')
      await start(root, entry, subagents)
    }
    const rows = entry.rows!
    const stale = entry.dirty || entry.retryAt !== undefined || now - entry.lastSuccessAt! >= revalidateMs
    if (hadRows && stale && !backedOff && !entry.pending) void start(root, entry, subagents).catch((_error) => { /* Keep freshness and error separate. */ })
    const partial = [...new Set(rows.flatMap(row => row.kind === 'diagnostic' ? [row.id] : []))]
    return { rows, catalog: {
      status: stale ? 'stale' : partial.length ? 'partial' : 'ready', partial,
      lastSuccessAt: entry.lastSuccessAt,
      ...(entry.retryAt === undefined ? {} : { lastError: 'catalog-unavailable', retryAt: entry.retryAt }),
    } }
  }
  return {
    inspect,
    async read(root: string, subagents: SidebarSubagentsService): Promise<SidebarSubagentDescendantEntry[]> {
      return (await inspect(root, subagents)).rows
    },
  }
}
export type TreeCatalogCache = ReturnType<typeof createTreeCatalogCache>
