/**
 * The one place the Tasks page learns "what state is the tree in".
 *
 * TODO(backend-06 PERF-002): the Host data service publishes a store per
 * viewer — `hypoCollaboration.treeSource(viewer)` (getSnapshot / subscribe /
 * retry / loadChildren / readDetail / readQuestions) with writes through
 * `treeActions(viewer)` — whose `TreeRead` carries `status` and
 * `confirmedEmpty` (backend/raw/gates/PERF-002-read-contract.md). Until both
 * functions exist the page derives the same two fields from the transitional
 * bounded poll (`source()` + `useCollabSnapshot`). Swapping in the store only
 * replaces {@link deriveTreeRead} and the duck-type gate below; the components
 * read nothing else.
 */
import { useEffect, useMemo, useState } from 'react'
import type { Context } from '../../context-types.ts'
import { collabService, useCollabServiceGeneration, type CollabRead } from './collab-source.ts'
import type { CollabActions, CollabBadgeSnapshot, CollabSnapshot, HypoCollaborationService } from './collab-snapshot.ts'

/** The five tree states of the read contract. */
export type TreeStatus = 'loading' | 'ready' | 'partial' | 'stale' | 'error'

/** What every Tasks surface (tree, graph, drawer) reads about the first level. */
export interface TreeReadState {
  readonly status: TreeStatus
  /**
   * True only when the first level is verified complete and Main has no
   * children. Partial, stale, loading and error never read as empty.
   */
  readonly confirmedEmpty: boolean
  readonly snapshot: CollabSnapshot | undefined
}

/** The Host store face of PERF-002, probed structurally. */
export interface TreeSourceFace {
  getSnapshot(): {
    status: TreeStatus
    confirmedEmpty?: boolean
    snapshot?: CollabSnapshot
    lastSuccessAt?: number
    lastError?: { code?: string; message?: string }
    retryable?: boolean
    refreshState?: CollabRead['refreshState']
    parents?: ReadonlyMap<string, { hasChildren: boolean | 'unknown'; knownChildCount: number }>
  }
  subscribe(onChange: () => void): () => void
  retry(): void
  /** Keep one expanded parent's rows observed; the first hold reads its first page. */
  retainParent?: (parentId: string) => () => void
}

/** The PERF-002 badge store face (counts only; never reads the tree). */
export interface TreeBadgeSourceFace {
  getSnapshot(): { status: TreeStatus; value?: { epoch?: string | number; revision: number; total: number; running: number; decisions: number; partial: boolean; state?: string; failed?: number }; lastError?: unknown }
  subscribe(onChange: () => void): () => void
  retry(): void
}

/** The Host service as PERF-002 extends it. */
type TreeService = HypoCollaborationService & {
  treeSource?: (viewer: string) => TreeSourceFace | undefined
  treeActions?: (viewer: string) => CollabActions | undefined
  treeBadgeSource?: (viewer: string) => TreeBadgeSourceFace | undefined
}

/**
 * The Host's PERF-002 store for one viewer: only when `treeSource(viewer)`
 * actually returns an object and `treeActions` exists (the store appears once
 * the Host state owner mounts); otherwise `undefined` (transitional path).
 * @param service - the Host collaboration service, if loaded.
 * @param viewer - the session on screen.
 */
export function treeSourceOf(service: HypoCollaborationService | undefined, viewer: string): TreeSourceFace | undefined {
  const face = service as TreeService | undefined
  if (typeof face?.treeSource !== 'function' || typeof face.treeActions !== 'function') return undefined
  const store = face.treeSource(viewer)
  return store !== null && typeof store === 'object' ? store : undefined
}

/** One viewer's PERF-002 binding: the tree store, its writes and the badge store. */
export interface TreeBinding {
  readonly tree: TreeSourceFace
  readonly actions: CollabActions | undefined
  readonly badge: TreeBadgeSourceFace | undefined
}

/**
 * Resolve the PERF-002 binding from the live service.
 * @param service - the Host collaboration service, if loaded.
 * @param viewer - the session on screen.
 * @returns the binding, or `undefined` while the store is absent.
 */
export function treeBindingOf(service: HypoCollaborationService | undefined, viewer: string): TreeBinding | undefined {
  const tree = treeSourceOf(service, viewer)
  if (tree === undefined) return undefined
  const face = service as TreeService
  const badge = face.treeBadgeSource?.(viewer)
  return { tree, actions: face.treeActions?.(viewer), badge: badge !== null && typeof badge === 'object' ? badge : undefined }
}

/** Re-probe delays while the service publishes `treeSource` but no store yet (bounded, local calls only). */
const PROBE_DELAYS_MS = [500, 1000, 2000, 5000, 10_000]

/**
 * The viewer's PERF-002 binding, re-resolved when the service (re)registers
 * (late mount, HMR) and, while the service exposes `treeSource` without a
 * store yet, on a bounded local re-probe — so the page moves from the
 * transitional poll to the store without a reload. One binding per viewer
 * feeds the Tasks page, the header entry and its drawer alike.
 * @param ctx - the client context.
 * @param viewer - the session on screen.
 */
