import type { CollabNode, CollabSnapshot } from '../collab-snapshot.ts'
import type {
  CollabChildren, CollabChildrenInput, CollabDetail, CollabDetailInput, CollabFirst, CollabParent,
  CollabQuestions, CollabTarget, CollabTreeBadge, TreeReadState, TreeVersion,
} from '../tree-wire.ts'

interface Coverage { partial: boolean; state: TreeReadState }
type RootVersion = TreeVersion & { rootId: string }
interface RootRemainder {
  cursor?: string
  readonly nodes: Map<string, CollabNode>
  readonly children: Map<string, CollabParent>
}

/** Only declared public problems carry host messages. */
export interface TreeReadError { code?: string; message?: string; retryable: boolean }

/** Transport delivers a replacement head page for each accepted stream update. */
export interface TreeTransport {
  follow(viewer: string, accept: (value: CollabFirst) => void, reject: (error: TreeReadError, revoke?: boolean) => void): () => void
  retry?(viewer: string): void
  children(request: CollabChildrenInput, signal: AbortSignal): Promise<CollabChildren>
  questions(request: CollabTarget, signal: AbortSignal): Promise<CollabQuestions>
  detail(request: CollabDetailInput, signal: AbortSignal): Promise<CollabDetail>
}

/** Scoped parent rows and paging status; a failed page never erases siblings. */
export interface ParentView extends CollabParent {
  status: 'ready' | 'partial' | 'stale' | 'error'
  lastError?: TreeReadError
}

/** Stable value for useSyncExternalStore; never shared across viewers. */
export interface TreeRead {
  status: 'loading' | 'ready' | 'partial' | 'stale' | 'error'
  confirmedEmpty: boolean
  snapshot?: CollabSnapshot
  epoch?: string
  counts?: CollabFirst['counts']
  questionRevision?: number
  parents?: ReadonlyMap<string, ParentView>
  lastSuccessAt?: number
  lastError?: TreeReadError
  refreshState?: CollabFirst['refreshState']
  retryable: boolean
}

const LOADING: TreeRead = { status: 'loading', confirmedEmpty: false, retryable: false }
const MISMATCH = { code: 'collab-invalid-response', retryable: true }
function coverage(value: Coverage): 'ready' | 'partial' | 'stale' {
  return value.state === 'stale' ? 'stale' : value.partial || value.state === 'indexing' ? 'partial' : 'ready'
}
function sameTree(a: RootVersion, b: RootVersion): boolean { return a.rootId === b.rootId && a.epoch === b.epoch }
function isRevoked(code?: string): boolean {
  return code === 'collab-forbidden' || code === 'gateway/unauthorized' || code === 'gateway/forbidden' || code === 'collab-not-found'
}
function publicError(error: unknown): TreeReadError {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && 'retryable' in error && typeof error.retryable === 'boolean') {
    return { code: error.code, message: error.message, retryable: error.retryable }
  }
  return { retryable: true }
}

/** Shares one authorized first-layer subscription, independent of view mode. */
export class TreeSource {
  private readonly listeners = new Set<() => void>()
  private readonly pages = new Map<string, CollabChildren>()
  private readonly pending = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private readonly pageErrors = new Map<string, TreeReadError>()
  private readonly retainedParents = new Map<string, Set<object>>()
  private readonly automaticRevision = new Map<string, number>()
  private stop?: () => void
  private readToken?: AbortController
  private epochReads = new AbortController()
  private first?: CollabFirst
  private rootRemainder?: RootRemainder
  private rootRead?: AbortController
  private lastSuccessAt?: number
  private lastError?: TreeReadError
  private value = LOADING
  private disposed = false

  constructor(readonly viewer: string, private readonly transport: TreeTransport) {}

  /** Return the current local state without starting I/O. */
  readonly getSnapshot = (): TreeRead => this.value

