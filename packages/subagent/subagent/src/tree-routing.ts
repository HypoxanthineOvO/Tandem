/** Durable parent-chain and name resolution for tree messaging.
 * @module @deepseek-ai/dsh-subagent/tree-routing
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentTargetResolution } from './control-types.ts'
import { foldSubagentDescriptor } from './descriptor.ts'
import type { ContinuableSubagentDescriptorData } from './descriptor.ts'
import { listChildren, listDescendants, resolveAgentPath } from './list-children.ts'
import { SubagentError } from './error.ts'

/** Detached restoration data, read only from the node's own persisted history. */
export interface TreeNode {
  readonly id: SessionId
  readonly parentId: SessionId | undefined
  readonly label: string
  readonly depth: number
  readonly preset: string | undefined
  readonly descriptor: ContinuableSubagentDescriptorData | undefined
}

function node(header: SessionHeader, events: readonly SessionEvent[], inherited: number): TreeNode {
  const own = events.slice(inherited)
  const descriptor = foldSubagentDescriptor(own)
  let preset: string | undefined
  for (const event of own) {
    if (event.type === 'subagent/descriptor') break
    if (event.type === 'agent-preset/selected') preset = event.data.agentPreset
  }
  return {
    id: header.id, parentId: header.origin === 'subagent' ? header.parentSession : undefined, depth: header.delegationDepth ?? 0,
    label: descriptor?.label ?? header.id, preset,
    descriptor: descriptor?.mode === 'continuable' ? descriptor : undefined,
  }
}

/**
 * Read the exact durable chain; a missing or cyclic ancestor rejects, never becomes a root.
 * @param ctx - live registry and detached query owner.
 * @param id - addressed node.
 * @param signal - caller cancellation.
 * @returns root-first detached chain.
 */
export async function treePath(ctx: Context, id: SessionId, signal: AbortSignal): Promise<TreeNode[]> {
  const path: TreeNode[] = []
  const seen = new Set<SessionId>()
  let next: SessionId | undefined = id
  while (next !== undefined) {
    signal.throwIfAborted()
    if (seen.has(next)) throw new SubagentError('cyclic subagent parent chain', 'UNAUTHORIZED')
    seen.add(next)
    const live = ctx.get('sessions')?.get(next) ?? ctx.get('agents')?.get(next)?.session
    let entry: TreeNode
    if (live !== undefined) entry = node(live.header, live.snapshotEvents(), live.inheritedEventCount)
    else {
      const query = ctx.get('sessionQuery')
      if (query === undefined) throw new SubagentError('tree messaging requires session query for cold nodes', 'CONTINUATION_UNAVAILABLE')
      try {
        using observation = await query.observeSession(next, { signal, projectionMode: 'none' })
        entry = node(observation.header, observation.events, observation.inheritedEventCount)
      } catch (error: unknown) {
        signal.throwIfAborted()
        throw new SubagentError(`agent "${next}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
      }
    }
    const child = path[0]
    if (child !== undefined) {
      const agents = ctx.get('agents')
      const parent = agents?.get(entry.id)
      if ((parent === undefined || agents?.isOwnedBy(child.id, parent) !== true)
        && !(await listChildren(ctx, entry.id, signal)).some(row => row.id === child.id)) {
        throw new SubagentError(`Catalog of "${entry.id}" does not authorize child "${child.id}"`, 'UNAUTHORIZED')
      }
    }
    path.unshift(entry)
    next = entry.parentId
  }
  return path
}

/**
 * Resolve reserved names, exact ids, then unique labels inside the caller's real tree.
 * @param ctx - discovery and query services.
 * @param sender - exact live caller.
 * @param target - reserved name, id, or label.
 * @param signal - caller cancellation.
 * @returns explicit resolution or candidates with root-first name segments.
 */
export async function resolveTreeTarget(
  ctx: Context, sender: Agent, target: string, signal: AbortSignal,
): Promise<SubagentTargetResolution> {
  if (ctx.get('agents')?.get(sender.id) !== sender) throw new SubagentError('target resolution requires the exact live sender', 'UNAUTHORIZED')
  const path = await treePath(ctx, sender.id, signal)
  const root = path[0]
  if (root === undefined) throw new SubagentError('missing sender tree path', 'NOT_RESUMABLE')
  const reserved = target === 'self' ? sender.id : (target === 'main' || target === 'lead') ? root.id
    : target === 'parent' ? sender.session.header.parentSession : undefined
  if (target === 'parent' && reserved === undefined) return { kind: 'not-found', target }
  const named = reserved === undefined ? await resolveAgentPath(ctx, root.id, target, signal) : undefined
  const candidate = reserved ?? named ?? brandString<SessionId>(target)
  const exactTarget = async (): Promise<SubagentTargetResolution | undefined> => {
    try {
      const exact = await treePath(ctx, candidate, signal)
      if (exact[0]?.id !== root.id) return { kind: 'outside-tree', target }
      const leaf = exact.at(-1)
      if (leaf === undefined) return undefined
      return leaf.parentId !== undefined && leaf.descriptor === undefined
        ? { kind: 'not-continuable', target } : { kind: 'resolved', id: leaf.id }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (!(error instanceof SubagentError) || error.code !== 'NOT_RESUMABLE') throw error
    }
    return undefined
  }
  const tryExact = named !== undefined || reserved !== undefined || /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(target)
    || ctx.get('agents')?.get(candidate) !== undefined || ctx.get('sessions')?.get(candidate) !== undefined
  if (tryExact) {
    const exact = await exactTarget()
    if (exact) return exact
  }
  const rows = await listDescendants(ctx, root.id, signal)
  const addressed = rows.find(row => row.kind === 'child' && row.id === candidate)
  if (addressed?.kind === 'child') {
    if (addressed.mode === 'external') return { kind: 'resolved', id: candidate }
    if (!tryExact) {
      const exact = await exactTarget()
      if (exact) return exact
    }
  }
  const matches = rows.filter(row => row.kind === 'child' && row.label === target)
  if (matches.length === 0) return { kind: 'not-found', target }
  const row = matches[0]
  if (row !== undefined && matches.length === 1) {
    return row.kind === 'child' && (row.mode === 'continuable' || row.mode === 'external')
      ? { kind: 'resolved', id: row.id } : { kind: 'not-continuable', target }
  }
  const candidates = await Promise.all(matches.map(async row => ({
    id: row.id, path: row.kind === 'child' && row.mode === 'external'
      ? [...(await treePath(ctx, row.parentId, signal)).map(entry => entry.label), row.label ?? row.id]
      : (await treePath(ctx, row.id, signal)).map(entry => entry.label),
  })))
  return { kind: 'ambiguous', candidates }
}
