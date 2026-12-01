/**
 * Direct-child and recursive descendant discovery from parent-owned catalogs.
 * Each catalog read releases its Session observation before the next branch.
 * @module @deepseek-ai/dsh-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentListEntry } from './control-types.ts'
import { SubagentError } from './error.ts'
import { isAgentName, joinAgentPath } from './names.ts'
import type { SubagentCatalogEntry } from './projection-types.ts'

export type { SubagentListEntry } from './control-types.ts'

const CATALOG_KEYS = ['subagentCatalog'] as const
const CATALOG_READ_CONCURRENCY = 8

/** One catalog descendant with its direct parent and edge distance from the requested root. */
export type SubagentDescendantListEntry = SubagentListEntry & {
  /** Parent whose catalog contains this child. */
  readonly parentId: SessionId
  /** Edge distance from the requested root; direct children are `1`. */
  readonly depth: number
  /** Slash-separated names from the requested root; absent when this child or an ancestor below the root has no name. */
  readonly path?: string
}

/**
 * Read one parent's durable catalog through a live-preferred Session observation.
 * @param ctx - context carrying the Session query service.
 * @param parentSessionId - parent whose direct children are requested.
 * @param signal - cancellation forwarded to the Session observation.
 * @returns direct-child rows in parent catalog event order.
 * @throws {@link SubagentError} when query or catalog projection is unavailable.
 */
export async function listChildren(
  ctx: Context,
  parentSessionId: SessionId,
  signal?: AbortSignal,
): Promise<SubagentCatalogEntry[]> {
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new SubagentError(
      'listing subagents requires the sessionQuery service (load @deepseek-ai/dsh-session-query)',
      'SUBAGENT_CONTROL_QUERY_UNAVAILABLE',
    )
  }
  const sessions = ctx.get('sessions')
  const live = sessions?.get(parentSessionId)
  if (live !== undefined && !signal?.aborted) {
    let rows: SubagentCatalogEntry[] | undefined
    try {
      rows = ctx.get('sessionProjections')?.snapshot(live, CATALOG_KEYS).values.subagentCatalog
    } catch (_invalidCatalog: unknown) {
      // SessionQuery supplies the typed failure for an invalid projection.
    }
    if (rows !== undefined) return rows
  }
  using parent = await query.observeSession(parentSessionId, {
    ...signal === undefined ? {} : { signal },
  })
  const entries = parent.projections?.values.subagentCatalog
  if (entries === undefined) {
    throw new SubagentError(
      'listing subagents requires the registered subagentCatalog projection',
      'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE',
    )
  }
  return entries
}

/**
 * Walk reachable parent catalogs in stable pre-order without loading Agents.
 * @see SubagentRuntime.listDescendants for failure and cancellation semantics.
 * @param ctx - context carrying the Session store and query service.
 * @param rootSessionId - parent whose catalog starts the traversal.
 * @param signal - cancellation checked around each catalog read.
 * @returns children and branch diagnostics with catalog parent and depth.
 */
