/** Bind viewer-scoped collaboration resources to the optional application state service. */
import type { Context } from '@deepseek-ai/cordis'
import type { CollaborationHost } from './host.ts'
import { isTreeId } from './tree-owner.ts'
import { CollabReadError, type TreeVersion } from './tree-wire.ts'

type Json = null | boolean | string | number | Json[] | { [key: string]: Json }
interface StateRegistration {
  kind: string
  sessionAuthority(scope: string): 'any'
  authorize(scope: string, signal: AbortSignal): Promise<boolean>
  read(scope: string, signal: AbortSignal): Promise<{ state: Json; epoch: string; revision?: number }>
  observe(scope: string, invalidate: () => void): () => void
}
interface StateRegistry { register(adapter: StateRegistration): () => void }
type Topic = 'collab.first' | 'collab.badge' | 'collab.children' | 'collab.detail' | 'collab.questions'
interface Scope { viewerSessionId: string; rootId?: string; targetId?: string }

function stateFailure(error: unknown): never {
  if (error instanceof CollabReadError && error.code === 'collab-timeout') throw new DOMException(error.message, 'TimeoutError')
  throw error
}

function decode(kind: Topic, scope: string): Scope | undefined {
  if (kind === 'collab.first' || kind === 'collab.badge') return isTreeId(scope) ? { viewerSessionId: scope } : undefined
  let tuple: unknown
  try { tuple = JSON.parse(scope) }
  catch (_error) { return undefined }
  if (!Array.isArray(tuple) || tuple.length !== (kind === 'collab.questions' ? 2 : 3) || !tuple.every(isTreeId)) return undefined
  const [viewerSessionId, rootId, targetId] = tuple
  return { viewerSessionId, rootId, targetId }
}

/** Providers are disposed with their registry injection and recheck authority before every delivery. */
export function registerTreeFollow(ctx: Context, host: CollaborationHost): void {
  ctx.inject(['hostState'], scope => {
    const registry = scope.get('hostState') as StateRegistry
    for (const kind of ['collab.first', 'collab.badge', 'collab.children', 'collab.detail', 'collab.questions'] as const) {
      const rootsByScope = new Map<string, { root?: string; leases: number; invalidate?: () => void; retries?: number; repair?: ReturnType<typeof setTimeout> }>()
      scope.effect(() => registry.register({
        kind,
        sessionAuthority: () => 'any',
        async authorize(raw, signal) {
          const key = decode(kind, raw)
          if (!key) return false
          try {
            const root = await host.treeViewerRoot(key.viewerSessionId, signal)
            if (key.rootId && root !== key.rootId) return false
            if (key.targetId && !await host.treeTargetAuthorized({ viewerSessionId: key.viewerSessionId, rootId: root }, key.targetId, signal)) return false
            const record = rootsByScope.get(raw)
            if (record) record.root = root
            return true
          } catch (error) {
            if (error instanceof CollabReadError && ['collab-forbidden', 'collab-not-found', 'collab-invalid-request'].includes(error.code)) return false
            return stateFailure(error)
          }
        },
        async read(raw, signal) {
          const key = decode(kind, raw)
          if (!key) throw new CollabReadError('collab-invalid-request')
          const { viewerSessionId, rootId, targetId } = key
          let value: TreeVersion
          try {
            if (kind === 'collab.first') value = await host.first(viewerSessionId, signal, 'follow')
            else if (kind === 'collab.badge') value = await host.firstBadge(viewerSessionId, signal)
            else if (!rootId) throw new CollabReadError('collab-invalid-request')
            else if (kind === 'collab.questions') value = await host.questions({ viewerSessionId, rootId }, signal)
            else if (!targetId) throw new CollabReadError('collab-invalid-request')
            else if (kind === 'collab.detail') value = await host.detail({ viewerSessionId, rootId, nodeId: targetId }, signal)
            else {
              const epoch = await host.treeParentEpoch({ viewerSessionId, rootId }, targetId, signal)
              value = await host.children({ viewerSessionId, rootId, parentId: targetId, epoch }, signal)
            }
          } catch (error) { return stateFailure(error) }
          const record = rootsByScope.get(raw)
          if (kind === 'collab.first' && record && 'state' in value) {
            if (value.state === 'ready') {
              clearTimeout(record.repair)
              record.repair = undefined
              record.retries = 0
            } else if (record.repair === undefined && (record.retries ?? 0) < 3) {
              const delay = (host.config.treeRetryMs ?? 5000) * 2 ** (record.retries ?? 0)
              record.retries = (record.retries ?? 0) + 1
              record.repair = setTimeout(() => {
                record.repair = undefined
                if (rootsByScope.get(raw) === record) record.invalidate?.()
              }, delay)
              record.repair.unref()
            }
          }
          const state: Json = JSON.parse(JSON.stringify(value))
          // Coverage can change without any change to the indexed rows. Let
          // the mux version these replacement frames by content, while the
          // payload retains its domain revision for child paging.
          return { state, epoch: value.epoch, ...('state' in value ? {} : { revision: value.revision }) }
        },
        observe(raw, invalidate) {
          const key = decode(kind, raw)
          if (!key) return () => {}
          const entry = rootsByScope.get(raw) ?? { root: key.rootId, leases: 0 }
          entry.leases++
          entry.invalidate = invalidate
          rootsByScope.set(raw, entry)
          const stop = host.onTreeCommit(commit => {
            if (entry.root !== undefined && commit.rootId !== entry.root && !commit.nodes.includes(key.viewerSessionId)) return
            if (kind === 'collab.first' && !commit.first && !commit.nodes.includes(key.viewerSessionId)) return
            if (kind === 'collab.badge' && !commit.badge && !commit.nodes.includes(key.viewerSessionId)) return
            if (kind === 'collab.questions' && !commit.questions && !commit.nodes.includes(key.viewerSessionId)) return
            if (kind === 'collab.children' && key.targetId && !commit.parents.includes(key.targetId) && !commit.nodes.includes(key.viewerSessionId)) return
            if (kind === 'collab.detail' && key.targetId && !commit.nodes.includes(key.targetId) && !commit.nodes.includes(key.viewerSessionId)) return
            invalidate()
          })
          return () => {
            stop()
            if (--entry.leases === 0) { clearTimeout(entry.repair); rootsByScope.delete(raw) }
          }
        },
      }), `hypo-collab: follow ${kind}`)
    }
  })
}