  /** Follow while at least one visible consumer is present. */
  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {}
    // Each lease has its own identity even if two consumers use the same callback.
    const lease = () => listener()
    this.listeners.add(lease)
    if (this.listeners.size === 1) this.start()
    return () => {
      if (!this.listeners.delete(lease) || this.listeners.size) return
      this.closeFollow()
      this.clearPages()
      this.retainedParents.clear()
      this.first = undefined
      this.lastSuccessAt = undefined
      this.lastError = undefined
      this.value = LOADING
    }
  }

  /** Restart only this viewer's first-layer read. */
  readonly retry = (): void => {
    if (!this.active || this.disposed || this.lastError?.retryable === false) return
    if (this.transport.retry && this.readToken) this.transport.retry(this.viewer)
    else { this.closeFollow(); this.start() }
  }

  private start(): void {
    const token = this.readToken = new AbortController()
    const stop = this.transport.follow(this.viewer, value => {
      if (this.readToken !== token) return
      if (!value || value.currentSessionId !== this.viewer || typeof value.epoch !== 'string' || !Number.isSafeInteger(value.revision)
        || !Array.isArray(value.children) || !value.nodes || !Object.hasOwn(value.nodes, value.rootId)
        || Object.entries(value.nodes).some(([id, node]) => !node || node.id !== id || node.parentId !== (id === value.rootId ? undefined : value.rootId))) {
        this.fail(MISMATCH)
        return
      }
      if (this.first && sameTree(this.first, value) && value.revision < this.first.revision) return
      const previous = this.first
      const rebuilt = previous !== undefined && !sameTree(previous, value)
      if (rebuilt) {
        this.clearPages()
        this.lastSuccessAt = undefined
        if (previous.rootId !== value.rootId) this.retainedParents.clear()
      }
      const head = value.children.find(parent => parent.parentId === value.rootId)
      const priorHead = previous?.children.find(parent => parent.parentId === previous.rootId)
      if (head && (head.hasMore !== !!head.nextCursor || head.hasMore && !value.partial)) { this.fail(MISMATCH); return }
      if (rebuilt || previous?.revision !== value.revision || priorHead?.nextCursor !== head?.nextCursor) {
        this.stopRootRead()
        this.rootRemainder = undefined
      } else if (previous.state !== value.state) this.stopRootRead()
      this.first = value
      if (value.state !== 'stale') this.lastSuccessAt = Date.now()
      this.lastError = undefined
      this.publish()
      if (head?.nextCursor) this.followRootRemainder(value, head)
      for (const parent of this.retainedParents.keys()) {
        if (rebuilt && parent !== value.rootId) void this.loadChildren(parent)
        else this.refreshChangedParent(parent)
      }
    }, (error, revoked) => {
      if (this.readToken === token) this.fail(error, revoked)
    })
    if (this.readToken === token) this.stop = stop
    else stop()
  }

  private followRootRemainder(first: CollabFirst, head: CollabParent): void {
    if (!this.readToken || this.rootRead) return
    const remainder = this.rootRemainder ??= { cursor: head.nextCursor, nodes: new Map(), children: new Map() }
    if (remainder.cursor) void this.readRootRemainder(first, head, remainder)
  }

  private async readRootRemainder(first: CollabFirst, head: CollabParent, remainder: RootRemainder): Promise<void> {
    const controller = this.rootRead = new AbortController(), { signal } = controller
    const { rootId, epoch, revision } = first, { parentRevision, knownChildCount } = head
    try {
      while (remainder.cursor && !signal.aborted) {
        const cursor = remainder.cursor
        const page = await this.transport.children({ viewerSessionId: this.viewer, rootId, epoch, parentId: rootId,
          parentRevision, firstRevision: revision, cursor }, signal)
        if (signal.aborted) return
        const rows = Object.entries(page.nodes)
        const total = Object.keys(first.nodes).length - 1 + remainder.nodes.size + rows.length
        if (!sameTree(first, page) || page.parentId !== rootId || page.parentRevision !== parentRevision
          || (first.state === 'ready' && coverage(page) !== 'ready')
          || page.knownChildCount !== knownChildCount || !rows.length || page.hasMore !== !!page.nextCursor
          || page.nextCursor === cursor || (page.hasMore ? total >= knownChildCount : total !== knownChildCount)
          || rows.some(([id, node]) => !node || node.id !== id || node.parentId !== rootId || Object.hasOwn(first.nodes, id) || remainder.nodes.has(id))) {
          this.fail(MISMATCH)
          return
        }
        for (const [id, node] of rows) remainder.nodes.set(id, node)
        for (const parent of page.children) remainder.children.set(parent.parentId, parent)
        remainder.cursor = page.nextCursor
        this.publish()
        for (const [id] of rows) this.refreshChangedParent(id)
      }
    } catch (error) {
      if (!signal.aborted) this.fail(publicError(error))
    } finally {
      if (this.rootRead === controller) this.rootRead = undefined
    }
  }

  private stopRootRead(): void {
    this.rootRead?.abort()
    this.rootRead = undefined
  }

  private closeFollow(): void {
    this.stopRootRead()
    this.readToken?.abort()
    this.readToken = undefined
    const stop = this.stop
    this.stop = undefined
    stop?.()
    for (const request of this.pending.values()) request.controller.abort()
    this.pending.clear()
  }

  private clearPages(): void {
    this.stopRootRead()
    this.rootRemainder = undefined
    this.epochReads.abort()
    this.epochReads = new AbortController()
    for (const request of this.pending.values()) request.controller.abort()
    this.pending.clear()
    this.pages.clear()
    this.pageErrors.clear()
    this.automaticRevision.clear()
  }

  private fail(error: TreeReadError, revoked = isRevoked(error.code)): void {
    if (revoked) {
      this.closeFollow()
      this.first = undefined
      this.lastSuccessAt = undefined
      this.retainedParents.clear()
      this.clearPages()
    } else {
      this.stopRootRead()
      this.epochReads.abort()
      this.epochReads = new AbortController()
      for (const request of this.pending.values()) request.controller.abort()
      this.pending.clear()
    }
    this.lastError = revoked ? { ...error, retryable: false } : error
    this.publish()
  }

  private publish(): void {
    const first = this.first
    const remainder = this.rootRemainder
    const completed = remainder !== undefined && remainder.cursor === undefined
    const status = this.lastError ? (first ? 'stale' : 'error') : first
      ? coverage({ state: first.state, partial: first.partial && (first.state !== 'ready' || !completed) }) : 'loading'
    if (!first) {
      this.value = { status, lastError: this.lastError, confirmedEmpty: false, retryable: this.lastError?.retryable ?? false }
    } else {
      const parentStatus = status === 'stale' || status === 'partial' ? status : 'ready'
      const parents = new Map<string, ParentView>(first.children.map(parent => [parent.parentId, { ...parent, status: parentStatus }]))
      const nodes = new Map(Object.entries(first.nodes))
      if (remainder) {
        const head = parents.get(first.rootId)!
        parents.set(first.rootId, { ...head, hasMore: !completed, nextCursor: remainder.cursor })
        for (const [id, node] of remainder.nodes) nodes.set(id, node)
        for (const [id, parent] of remainder.children) parents.set(id, { ...parent, status: parentStatus })
      }
      const queue = [...nodes.values()]
      for (let i = 0; i < queue.length; i++) {
        const parent = queue[i]!.id
        const value = this.pages.get(parent)
        const error = this.pageErrors.get(parent)
        if (value) {
          const descriptor = parents.get(parent)
          if (descriptor?.hasChildren === false && descriptor.parentRevision > value.parentRevision) {
            this.pages.delete(parent)
            this.pageErrors.delete(parent)
            continue
          }
          const stale = status === 'stale' || error !== undefined || (descriptor !== undefined && descriptor.parentRevision > value.parentRevision)
          parents.set(parent, { ...(descriptor && descriptor.parentRevision > value.parentRevision ? descriptor : descriptorOf(value)), status: stale ? 'stale' : coverage(value), ...(error ? { lastError: error } : {}) })
          for (const child of value.children) if (!parents.has(child.parentId)) parents.set(child.parentId, { ...child, status: stale ? 'stale' : coverage(value) })
          for (const node of Object.values(value.nodes)) if (!nodes.has(node.id)) { nodes.set(node.id, node); queue.push(node) }
        } else if (error) {
          const descriptor = parents.get(parent) ?? { parentId: parent, parentRevision: 0, knownChildCount: 0, hasChildren: 'unknown', hasMore: false }
          parents.set(parent, { ...descriptor, status: 'error', lastError: error })
        }
      }
      const root = parents.get(first.rootId)
      const confirmedEmpty = status === 'ready' && nodes.size === 1 && root?.childCount === 0
        && root.knownChildCount === 0 && root.hasChildren === false && !root.hasMore
      const partial = [...parents.values()].filter(parent => parent.status !== 'ready').map(parent => parent.parentId)
      if (status === 'partial' && !partial.length) partial.push(first.rootId)
      this.value = {
        status, confirmedEmpty, epoch: first.epoch, counts: first.counts, questionRevision: first.questionRevision, parents,
        snapshot: { revision: first.revision, at: first.at, rootId: first.rootId, currentSessionId: this.viewer, source: 'host',
          nodes: Object.fromEntries(nodes), questions: [], inspection: first.inspection, ...(partial.length ? { partial } : {}) },
        lastSuccessAt: this.lastSuccessAt, lastError: this.lastError, refreshState: this.lastError ? undefined : first.refreshState,
        retryable: this.lastError?.retryable ?? (status === 'stale' || first.state === 'indexing'),
      }
    }
    for (const listener of this.listeners) listener()
  }

  /** Keep a parent's rows observed while one view explicitly shows them. No stream is opened. */
  readonly retainParent = (parentId: string): (() => void) => {
    const nodes = this.value.snapshot?.nodes
    if (!this.readToken || !nodes || !Object.hasOwn(nodes, parentId)) return () => {}
    const existing = this.retainedParents.get(parentId)
    const holds = existing ?? new Set<object>()
    const lease = {}
    holds.add(lease)
    this.retainedParents.set(parentId, holds)
    if (!existing && parentId !== this.first?.rootId) void this.loadChildren(parentId)
    return () => {
      if (this.retainedParents.get(parentId) !== holds || !holds.delete(lease)) return
      if (!holds.size) this.retainedParents.delete(parentId)
    }
  }

  private refreshChangedParent(parentId: string): void {
    if (!this.retainedParents.has(parentId) || this.pending.has(parentId) || this.value.status === 'stale') return
    const first = this.first
    if (!first || parentId === first.rootId) return
    const version = first.children.find(parent => parent.parentId === parentId) ?? this.rootRemainder?.children.get(parentId)
    const rows = this.pages.get(parentId)
    if (!rows || !version || version.parentRevision <= rows.parentRevision || version.hasChildren === false
      || this.automaticRevision.get(parentId) === version.parentRevision) return
    this.automaticRevision.set(parentId, version.parentRevision)
    void this.loadChildren(parentId)
  }

  /** Fetch only the explicitly requested parent's next page, sharing in-flight work. */
  readonly loadChildren = (parentId: string, next = false): Promise<void> => {
    const first = this.first
    if (!this.readToken || !first || parentId === first.rootId || this.value.status === 'stale'
      || !Object.hasOwn(this.value.snapshot!.nodes, parentId)) return Promise.resolve()
    const existing = this.pending.get(parentId)
    if (existing) return existing.done
    const previous = this.pages.get(parentId)
    const descriptor = this.value.parents?.get(parentId)
    const cursor = next ? previous?.nextCursor : undefined
    if (next && !cursor) return Promise.resolve()
    if (!next && !this.pageErrors.has(parentId) && (descriptor?.hasChildren === false
      || (previous && descriptor?.status === 'ready'))) return Promise.resolve()
    const controller = new AbortController()
    const parentRevision = (cursor && previous ? previous : descriptor)?.parentRevision
    const done = this.readParent(first, parentId, parentRevision, cursor, controller.signal)
      .finally(() => {
        if (this.pending.get(parentId)?.controller !== controller) return
        this.pending.delete(parentId)
        this.refreshChangedParent(parentId)
      })
    this.pending.set(parentId, { controller, done })
    return done
  }

  private async readParent(first: CollabFirst, parentId: string, parentRevision: number | undefined, cursor: string | undefined, signal: AbortSignal): Promise<void> {
    const scope = { viewerSessionId: this.viewer, rootId: first.rootId, epoch: first.epoch, parentId }
    const read = (version?: number, page?: string) => this.transport.children({ ...scope, parentRevision: version, cursor: page }, signal)
    let replace = !cursor
    try {
      let value: CollabChildren
      try { value = await read(parentRevision, cursor) }
      catch (error) {
        if (publicError(error).code !== 'stale-parent' || signal.aborted) throw error
        this.pageErrors.set(parentId, { code: 'stale-parent', retryable: true }); this.publish()
        replace = true
        value = await read()
      }
      if (signal.aborted || !this.first || !sameTree(first, this.first)) return
      if (!sameTree(first, value) || value.parentId !== parentId || Object.entries(value.nodes).some(([id, node]) => node.id !== id || node.parentId !== parentId || id === parentId || id === first.rootId)) {
        this.pageErrors.set(parentId, MISMATCH); this.publish(); return
      }
      const previous = this.pages.get(parentId)
      const latestParent = this.value.parents?.get(parentId)
      if (latestParent && latestParent.parentRevision > value.parentRevision) {
        this.pageErrors.set(parentId, { code: 'stale-parent', retryable: true }); this.publish(); return
      }
      if (!replace) {
        if (previous?.parentRevision === value.parentRevision) {
          const children = new Map([...previous.children, ...value.children].map(child => [child.parentId, child]))
          value = { ...value, nodes: { ...previous.nodes, ...value.nodes }, children: [...children.values()] }
        }
      }
      this.pages.set(parentId, value)
      this.pageErrors.delete(parentId)
      this.publish()
    } catch (error) {
      if (signal.aborted) return
      const failure = publicError(error)
      if (isRevoked(failure.code)) this.fail(failure)
      else if (failure.code === 'stale-epoch') { this.clearPages(); this.fail(failure); this.retry() }
      else { this.pageErrors.set(parentId, failure); this.publish() }
    }
  }

  private async readExtra<T extends RootVersion>(read: (rootId: string, signal: AbortSignal) => Promise<T>, external: AbortSignal): Promise<T | undefined> {
    const first = this.first, token = this.readToken
    if (!token || !first || this.value.status === 'stale' || external.aborted) return undefined
    const signal = AbortSignal.any([external, token.signal, this.epochReads.signal])
    try {
      const value = await read(first.rootId, signal)
      if (!signal.aborted && this.first && sameTree(this.first, value)) return value
      return undefined
    } catch (error) {
      if (signal.aborted) return undefined
      const failure = publicError(error)
      if (isRevoked(failure.code)) this.fail(failure)
      throw error
    }
  }

  /** Read the authorized decision queue without fetching the tree again. */
  readonly readQuestions = (signal: AbortSignal): Promise<CollabQuestions | undefined> =>
    this.readExtra((rootId, childSignal) => this.transport.questions({ viewerSessionId: this.viewer, rootId }, childSignal), signal)

  /** Read a visible node's details without touching other tree resources. */
  readonly readDetail = async (nodeId: string, signal: AbortSignal): Promise<CollabDetail | undefined> => {
    if (!this.value.snapshot || !Object.hasOwn(this.value.snapshot.nodes, nodeId)) return undefined
    const detail = await this.readExtra((rootId, childSignal) => this.transport.detail({ viewerSessionId: this.viewer, rootId, nodeId }, childSignal), signal)
    if (detail?.node.id !== nodeId) return undefined
    const { node } = detail, runtime = node.runtime
    if (node.backend.kind !== 'native' || !runtime?.actual || runtime.execution !== undefined) return detail
    const { actual, ...rest } = runtime
    return { ...detail, node: { ...node, runtime: { ...rest, prepared: rest.prepared ?? actual } } }
  }

  /** True while any visible view is following this source. */
  get active(): boolean { return this.listeners.size !== 0 }

  /** Stop requests and drop data when the owning service is removed. */
  dispose(): void {
    this.disposed = true
    this.closeFollow()
    this.clearPages()
    this.first = undefined
    this.retainedParents.clear()
    this.value = LOADING
    const listeners = [...this.listeners]
    this.listeners.clear()
    for (const listener of listeners) listener()
  }
}

