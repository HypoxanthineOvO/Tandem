/** Context-owned browser service consumed by Better Sidebar; one poll per visible source. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ClientConnectionRpc, ConnectionGenerationState, ConnectionRpcFailure } from '@deepseek-ai/dsh-client-connection/client'
import type { CollabSnapshot, CollabDataSource, CollabActions, CollabActionResult, HypoCollaborationService, CollabBadgeSnapshot, CollabBadgeSource, CollabDetailLease, CollabSourceFreshness } from '../collab-snapshot.ts'
import { applyDelta, type CollabDelta } from '../snapshot-delta.ts'
import { object } from '../util.ts'
import { TreeBadgeSource, TreeSource, type TreeTransport } from './tree-source.ts'
import { followTreeResource, type TreeStateStore } from './tree-follow.ts'

class CollabRpcError extends Error {
  readonly code: string
  readonly retryable: boolean
  constructor(failure: ConnectionRpcFailure) {
    super(failure.message)
    this.code = failure.code
    // A Host still starting refused before dispatch; polling resumes like after a lost connection.
    this.retryable = failure.code === 'gateway/starting' || object(failure.details).retryable === true
  }
}

type SnapshotListener = { accept: (snapshot: CollabSnapshot) => void; reject?: (error: unknown) => void }
interface Workspace { openSession?(target: string | { parentSessionId: string; childSessionId: string; mode: 'one-shot' | 'continuable' | 'unknown' }): Promise<unknown> | unknown }
function disconnected(): CollabRpcError {
  return new CollabRpcError({ code: 'collab-disconnected', message: 'Connection to the host was lost.', details: { retryable: true } })
}

class Source implements CollabDataSource {
  readonly details = new Map<string, number>()
  private readonly listeners = new Set<SnapshotListener>()
  private timer?: ReturnType<typeof setTimeout>
  private pending?: { promise: Promise<CollabSnapshot>; controller: AbortController }
  private generation?: number
  private connected = true
  private readEpoch = 0
  private lastSuccessAt?: number
  private failures = 0
  /** Consecutive successful reads whose revision did not move (spec 03 §8.3 backoff). */
  private unchanged = 0
  private startingOnly = false
  private autoRetry = true
  latest?: CollabSnapshot
  constructor(private readonly service: CollaborationClient, readonly id: string) {}
  /**
   * The next visible-poll delay. TODO(backend-06): the tree push replaces this
   * poll. Until then the poll is bounded: base interval, ×2 after every three
   * unchanged reads, exponential after failures, capped at `maxPollMs`. A Host
   * still starting is not a failure (H-10) and keeps the base interval.
   */
  nextDelay(): number {
    const base = this.service.pollMs
    const steps = this.failures === 0 ? Math.floor(this.unchanged / 3) : this.startingOnly ? 0 : this.failures
    return Math.min(this.service.maxPollMs, base * 2 ** Math.min(steps, 16))
  }
  freshness(): CollabSourceFreshness {
    return { ...(this.lastSuccessAt === undefined ? {} : { lastSuccessAt: this.lastSuccessAt }), ...(this.generation === undefined ? {} : { generation: this.generation }), failures: this.failures, pollMs: this.service.pollMs }
  }
  getSnapshot(): Promise<CollabSnapshot> {
    if (this.pending) return this.pending.promise
    if (!this.connected) return Promise.reject(disconnected())
    // Every request owns a deadline: a stuck transport aborts, frees the shared slot and counts as a failure instead of freezing the source on old data.
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), this.service.requestTimeoutMs)
    const promise = this.readSnapshot(controller.signal)
      .then(snapshot => {
        controller.signal.throwIfAborted()
        this.unchanged = this.latest !== undefined && snapshot.revision === this.latest.revision ? this.unchanged + 1 : 0
        if (!this.latest || snapshot.revision >= this.latest.revision) this.latest = snapshot
        this.failures = 0; this.startingOnly = false; this.lastSuccessAt = Date.now()
        this.autoRetry = true
        return this.latest
      })
      .catch(error => {
        if (this.pending?.controller !== controller) throw controller.signal.reason ?? error
        this.failures++
        this.startingOnly = error instanceof CollabRpcError && error.code === 'gateway/starting'
        // The native RPC carrier throws an untyped Error for non-2xx responses,
        // including sign-in/permission failures. Let the user retry those explicitly.
        this.autoRetry = error instanceof CollabRpcError ? error.retryable : error instanceof TypeError || error instanceof DOMException
        if (!this.autoRetry) this.stop()
        throw error
      })
      .finally(() => {
        clearTimeout(deadline)
        if (this.pending?.controller !== controller) return
        this.pending = undefined
        this.schedule()
      })
    this.pending = { promise, controller }
    return promise
  }
  private async readSnapshot(signal: AbortSignal): Promise<CollabSnapshot> {
    const payload = { sessionId: this.id, detailIds: [...this.details.keys()] }
    const baseline = this.latest
    const read = (afterRevision?: number) => this.service.call<CollabSnapshot | CollabDelta>('snapshot', { ...payload, ...(afterRevision === undefined ? {} : { afterRevision }) }, signal)
    let reply = await read(baseline?.revision)
    signal.throwIfAborted()
    if (baseline && 'baseRevision' in reply) {
      try { return applyDelta(baseline, reply) } catch (_error) {
        this.latest = undefined
        reply = await read()
      }
    }
    if ('baseRevision' in reply || reply.currentSessionId !== this.id) throw new TypeError('Invalid collaboration snapshot baseline')
    return reply
  }
  subscribe(listener: (snapshot: CollabSnapshot) => void, onError?: (error: unknown) => void): () => void {
    const subscription: SnapshotListener = { accept: listener, reject: onError }
    this.listeners.add(subscription)
    if (this.listeners.size === 1) this.schedule()
    return () => {
      this.listeners.delete(subscription)
      if (this.listeners.size) return
      this.stop()
      if (!this.details.size) this.cancelRead(new DOMException('Snapshot reader closed', 'AbortError'))
    }
  }
  private schedule(): void {
    if (!this.connected || !this.autoRetry || this.timer || !this.listeners.size || typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.listeners.size) return
      this.refreshSubscribers()
    }, this.nextDelay())
  }
  private refreshSubscribers(): void {
    const epoch = this.readEpoch
    void this.getSnapshot().then(
      snapshot => { if (epoch === this.readEpoch) for (const listener of this.listeners) listener.accept(snapshot) },
      error => { if (epoch === this.readEpoch) for (const listener of this.listeners) listener.reject?.(error) },
    )
  }
  private cancelRead(reason: Error): void {
    this.readEpoch++
    const request = this.pending
    this.pending = undefined
    request?.controller.abort(reason)
  }
  changeGeneration(generation: number | undefined): void {
    this.connected = generation !== undefined
    if (generation !== undefined) this.generation = generation
    this.stop()
    const error = disconnected()
    this.cancelRead(error)
    this.latest = undefined
    this.autoRetry = true
    if (!this.connected) {
      for (const listener of this.listeners) listener.reject?.(error)
    } else if (this.listeners.size && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
      this.refreshSubscribers()
    }
  }
  acquireDetail(id: string): CollabDetailLease {
    if (this.details.size >= 128 && !this.details.has(id)) throw new Error('Too many open node details')
    this.details.set(id, (this.details.get(id) ?? 0) + 1)
    let held = true
    const release = () => {
      if (!held) return
      held = false
      const count = this.details.get(id) ?? 0
      if (count <= 1) this.details.delete(id); else this.details.set(id, count - 1)
    }
    const ready = (async () => {
      // A prior failed poll must not poison a new consumer's explicit retry.
      try { await this.pending?.promise } catch (_error) { /* The new request below retries the current detail set. */ }
      if (!held) return { ok: false }
      const epoch = this.readEpoch
      const snapshot = await this.getSnapshot()
      if (epoch === this.readEpoch) for (const listener of this.listeners) listener.accept(snapshot)
      return { ok: true }
    })()
    return { ready, release }
  }
  refreshVisibility(): void {
    this.stop()
    if (document.visibilityState === 'hidden') { this.cancelRead(new DOMException('Snapshot document hidden', 'AbortError')); return }
    // Back in the foreground: refresh once now, then resume the base interval.
    this.unchanged = 0
    if (this.listeners.size && this.connected && this.autoRetry) this.refreshSubscribers()
    else this.schedule()
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined }
  dispose(): void {
    this.listeners.clear(); this.stop()
    this.cancelRead(new DOMException('Snapshot source disposed', 'AbortError'))
  }
  get active(): boolean { return this.listeners.size > 0 || this.pending !== undefined || this.details.size > 0 }
}
class BadgeSource implements CollabBadgeSource {
  private listeners = new Set<(snapshot: CollabBadgeSnapshot) => void>()
  private timer?: ReturnType<typeof setTimeout>
  private pending?: Promise<CollabBadgeSnapshot>
  private lastSuccessAt?: number
  private failures = 0
  constructor(private service: CollaborationClient, private id: string) {}
  freshness(): CollabSourceFreshness { return { ...(this.lastSuccessAt === undefined ? {} : { lastSuccessAt: this.lastSuccessAt }), failures: this.failures } }
  getSnapshot(): Promise<CollabBadgeSnapshot> {
    if (this.pending) return this.pending
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), this.service.requestTimeoutMs)
    return this.pending = this.service.call<CollabBadgeSnapshot>('badge', { sessionId: this.id }, controller.signal)
      .then(value => { this.failures = 0; this.lastSuccessAt = Date.now(); return value }, error => { this.failures++; throw error })
      .finally(() => { clearTimeout(deadline); this.pending = undefined })
  }
  subscribe(listener: (snapshot: CollabBadgeSnapshot) => void): () => void {
    this.listeners.add(listener); this.schedule()
    return () => { this.listeners.delete(listener); if (!this.listeners.size) this.stop() }
  }
  private schedule(): void {
    if (this.timer || !this.listeners.size || typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.getSnapshot().then(value => { for (const listener of this.listeners) listener(value) }, () => { /* Keep the last counts until a successful refresh. */ }).finally(() => this.schedule())
    }, this.service.pollMs)
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined }
  refreshVisibility(): void { this.stop(); this.schedule() }
  dispose(): void { this.listeners.clear(); this.stop() }
  get active(): boolean { return this.listeners.size > 0 || !!this.pending }
}
export class CollaborationClient extends Service implements HypoCollaborationService {
  private readonly sources = new Map<string, Source>()
  private readonly badges = new Map<string, BadgeSource>()
  private readonly trees = new Map<string, TreeSource>()
  private readonly treeBadges = new Map<string, TreeBadgeSource>()
  private stateStore?: TreeStateStore
  private generation?: number
  private followsGeneration = false
  private legacyConfigRequested = false
  /** Base visible-poll interval of the transitional legacy path; the Host `config` may raise it, never below {@link minPollMs}. */
  pollMs = 10_000
  /** Floor for the Host-provided interval (spec 03 §8.3: status polling ≥ 10 s). */
  minPollMs = 10_000
  /** Backoff ceiling (spec 03 §8.3: 5 minutes). */
  maxPollMs = 300_000
  /** Per-request deadline: a pending HTTP call never blocks the next visible poll beyond a few poll intervals. */
  get requestTimeoutMs(): number { return Math.max(this.pollMs * 3, 10_000) }
  constructor(ctx: Context) {
    super(ctx, 'hypoCollaboration')
    ctx.effect(() => {
      const { generation } = ctx.get('connection') as { generation?: ConnectionGenerationState }
      if (!generation) return () => {}
      const sync = () => {
        this.followsGeneration = true
        this.generation = generation.getSnapshot()?.id
        for (const source of this.sources.values()) source.changeGeneration(this.generation)
      }
      if (generation.getSnapshot()) sync()
      return generation.subscribe(sync)
    }, 'hypo-collab: connection generation')
    ctx.effect(() => {
      if (typeof document === 'undefined') return () => {}
      const sync = () => { for (const source of [...this.sources.values(), ...this.badges.values()]) source.refreshVisibility() }
      document.addEventListener('visibilitychange', sync)
      return () => document.removeEventListener('visibilitychange', sync)
    }, 'hypo-collab: page visibility')
    ctx.inject(['hostStateStore'], scope => {
      const store: TreeStateStore = scope.hostStateStore
      scope.effect(() => {
        this.stateStore = store
        return () => { this.stateStore = undefined; this.resetScopedSources() }
      }, 'hypo-collab: shared state owner')
    })
    ctx.effect(() => () => {
      for (const source of [...this.sources.values(), ...this.badges.values()]) source.dispose()
      this.sources.clear(); this.badges.clear(); this.resetScopedSources()
    }, 'hypo-collab: browser sources')
  }
  private loadLegacyConfig(): void {
    if (this.legacyConfigRequested) return
    this.legacyConfigRequested = true
    void this.call<{ pollMs: number }>('config', {}).then(config => { if (Number.isSafeInteger(config.pollMs) && config.pollMs >= 1000) this.pollMs = Math.max(this.minPollMs, config.pollMs) }, () => { /* Host can be absent during HMR; source calls expose real failures. */ })
  }
  async call<T>(method: string, payload: unknown, signal?: AbortSignal): Promise<T> {
    const rpc = (this.ctx.get('connection') as { rpc: ClientConnectionRpc }).rpc
    const reply = await rpc.call('/api', `collab.${method}`, payload, signal)
    if (!reply.ok) throw new CollabRpcError(reply.error)
    return reply.value as T
  }
  source(sessionId: string): CollabDataSource {
    this.loadLegacyConfig()
    let source = this.sources.get(sessionId)
    if (!source) {
      // Inactive keys only are evicted; mounted visible consumers never lose their source.
      for (const [key, value] of this.sources) { if (this.sources.size < 128) break; if (!value.active) { value.dispose(); this.sources.delete(key) } }
      source = new Source(this, sessionId)
      if (this.followsGeneration) source.changeGeneration(this.generation)
      this.sources.set(sessionId, source)
    }
    return source
  }
  badgeSource(sessionId: string): CollabBadgeSource {
    this.loadLegacyConfig()
    let source = this.badges.get(sessionId)
    if (!source) {
      for (const [id, value] of this.badges) { if (this.badges.size < 128) break; if (!value.active) { value.dispose(); this.badges.delete(id) } }
      source = new BadgeSource(this, sessionId); this.badges.set(sessionId, source)
    }
    return source
  }
  private resetScopedSources(): void {
    for (const source of [...this.trees.values(), ...this.treeBadges.values()]) source.dispose()
    this.trees.clear(); this.treeBadges.clear()
  }
  private scopedSource<T extends { active: boolean; dispose(): void }>(cache: Map<string, T>, viewer: string, create: () => T): T | undefined {
    const source = cache.get(viewer)
    if (source) return source
    if (cache.size >= 128) {
      const idle = [...cache].find(([, value]) => !value.active)
      if (!idle) return undefined
      idle[1].dispose(); cache.delete(idle[0])
    }
    const next = create()
    cache.set(viewer, next)
    return next
  }
  /** Scoped, no-poll tree source; available when the shared state owner is mounted. */
  treeSource(viewerSessionId: string): TreeSource | undefined {
    const store = this.stateStore
    if (!store) return undefined
    const key = { kind: 'collab.first', scope: viewerSessionId }
    const transport: TreeTransport = {
      follow: (_viewer, accept, reject) => followTreeResource(store, key, accept, reject),
      retry: () => store.retry(key),
      children: (input, signal) => this.call('children', input, AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)])),
      detail: (input, signal) => this.call('detail', input, AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)])),
      questions: (input, signal) => this.call('questions', input, AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)])),
    }
    return this.scopedSource(this.trees, viewerSessionId, () => new TreeSource(viewerSessionId, transport))
  }
  /** Scoped counts follow separately, including while the drawer is closed. */
  treeBadgeSource(viewerSessionId: string): TreeBadgeSource | undefined {
    const store = this.stateStore
    if (!store) return undefined
    const key = { kind: 'collab.badge', scope: viewerSessionId }
    return this.scopedSource(this.treeBadges, viewerSessionId, () => new TreeBadgeSource((accept, reject) => followTreeResource(store, key, accept, reject), () => store.retry(key)))
  }
  /** Actions sharing the scoped reader's address; navigation cannot invoke legacy snapshot. */
  treeActions(sessionId: string): CollabActions {
    const { acquireDetail: _compat, ...actions } = this.actions(sessionId)
    return { ...actions, openSession: async nodeId => {
      const workspace = this.ctx.get('uiWorkspace') as Workspace | undefined
      const read = this.treeSource(sessionId)?.getSnapshot()
      const nodes = read?.snapshot?.nodes
      const node = read?.status !== 'stale' && nodes && Object.hasOwn(nodes, nodeId) ? nodes[nodeId] : undefined
      if (!node?.capabilities.open || !workspace?.openSession) return { ok: false }
      await workspace.openSession(node.childAddress ?? node.id)
      return { ok: true }
    } }
  }
  actions(sessionId: string): CollabActions {
    const action = (method: string, targetId: string, payload: Record<string, unknown> = {}) => this.call<CollabActionResult>(method, { ...payload, sessionId, targetId })
    return {
      acquireDetail: id => (this.source(sessionId) as Source).acquireDetail(id),
      openSession: async nodeId => {
        const workspace = this.ctx.get('uiWorkspace') as Workspace | undefined
        // Navigation uses the same already-displayed address; opening a card or
        // conversation must not wait for another full-tree cold-session scan.
        const snapshot = this.sources.get(sessionId)?.latest ?? await this.source(sessionId).getSnapshot()
        const node = snapshot.nodes[nodeId]
        if (!node) return { ok: false, message: '会话不在当前树中' }
        if (!workspace?.openSession) return { ok: false, message: '当前界面没有会话导航服务' }
        await workspace.openSession(node.childAddress ?? nodeId)
        return { ok: true }
      },
      sendMessage: (nodeId, text) => action('sendMessage', nodeId, { text }),
      stop: nodeId => action('interrupt', nodeId),
      answerQuestions: batch => action('answerQuestion', batch.sessionId, { callId: batch.callId, answers: batch.answers, expectedRevision: batch.expectedRevision }),
      stageAnswer: input => {
        if (input.sessionId !== sessionId) return Promise.resolve({ ok: false, message: '暂存会话与当前查看会话不一致' })
        return action('stageAnswer', input.targetId, { callId: input.callId, questionId: input.questionId, selected: input.selected, ...(input.custom !== undefined ? { custom: input.custom } : {}), ...(input.skipped !== undefined ? { skipped: input.skipped } : {}), expectedRevision: input.expectedRevision })
      },
    }
  }
}
export const name = 'hypo-collaboration-client'
export const inject = ['connection']
export function apply(ctx: Context): void { ctx.plugin(CollaborationClient) }