export function useTreeBinding(ctx: Context, viewer: string): TreeBinding | undefined {
  const generation = useCollabServiceGeneration(ctx)
  const [probe, setProbe] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- generation/probe are the re-resolution triggers.
  const binding = useMemo(() => treeBindingOf(collabService(ctx), viewer), [ctx, viewer, generation, probe])
  useEffect(() => {
    setProbe(0)
  }, [ctx, viewer, generation])
  useEffect(() => {
    if (binding !== undefined) return
    const face = collabService(ctx) as TreeService | undefined
    if (typeof face?.treeSource !== 'function' || probe >= PROBE_DELAYS_MS.length) return
    const timer = setTimeout(() => { setProbe(value => value + 1) }, PROBE_DELAYS_MS[probe])
    return () => { clearTimeout(timer) }
  }, [ctx, binding, probe, generation])
  return binding
}

/**
 * Follow one store while `visible` (rule 1: visibility-gated subscription).
 * @param store - a tree or badge store, or `undefined`.
 * @param visible - whether a consumer is on screen.
 * @returns its latest snapshot, or `undefined` without a store.
 */
export function useStoreSnapshot<T>(store: { getSnapshot(): T; subscribe(onChange: () => void): () => void } | undefined, visible: boolean): T | undefined {
  const [read, setRead] = useState<{ store: typeof store; value: T } | undefined>(() => (store === undefined ? undefined : { store, value: store.getSnapshot() }))
  useEffect(() => {
    if (store === undefined) { setRead(undefined); return }
    setRead({ store, value: store.getSnapshot() })
    if (!visible) return
    return store.subscribe(() => { setRead({ store, value: store.getSnapshot() }) })
  }, [store, visible])
  return read !== undefined && read.store === store ? read.value : undefined
}

/**
 * Present a badge store snapshot through the header's badge face.
 * @param read - the badge store's snapshot.
 * @returns the counts, or `undefined` before the first value.
 */
export function badgeCountsOf(read: ReturnType<TreeBadgeSourceFace['getSnapshot']> | undefined): CollabBadgeSnapshot | undefined {
  const value = read?.value
  return value === undefined ? undefined : { revision: value.revision, total: value.total, running: value.running, decisions: value.decisions, partial: value.partial, ...(value.failed ? { failed: value.failed } : {}) }
}

/**
 * Present a store read through the panel's existing read face (status,
 * retained snapshot, error and retry), so the panel's states stay one code path.
 * @param store - the viewer's store.
 * @param read - its current snapshot.
 */
export function storePanelRead(store: TreeSourceFace, read: ReturnType<TreeSourceFace['getSnapshot']>): CollabRead {
  return {
    status: read.status,
    ...(read.snapshot === undefined ? {} : { snapshot: read.snapshot }),
    ...(read.lastSuccessAt === undefined ? {} : { lastSuccessAt: read.lastSuccessAt }),
    ...(read.lastError === undefined ? {} : { lastError: { ...read.lastError, retryable: read.retryable === true } }),
    retryable: read.retryable === true,
    ...(read.refreshState ? { refreshState: read.refreshState } : {}),
    retry: () => { store.retry() },
  }
}

/**
 * Whether Main has no children in a snapshot (direct children of the root).
 * @param snapshot - a first-level snapshot.
 */
function rootHasNoChildren(snapshot: CollabSnapshot): boolean {
  return !Object.values(snapshot.nodes).some(node => node.parentId === snapshot.rootId)
}

/**
 * Derive the contract's two fields.
 * - Host store present: its own `status` / `confirmedEmpty`, verbatim.
 * - Transitional poll: `status` from the read state; `confirmedEmpty` only for a
 *   ready (not partial) Host snapshot whose root has no children.
 * - Native fallback (no Host plugin): ready when the native snapshot exists.
 * @param input - one of the three sources.
 * @returns the tree state every Tasks surface reads.
 */
export function deriveTreeRead(input:
  | { kind: 'store'; read: ReturnType<TreeSourceFace['getSnapshot']> }
  | { kind: 'poll'; read: CollabRead | undefined }
  | { kind: 'native'; snapshot: CollabSnapshot | undefined },
): TreeReadState {
  switch (input.kind) {
    case 'store': {
      const { status, snapshot } = input.read
      return { status, snapshot, confirmedEmpty: status === 'ready' && input.read.confirmedEmpty === true }
    }
    case 'poll': {
      const read = input.read
      const status: TreeStatus = read === undefined ? 'loading' : read.status
      const snapshot = read?.snapshot
      return { status, snapshot, confirmedEmpty: status === 'ready' && snapshot !== undefined && rootHasNoChildren(snapshot) }
    }
    case 'native': {
      const snapshot = input.snapshot
      return snapshot === undefined
        ? { status: 'loading', snapshot, confirmedEmpty: false }
        : { status: 'ready', snapshot, confirmedEmpty: rootHasNoChildren(snapshot) }
    }
  }
}