function descriptorOf(value: CollabChildren): CollabParent {
  const { parentId, parentRevision, knownChildCount, childCount, hasChildren, hasMore, nextCursor } = value
  return { parentId, parentRevision, knownChildCount, childCount, hasChildren, hasMore, nextCursor }
}

/** A count's availability is independent of the tree's availability. */
export interface TreeBadgeRead {
  status: TreeRead['status']
  value?: CollabTreeBadge
  lastError?: TreeReadError
}

/** Reference-counted badge follow; a closed drawer never establishes a tree subscription. */
export class TreeBadgeSource {
  private readonly listeners = new Set<() => void>()
  private state: TreeBadgeRead = { status: 'loading' }
  private token?: object
  private release?: () => void
  private disposed = false

  constructor(private readonly follow: (accept: (value: CollabTreeBadge) => void, reject: (error: TreeReadError, revoke?: boolean) => void) => () => void,
    private readonly refresh?: () => void) {}

  /** Read the local count and its freshness without making a request. */
  readonly getSnapshot = (): TreeBadgeRead => this.state

  /** Start a count lease; release after the badge is hidden or replaced. */
  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {}
    const lease = () => listener()
    this.listeners.add(lease)
    if (this.listeners.size === 1) this.start()
    return () => { if (this.listeners.delete(lease) && !this.listeners.size) { this.close(); this.state = { status: 'loading' } } }
  }

  /** Restart only the badge stream for its current viewer. */
  readonly retry = (): void => {
    if (!this.active || this.state.lastError?.retryable === false) return
    if (this.refresh && this.token) this.refresh()
    else { this.close(); this.start() }
  }

  private start(): void {
    const token = this.token = {}
    const release = this.follow(value => {
      if (token !== this.token || (this.state.value?.epoch === value.epoch && this.state.value.revision > value.revision)) return
      this.publish({ status: coverage(value), value })
    }, (lastError, revoked = isRevoked(lastError.code)) => {
      if (token !== this.token) return
      if (revoked) this.close()
      const value = revoked ? undefined : this.state.value
      this.publish({ status: value ? 'stale' : 'error', value, lastError })
    })
    if (token === this.token) this.release = release
    else release()
  }

  private publish(state: TreeBadgeRead): void {
    this.state = state
    for (const listener of this.listeners) listener()
  }

  private close(): void {
    this.token = undefined
    const release = this.release
    this.release = undefined
    release?.()
  }

  /** Whether a visible consumer owns a lease. */
  get active(): boolean { return !!this.listeners.size }

  /** Stop updates and clear cached counts when the client plugin unloads. */
  dispose(): void {
    this.disposed = true
    this.close()
    const listeners = [...this.listeners]
    this.listeners.clear()
    this.state = { status: 'loading' }
    for (const listener of listeners) listener()
  }
}