export async function listDescendants(
  ctx: Context,
  rootSessionId: SessionId,
  signal?: AbortSignal,
): Promise<SubagentDescendantListEntry[]> {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) {
    throw new SubagentError(
      'listing subagents requires the session store (load @deepseek-ai/dsh-session)',
      'SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE',
    )
  }
  const readChildren = async (id: SessionId): Promise<SubagentCatalogEntry[]> => {
    assertListingNotCancelled(signal)
    let children: SubagentCatalogEntry[]
    try {
      children = await listChildren(ctx, id, signal)
    } catch (error) {
      assertListingNotCancelled(signal)
      throw error
    }
    assertListingNotCancelled(signal)
    return children
  }
  type Position = { entry: SubagentCatalogEntry; parentId: SessionId; depth: number; parentPath: string | undefined }
  const stack: Position[] = (await readChildren(rootSessionId))
    .map(entry => ({ entry, parentId: rootSessionId, depth: 1, parentPath: '' }))
    .reverse()
  const visited = new Set<SessionId>([rootSessionId])
  const result: SubagentDescendantListEntry[] = []
  type Read = { children: SubagentCatalogEntry[] } | { error: unknown }
  const reads = new Map<SessionId, Promise<Read>>()
  const active = new Set<Promise<Read>>()
  const start = (id: SessionId): Promise<Read> => {
    const work = readChildren(id).then<Read, Read>(children => ({ children }), error => ({ error }))
      .finally(() => active.delete(work))
    active.add(work)
    reads.set(id, work)
    return work
  }
  try {
    while (stack.length > 0) {
      assertListingNotCancelled(signal)
      for (let index = stack.length - 1; index >= Math.max(0, stack.length - CATALOG_READ_CONCURRENCY)
        && active.size < CATALOG_READ_CONCURRENCY; index--) {
        const entry = stack[index]?.entry
        if (entry !== undefined && entry.mode !== 'external' && !visited.has(entry.id) && !reads.has(entry.id)) start(entry.id)
      }
      const position = stack.pop()
      if (position === undefined) break
      const { entry, parentId, depth, parentPath } = position
      if (visited.has(entry.id)) continue
      visited.add(entry.id)
      const path = joinAgentPath(parentPath, 'name' in entry ? entry.name : undefined)
      const at = { parentId, depth, ...path === undefined ? {} : { path } }
      let children: SubagentCatalogEntry[]
      try {
        if (entry.mode === 'external') children = []
        else {
          const pending = reads.get(entry.id)
          if (pending === undefined && active.size >= CATALOG_READ_CONCURRENCY) await Promise.race(active)
          const outcome = await (pending ?? start(entry.id))
          reads.delete(entry.id)
          assertListingNotCancelled(signal)
          if ('error' in outcome) throw outcome.error
          children = outcome.children
        }
      } catch (error) {
        if (error instanceof SubagentError) throw error
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        result.push({
          kind: 'diagnostic', id: entry.id, ...at,
          reason: code === 'SESSION_QUERY_CORRUPT_SESSION' || code === 'SESSION_QUERY_SOURCE_CONFLICT'
            ? 'corrupt' : 'unavailable',
        })
        continue
      }
      if (entry.mode === 'unknown') {
        result.push({ kind: 'diagnostic', id: entry.id, ...at, reason: 'unsupported' })
      } else {
        const { createdAt: _createdAt, ...identity } = entry
        result.push({
          ...identity, kind: 'child', ...at,
          activity: sessions.get(entry.id) === undefined ? 'inactive' : 'running',
          hasChildren: children.length > 0,
        })
      }
      // Catalog event order defines siblings; the stack visits the first one next.
      for (const child of [...children].reverse()) {
        stack.push({ entry: child, parentId: entry.id, depth: depth + 1, parentPath: path })
      }
    }
  } finally {
    await Promise.all(active)
  }
  assertListingNotCancelled(signal)
  return result
}

/**
 * Resolve a slash-separated name by reading only the catalogs along its path.
 * @param ctx - context carrying the Session query service.
 * @param rootSessionId - tree root whose catalog holds the first name.
 * @param name - candidate full name relative to the root.
 * @param signal - cancellation forwarded to each catalog read.
 * @returns the named member's Session id, or undefined when the text is not a name in this tree.
 * @throws {@link SubagentError} when a catalog dependency is unavailable; Session read failures propagate.
 */
export async function resolveAgentPath(
  ctx: Context,
  rootSessionId: SessionId,
  name: string,
  signal: AbortSignal,
): Promise<SessionId | undefined> {
  const segments = name.split('/')
  if (!segments.every(isAgentName)) return undefined
  let current = rootSessionId
  for (const [index, segment] of segments.entries()) {
    const children = await listChildren(ctx, current, signal)
    const child = children.find(entry => 'name' in entry && entry.name === segment)
    if (child === undefined) return undefined
    // External and unknown children own no local Session, so they are the last segment too.
    if (index < segments.length - 1 && child.mode !== 'continuable' && child.mode !== 'one-shot') return undefined
    current = child.id
  }
  return current
}

/** Stop the complete traversal when its caller cancels. */
function assertListingNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SubagentError('subagent listing was cancelled', 'CANCELLED')
  }
}
