/** Scoped collaboration reads and projection updates. Canonical Session data remains authoritative. */
import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { setImmediate as yieldNow } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { Session, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { isExternalTurnEventType, type SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent'
import type { TaskFiles } from './task-files.ts'
import type { CollabNode, CollabQuestion } from './collab-snapshot.ts'
import { position, delegationParent } from './authority.ts'
import { mapQuestions } from './questions.ts'
import { foldNode } from './snapshot.ts'
import { setIdleWait } from './task-facts.ts'
import { factEvents } from './fact-events.ts'
import { externalNode } from './external-status.ts'
import { TreeIndex, type IndexedNode, type IndexedPage, type IndexedRecord, type TreeCommit } from './tree-index.ts'
import { TreeBuildQueue } from './tree-queue.ts'
import { CollabReadError, type CollabFirst, type CollabParent, type CollabChildren, type CollabChildrenInput, type CollabTarget, type CollabDetail, type CollabDetailInput, type CollabTreeBadge, type CollabQuestions, type TreeReadState } from './tree-wire.ts'
import { object } from './util.ts'
import { isWorkloadMilestone, staleWorkload, workloadFields, WorkloadStore, type WorkloadMeasurement } from './workload.ts'

interface Metadata { header: SessionHeader; sourceStamp?: string }
interface Source { session: Session; entries?: readonly SubagentCatalogEntry[]; sourceStamp?: string }
interface Scope { root: SessionId; viewer: SessionId; metadata: Metadata; target: Metadata }
const pageSize = 100
const maximumPageSize = 200
const firstPageSize = 64
// Leave 16 KiB of the HostState frame for fixed fields, resource scope and the signed cursor.
const pageRowBytes = 112 * 1024
const maxRowBytes = pageRowBytes / 2
/** Cold rows hydrated per read; each commit republishes the head and schedules the next batch. */
const hydrateBatch = 20
// States folded only from persisted facts; a waiting question survives the Agent leaving memory.
const settledStates: ReadonlySet<CollabNode['state']> = new Set(['idle', 'done', 'error', 'cancelled', 'asking-parent', 'waiting-user'])
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/

/** Validate all collaboration identifiers at wire and state-stream boundaries. */
export function isTreeId(value: unknown): value is string { return typeof value === 'string' && sessionPattern.test(value) }

function viewerNode(node: CollabNode, viewer: string): CollabNode {
  return { ...node, current: node.id === viewer, capabilities: { ...node.capabilities,
    interrupt: node.parentId === viewer && node.state === 'running' } }
}

function omitEmptyWorkload(node: CollabNode): CollabNode {
  const { workload } = node
  // Empty samples add no measurement; the label still distinguishes unknown from not started.
  return workload && (workload.steps ?? 0) === 0 && (workload.compactions ?? 0) === 0
    && workload.context === null && workload.elapsedMs === null ? { ...node, workload: undefined } : node
}

function light(node: CollabNode): CollabNode {
  const { id, parentId, kind, label, role, state, backend, startedAt, endedAt, lastActivityAt, childAddress, capabilities } = node
  const execution = node.runtime?.execution
  // `prepared` and the latest attempt's phase let a summary row say "preparing" / "dispatched" before any model evidence.
  const runtime = node.runtime && { sessionId: id, history: [],
    ...(node.runtime.observedModel ? { observedModel: node.runtime.observedModel } : {}),
    ...(node.runtime.nextModel ? { nextModel: node.runtime.nextModel } : {}),
    ...(backend.kind === 'native' && node.runtime.prepared ? { prepared: node.runtime.prepared } : {}),
    ...(backend.kind === 'native' && execution ? { execution: { attemptId: execution.attemptId, phase: execution.phase, route: execution.route, dispatched: execution.dispatched,
      ...(execution.actual ? { actual: execution.actual } : {}), ...(execution.outcome ? { outcome: execution.outcome } : {}) } } : {}),
    ...(backend.kind === 'external' && node.runtime.actual ? { actual: node.runtime.actual } : {}),
    ...(backend.kind === 'external' && node.runtime.assigned ? { assigned: node.runtime.assigned } : {}),
    ...(backend.kind === 'external' && node.runtime.configured ? { configured: node.runtime.configured } : {}) }
  const lastAction = node.lastAction
    ? {
      at: node.lastAction.at,
      kind: node.lastAction.kind,
      text: node.lastAction.text.length > 120 ? `${node.lastAction.text.slice(0, 119).trimEnd()}…` : node.lastAction.text,
    }
    : undefined
  return { id, parentId, kind, label, role, state, backend, startedAt, endedAt, lastActivityAt, childAddress,
    ...(runtime ? { runtime } : {}),
    ...(backend.kind === 'external' && node.external ? { external: node.external } : {}),
    ...(node.workload ? { workload: node.workload } : {}),
    ...(lastAction ? { lastAction } : {}),
    capabilities: { ...capabilities, interrupt: false }, activity: [], detailLevel: node.detailLevel === 'unknown' ? 'unknown' : 'summary' }
}

function metadataNode(header: SessionHeader, entry?: SubagentCatalogEntry): CollabNode {
  const id = header.id, parentId = delegationParent(header)
  return { id, parentId, kind: position(header), label: entry?.label ?? (parentId ? id : 'Main'), state: 'unknown',
    backend: { kind: 'native' }, capabilities: { open: true, send: false, interrupt: false }, activity: [], startedAt: header.createdAt,
    detailLevel: 'unknown', ...(parentId && entry?.mode !== 'external' ? { childAddress: { parentSessionId: parentId, childSessionId: id, mode: entry?.mode ?? 'unknown' } } : {}) }
}

function questionFacts(questions: readonly CollabQuestion[]) {
  const pending = questions.filter(q => ['open', 'continued', 'partial'].includes(q.status)).length
  return { pending, questions: questions.length ? createHash('sha256').update(JSON.stringify(questions.map(q => [q.id, q.revision, q.status]))).digest('hex') : undefined }
}

/** Owns parent-scoped builds and the derived index; never resumes an Agent. */
export class TreeOwner {
  private readonly index: TreeIndex
  private readonly workload: WorkloadStore
  private readonly queue: TreeBuildQueue
  private readonly listeners = new Set<(commit: TreeCommit) => void>()
  private readonly dirty = new Map<SessionId, { session: Session; catalog: boolean; detail: boolean }>()
  private readonly retryAfter = new Map<string, number>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly details = new Map<string, { epoch: string; revision: number; expires: number; node: CollabNode }>()
  private readonly cursorKey = randomBytes(32)
  private readonly lifetime = new AbortController()
  private readonly failures = new Set<string>()
  private readonly wanted = new Set<string>()
  private readonly rescans = new Set<string>()
  private readonly lastFirst = new Map<string, CollabFirst>()
  private readonly lastBadge = new Map<string, { identity: number; value: CollabTreeBadge }>()
  private drain?: Promise<void>

  constructor(private readonly ctx: Context, private readonly options: { dataDir: string; coldIndexSize?: number; treeColdConcurrency?: number; treeColdPerRoot?: number; treeRetryMs?: number; treeDetailCacheMs?: number; treeReadDeadlineMs?: number; treeBuildDeadlineMs?: number }, private readonly tasks: TaskFiles, private readonly now: () => number) {
    this.index = new TreeIndex(options.dataDir, code => ctx.logger.warn(code))
    this.workload = new WorkloadStore(now, options.coldIndexSize ?? 4096)
    const max = options.treeColdConcurrency ?? 4
    this.queue = new TreeBuildQueue(max, Math.min(max, options.treeColdPerRoot ?? 2), options.coldIndexSize ?? 4096, {
      deadlineMs: options.treeReadDeadlineMs ?? 10000, buildMs: options.treeBuildDeadlineMs ?? 30000,
      timing: sample => ctx.logger.debug('collab-build rootKey=%s parentKey=%s queueMs=%s executeMs=%s joined=%s result=%s',
        this.traceKey(sample.rootId), this.traceKey(sample.parentId), sample.queueMs.toFixed(2), sample.executeMs.toFixed(2), sample.joined, sample.result),
    })
  }

  private traceKey(id: string) { return createHmac('sha256', this.cursorKey).update(id).digest('hex').slice(0, 12) }

  async withDeadline<T>(signal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    const timeout = new AbortController()
    const scoped = AbortSignal.any([timeout.signal, this.lifetime.signal, ...(signal ? [signal] : [])])
    scoped.throwIfAborted()
    const timer = setTimeout(() => timeout.abort(new CollabReadError('collab-timeout')), this.options.treeReadDeadlineMs ?? 10000)
    let stop = () => {}
    const cancelled = new Promise<never>((_resolve, reject) => {
      const abort = () => reject(scoped.reason)
      stop = () => scoped.removeEventListener('abort', abort)
      scoped.addEventListener('abort', abort, { once: true })
    })
    try { return await Promise.race([cancelled, read(scoped)]) }
    finally { clearTimeout(timer); stop() }
  }

  sharedSnapshot<T>(rootId: SessionId, signal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>) {
    return this.queue.request({ rootId, parentId: 'legacy-snapshot', priority: 'foreground', signal }, read)
  }

  onCommit(listener: (commit: TreeCommit) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private emit(commit?: TreeCommit) {
    if (!commit) return
    for (const listener of this.listeners) {
      try { listener(commit) }
      catch (error) { this.ctx.logger.warn('collab-tree-listener-failed: %s', error instanceof Error ? error.name : 'unknown') }
    }
  }

  private async metadata(id: SessionId, signal?: AbortSignal): Promise<Metadata | undefined> {
    signal?.throwIfAborted()
    const live = this.ctx.sessions.get(id)
    if (live) return { header: live.header }
    const store = this.ctx.get('sessionPersistence')
    if (!store) return undefined
    // CORE-007 is optional on non-JSONL providers. Never persist their instance-local revision as a witness.
    const locator: typeof store & { locateRead?(id: SessionId, options: { signal?: AbortSignal }): Promise<{ snapshot: { header: SessionHeader }; sourceStamp: string } | undefined> } = store
    const ticket = await locator.locateRead?.(id, { signal })
    signal?.throwIfAborted()
    if (ticket) return { header: ticket.snapshot.header, sourceStamp: ticket.sourceStamp }
    const stored = await store.stat(id, { signal })
    signal?.throwIfAborted()
    return stored ? { header: stored.header } : undefined
  }

  private async scope(viewerSessionId: string, signal?: AbortSignal): Promise<Scope> {
    if (!isTreeId(viewerSessionId)) throw new CollabReadError('collab-invalid-request')
    const viewer = SessionId(viewerSessionId), seen = new Set<string>()
    const archived = this.ctx.get('workspaceRegistry')?.archivedSessionIds
    let cursor = viewer, target: Metadata | undefined
    for (;;) {
      if (seen.has(cursor) || seen.size > 64 || archived?.includes(cursor)) {
        throw new CollabReadError('collab-forbidden')
      }
      seen.add(cursor)
      let metadata: Metadata | undefined
      try { metadata = await this.metadata(cursor, signal) }
      catch (error) { signal?.throwIfAborted(); throw new CollabReadError('collab-read-failed', { cause: error }) }
      signal?.throwIfAborted()
      if (!metadata || metadata.header.id !== cursor) throw new CollabReadError('collab-not-found')
      target ??= metadata
      const parent = delegationParent(metadata.header)
      if (!parent) {
        if (this.ctx.get('workspaceRegistry')?.archivedSessionIds.some(id => seen.has(id))) throw new CollabReadError('collab-forbidden')
        return { root: cursor, viewer, metadata, target }
      }
      cursor = parent
    }
  }
  async viewerRoot(viewer: string, signal?: AbortSignal): Promise<string> { return (await this.scope(viewer, signal)).root }

  private checkTarget(input: CollabTarget, root: string) {
    if (!isTreeId(input.rootId) || !isTreeId(input.viewerSessionId)) throw new CollabReadError('collab-invalid-request')
    if (input.rootId !== root) throw new CollabReadError('collab-forbidden')
  }
  async authorized(input: CollabTarget, id: string, signal?: AbortSignal) {
    if (!isTreeId(id)) throw new CollabReadError('collab-invalid-request')
    const { root } = await this.scope(input.viewerSessionId, signal)
    this.checkTarget(input, root)
    if (id === root) return true
    const indexed = this.index.node(root, id)
    if (indexed?.node.backend.kind === 'external') {
      const parentId = indexed.node.parentId
      if (!parentId) return false
      // An indexed external ID is not a native session authorization. Confirm the direct owner and catalog edge.
      if ((await this.scope(parentId, signal)).root !== root) return false
      const live = this.ctx.sessions.get(SessionId(parentId))
      const version = this.index.node(root, parentId)
      if (live) return this.catalog(live)?.some(e => e.id === id && e.mode === 'external') ?? false
      const metadata = await this.metadata(SessionId(parentId), signal)
      return metadata?.sourceStamp !== undefined && metadata.sourceStamp === version?.sourceStamp
    }
    const lineage = await this.scope(id, signal)
    return lineage.root === root && !!indexed && indexed.identity === lineage.target.header.createdAt && indexed.node.parentId === delegationParent(lineage.target.header)
  }

  async parentEpoch(input: CollabTarget, parentId: string, signal?: AbortSignal) {
    if (!await this.authorized(input, parentId, signal)) throw new CollabReadError('collab-forbidden')
    const epoch = this.index.root(input.rootId)?.epoch
    if (!epoch) throw new CollabReadError('stale-epoch')
    return epoch
  }

  private catalog(session: Session) { return this.ctx.get('sessionProjections')?.snapshot(session, ['subagentCatalog']).values.subagentCatalog }
  private async source(id: SessionId, signal: AbortSignal, located?: Metadata): Promise<Source> {
    signal.throwIfAborted()
    const live = this.ctx.sessions.get(id)
    if (live) return { session: live, entries: this.catalog(live) }
    const started = performance.now()
    const witness = located ?? await this.metadata(id, signal)
    this.ctx.logger.debug('collab-source sessionKey=%s locateMs=%s', this.traceKey(id), (performance.now() - started).toFixed(2))
    if (!witness) throw new CollabReadError('collab-not-found')
    const before = performance.now()
    using observation = await this.ctx.sessionQuery.observeSession(id, { signal })
    signal.throwIfAborted()
    this.ctx.logger.debug('collab-source sessionKey=%s coldReadMs=%s', this.traceKey(id), (performance.now() - before).toFixed(2))
    const session = Session.fromRestore(id, observation.events, observation.header, observation.inheritedEventCount, 'shared-frozen')
    const checked = witness.sourceStamp && (await this.metadata(id, signal))?.sourceStamp === witness.sourceStamp
    return { session, entries: observation.projections?.values.subagentCatalog, sourceStamp: checked ? witness.sourceStamp : undefined }
  }

  /** @param id - caller-authorized native node. @param createdAt - verified incarnation for a cold lookup. @returns the published sample without loading a Session. */
  readWorkload(id: SessionId, createdAt?: number) {
    const session = this.ctx.sessions.get(id)
    if (session && (createdAt === undefined || session.header.createdAt === createdAt)) return this.workload.readResident(session)
    return this.workload.readCold(id, createdAt)
  }

  /** @param session - resident owner. @param measurement - meter result already produced by a Host consumer. */
  recordWorkloadContext(session: Session, measurement: WorkloadMeasurement): void {
    if (this.lifetime.signal.aborted || this.ctx.sessions.get(session.id) !== session) return
    if (this.workload.recordContext(session, measurement)) this.mark(session)
  }

  private fold(source: Source, root: SessionId, parent?: Source, row?: SubagentCatalogEntry, coldAgent?: 'idle'): CollabNode {
    const session = source.session, parentSession = parent?.session
    const task = this.tasks.card(session), parentTask = parentSession && this.tasks.observed(parentSession)
    const subtask = parentTask?.fields.rootSessionId === root && !parentTask.stale && parentTask.validation === undefined
      ? parentTask.fields.subtasks.find(child => child.childId === session.id) : undefined
    const started = performance.now()
    const node = foldNode({ header: session.header, events: session.snapshotEvents(session.inheritedEventCount), viewer: '',
      questions: mapQuestions(this.ctx.userQuestions.query(session)), parentEvents: parentSession && factEvents(parentSession.snapshotEvents(parentSession.inheritedEventCount)),
      parentAcceptance: subtask && parentTask ? { status: subtask.status, revision: parentTask.revision } : undefined,
      agentStatus: this.ctx.agents.get(session.id)?.status ?? coldAgent, ...(row ? { mode: row.mode, label: row.label } : {}), ...(task ? { task } : {}) })
    Object.assign(node, workloadFields(this.readWorkload(session.id, session.header.createdAt)))
    if (this.ctx.get('jobs')?.list(session.id).some(job => job.owner === session.id && ['running', 'stopping'].includes(job.status))) setIdleWait(node, 'background', 'jobs')
    this.ctx.logger.debug('collab-source sessionKey=%s foldMs=%s', this.traceKey(session.id), (performance.now() - started).toFixed(2))
    return node
  }
  private record(source: Source, root: SessionId, parent?: Source, row?: SubagentCatalogEntry, coldAgent?: 'idle'): IndexedNode {
    return { identity: source.session.header.createdAt, node: light(this.fold(source, root, parent, row, coldAgent)), sourceStamp: source.sourceStamp,
      ...questionFacts(mapQuestions(this.ctx.userQuestions.query(source.session))) }
  }
  private external(root: string, parent: Source, row: SubagentCatalogEntry): IndexedNode {
    const session = parent.session
    const node = externalNode({ ...row, parentId: session.id }, session.snapshotEvents(session.inheritedEventCount), '', { rootOnline: !!this.ctx.agents.get(SessionId(root)), processStartedAt: Date.now() - process.uptime() * 1000 })
    return { identity: row.createdAt, node: light(node), pending: 0 }
  }

  private putRoot(scope: Scope) {
    const { root, metadata } = scope, previous = this.index.node(root, root)
    const live = this.ctx.sessions.get(root)
    if (live && (!previous || previous.identity !== metadata.header.createdAt || !this.index.fresh(previous.process))) {
      this.emit(this.index.write(root, [this.record({ session: live, entries: this.catalog(live) }, root)], this.now()))
    } else if (!previous || previous.identity !== metadata.header.createdAt) {
      this.emit(this.index.write(root, [{ node: metadataNode(metadata.header), identity: metadata.header.createdAt, sourceStamp: metadata.sourceStamp, pending: 0 }], this.now()))
    }
  }

  private refresh(scope: Scope, parentId: string, priority: 'foreground' | 'background', signal?: AbortSignal) {
    const { root } = scope, key = JSON.stringify([root, parentId])
    if ((this.retryAfter.get(key) ?? 0) > this.now()) return
    if (this.wanted.has(key)) return
    this.wanted.add(key)
    let stage: 'scope' | 'parent-source' | 'parent-fold' | 'child-metadata' | 'commit' = 'scope'
    const pending = this.queue.request({ rootId: root, parentId, priority, signal, retain: true }, async buildSignal => {
      await yieldNow(undefined, { signal: buildSignal })
      const id = SessionId(parentId)
      const currentRoot = await this.scope(parentId, buildSignal)
      if (currentRoot.root !== root) throw new CollabReadError('collab-forbidden')
      stage = 'parent-source'
      const observed = await this.source(id, buildSignal, currentRoot.target)
      stage = 'parent-fold'
      const parentIdForNode = delegationParent(observed.session.header)
      const liveParent = parentIdForNode && this.ctx.sessions.get(parentIdForNode)
      const expected = new Set<string>(), leafIds = new Set<string>(), records = [this.record(observed, root, liveParent ? { session: liveParent } : undefined)]
      let complete = observed.entries !== undefined
      stage = 'child-metadata'
      for (const entry of observed.entries ?? []) {
        buildSignal.throwIfAborted()
        if (expected.has(entry.id) || entry.id === parentId || entry.id === root) { complete = false; continue }
        expected.add(entry.id)
        if (entry.mode === 'external') {
          records.push(this.external(root, observed, entry))
          leafIds.add(entry.id)
          continue
        }
        const live = this.ctx.sessions.get(entry.id)
        let metadata: Metadata | undefined
        try { metadata = live ? { header: live.header } : await this.metadata(entry.id, buildSignal) }
        catch (error) { buildSignal.throwIfAborted(); this.warnOnce('collab-child-source-unavailable', entry.id) }
        if (!metadata || metadata.header.id !== entry.id || delegationParent(metadata.header) !== id || metadata.header.createdAt !== entry.createdAt) {
          complete = false; this.warnOnce('collab-child-lineage-unconfirmed', entry.id); continue
        }
        const prior = this.index.node(root, entry.id)
        if (live) {
          const liveEntries = this.catalog(live)
          records.push(this.record({ session: live, entries: liveEntries }, root, observed, entry))
          if (liveEntries !== undefined && liveEntries.length === 0) leafIds.add(entry.id)
        } else {
          if (prior?.identity === metadata.header.createdAt && metadata.sourceStamp !== undefined
            && prior.sourceStamp !== metadata.sourceStamp) {
            const source = await this.source(SessionId(entry.id), buildSignal, metadata)
            if (delegationParent(source.session.header) !== id || source.session.header.createdAt !== entry.createdAt) {
              complete = false
              continue
            }
            records.push(this.record(source, root, observed, entry, 'idle'))
          } else if (prior?.identity === metadata.header.createdAt && (
            (metadata.sourceStamp !== undefined && metadata.sourceStamp === prior.sourceStamp)
            || (this.index.fresh(prior.process) && settledStates.has(prior.node.state))
            || (metadata.sourceStamp === undefined && prior.sourceStamp === undefined && prior.node.state === 'unknown')
          )) {
            records.push({ ...prior, node: { ...prior.node, label: entry.label ?? prior.node.label } })
          } else {
            records.push({ node: metadataNode(metadata.header, entry), identity: metadata.header.createdAt, sourceStamp: metadata.sourceStamp, pending: 0 })
          }
          if (position(metadata.header) === 'worker' && (this.index.page(root, entry.id)?.count ?? 0) === 0) leafIds.add(entry.id)
        }
      }
      buildSignal.throwIfAborted()
      const live = this.ctx.sessions.get(id)
      if (live && live !== observed.session) {
        this.rescans.add(key)
        return
      }
      // Parents are single-flight. Capture the root lineage before writing confirmed rows.
      stage = 'commit'
      const commit = this.index.write(root, records, this.now(), { parentId, expected, complete }, undefined, undefined, leafIds)
      const recovered = this.failures.delete(key)
      this.emit(commit ?? (recovered ? this.coverageChanged(root, parentId) : undefined))
      if (!complete) this.delayRetry(key, () => this.refresh(scope, parentId, 'background'))
      else this.clearRetry(key)
    })
    void pending.catch(error => {
      if (this.lifetime.signal.aborted || error instanceof CollabReadError && error.code === 'collab-cancelled') return
      this.delayRetry(key, () => this.refresh(scope, parentId, 'background'))
      this.ctx.logger.debug('collab-parent-build stage=%s code=%s parentKey=%s', stage,
        error instanceof CollabReadError ? error.code : 'collab-read-failed', this.traceKey(parentId))
      this.warnOnce(`collab-parent-build-unavailable stage=${stage} code=${error instanceof CollabReadError ? error.code : error instanceof Error ? error.name : 'unknown'}`, key)
      const changed = !this.failures.has(key)
      this.failures.add(key)
      let commit: TreeCommit | undefined
      try {
        const current = this.index.page(root, parentId)
        if (!current || current.complete) commit = this.index.write(root, [], this.now(), { parentId, expected: new Set(), complete: false })
      } catch (indexError) { this.warnOnce('collab-index-write-failed', key) }
      this.emit(commit ?? (changed ? this.coverageChanged(root, parentId) : undefined))
    }).finally(() => {
      this.wanted.delete(key)
      if (this.rescans.delete(key) && !this.lifetime.signal.aborted) { this.clearRetry(key); this.refresh(scope, parentId, priority) }
    })
    return pending
  }

  private coverageChanged(rootId: string, parentId: string): TreeCommit {
    const first = parentId === rootId
    return { rootId, parents: [parentId], nodes: [], first, badge: first, questions: false }
  }

  /**
   * Hydrate model receipts and settled state only for displayed cold summaries, after the first page is returned.
   * A non-resident Session is not executing in this process, so only a settled folded state (idle, done, error,
   * cancelled, asking-parent, waiting-user) replaces `unknown`; an active folded state stays `unknown`.
   */
  private hydrateModels(root: SessionId, rows: readonly IndexedRecord[]) {
    const scheduled: Array<{ key: string; read: Promise<{ record: IndexedNode; leaf: boolean } | undefined> }> = []
    const failedKeys = new Set<string>()
    // Delegation facts live in the parent log; one read serves every row of this batch without tying it to one item's signal.
    const parents = new Map<string, Promise<Source | undefined>>()
    const parentSource = (parentId: string) => {
      const live = this.ctx.sessions.get(SessionId(parentId))
      if (live) return Promise.resolve<Source>({ session: live, entries: this.catalog(live) })
      let read = parents.get(parentId)
      if (!read) {
        read = this.source(SessionId(parentId), this.lifetime.signal).catch(error => {
          parents.delete(parentId)
          if (!this.lifetime.signal.aborted) this.warnOnce('collab-parent-source-unavailable', `${root}:${parentId}:${error instanceof Error ? error.name : 'unknown'}`)
          return undefined
        })
        parents.set(parentId, read)
      }
      return read
    }
    const candidates = [...rows].sort((a, b) => b.node.startedAt - a.node.startedAt || (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0))
    for (const row of candidates) {
      const node = row.node, id = SessionId(node.id)
      const unsettled = node.state === 'unknown' || !this.index.fresh(row.process)
      if (node.backend.kind !== 'native' || (node.runtime && !unsettled) || this.ctx.sessions.get(id)) continue
      if (scheduled.length === hydrateBatch) break
      const key = JSON.stringify([root, `model:${id}`])
      if (this.wanted.has(key) || (this.retryAfter.get(key) ?? 0) > this.now()) continue
      this.wanted.add(key)
      const read = this.queue.request({ rootId: root, parentId: `model:${id}`, priority: 'background', retain: true }, async (signal): Promise<{ record: IndexedNode; leaf: boolean } | undefined> => {
        await yieldNow(undefined, { signal })
        const scope = await this.scope(id, signal)
        if (scope.root !== root || scope.target.header.createdAt !== row.identity || delegationParent(scope.target.header) !== node.parentId) return undefined
        const { session, entries, sourceStamp } = await this.source(id, signal, scope.target)
        if (!sourceStamp || this.ctx.sessions.get(id)) return undefined
        const parent = node.parentId ? await parentSource(node.parentId) : undefined
        signal.throwIfAborted()
        // No Agent owns this Session in this process; its persisted log is the only execution evidence.
        const folded = light(this.fold({ session, entries }, root, parent, parent?.entries?.find(entry => entry.id === id), 'idle'))
        const settled = settledStates.has(folded.state)
        const keepPriorSettled = !settled && settledStates.has(node.state) && row.sourceStamp !== undefined && row.sourceStamp === sourceStamp
        // A prior process's activity facts are replaced only by a settled state folded from the persisted log.
        const stale = !this.index.fresh(row.process) || node.state === 'unknown'
        const leaf = id !== root && ((entries !== undefined && entries.length === 0) || position(session.header) === 'worker')
        return {
          leaf,
          record: {
            ...row,
            ...questionFacts(mapQuestions(this.ctx.userQuestions.query(session))),
            node: {
              ...node,
              ...(folded.role ? { role: folded.role } : {}),
              runtime: folded.runtime ?? node.runtime,
              ...(folded.lastAction ? { lastAction: folded.lastAction } : {}),
              ...(settled
                ? { state: folded.state, endedAt: folded.endedAt, lastActivityAt: folded.lastActivityAt, capabilities: folded.capabilities, detailLevel: 'summary' as const }
                : keepPriorSettled
                  ? {}
                  : stale
                    ? { state: 'unknown' as const, endedAt: undefined, capabilities: { ...node.capabilities, send: false } }
                    : {}),
            },
            sourceStamp,
          },
        }
      }).catch(error => {
        if (!this.lifetime.signal.aborted && !(error instanceof CollabReadError && error.code === 'collab-cancelled')) {
          failedKeys.add(key)
          this.warnOnce('collab-model-unavailable', key)
        }
        return undefined
      })
      scheduled.push({ key, read })
    }
    if (!scheduled.length) return
    // One index write and one commit per batch; a row that changed meanwhile keeps its newer revision.
    void Promise.all(scheduled.map(item => item.read)).then(results => {
      if (this.lifetime.signal.aborted) return
      const leafIds = new Set<string>()
      const records = results.flatMap(result => {
        if (!result) return []
        const { record, leaf } = result
        const current = this.index.node(root, record.node.id)
        if (!current || current.revision !== rows.find(row => row.node.id === record.node.id)?.revision || current.node.parentId !== record.node.parentId) return []
        if (leaf && (this.index.page(root, record.node.id)?.count ?? 0) === 0) leafIds.add(record.node.id)
        return [record]
      })
      if (records.length) this.emit(this.index.write(root, records, this.now(), undefined, undefined, undefined, leafIds))
    }).catch(error => { if (!this.lifetime.signal.aborted) this.warnOnce('collab-index-write-failed', `${root}:hydrate:${error instanceof Error ? error.name : 'unknown'}`) })
      .finally(() => { for (const item of scheduled) { this.wanted.delete(item.key); if (failedKeys.has(item.key)) this.delayRetry(item.key) } })
  }

  private clearRetry(key: string) {
    this.retryAfter.delete(key)
    const timer = this.retryTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.retryTimers.delete(key)
    }
  }
  private delayRetry(key: string, onReady?: () => void) {
    this.clearRetry(key)
    const delayMs = this.options.treeRetryMs ?? 5000
    this.retryAfter.set(key, this.now() + delayMs)
    if (this.retryAfter.size > 4096) this.clearRetry(this.retryAfter.keys().next().value!)
    if (onReady && !this.lifetime.signal.aborted) {
      const timer = setTimeout(() => {
        this.retryTimers.delete(key)
        this.retryAfter.delete(key)
        if (!this.lifetime.signal.aborted) onReady()
      }, delayMs)
      timer.unref?.()
      this.retryTimers.set(key, timer)
    }
  }
  private warnOnce(code: string, key: string) {
    const id = `${code}:${key}`
    if (!this.failures.has(id)) {
      if (this.failures.size >= 4096) this.failures.delete(this.failures.values().next().value!)
      this.failures.add(id)
      this.ctx.logger.warn('%s (%s)', code, createHash('sha256').update(key).digest('hex').slice(0, 12))
    }
  }

  private encodeCursor(tuple: readonly unknown[]) {
    const data = Buffer.from(JSON.stringify(tuple)).toString('base64url')
    return `${data}.${createHmac('sha256', this.cursorKey).update(data).digest('base64url')}`
  }
  private afterCursor(cursor: string, binding: readonly unknown[]) {
    if (cursor.length > 4096) throw new CollabReadError('stale-parent')
    const [data, mac, extra] = cursor.split('.')
    if (!data || !mac || extra !== undefined) throw new CollabReadError('stale-parent')
    const expected = createHmac('sha256', this.cursorKey).update(data).digest(), actual = Buffer.from(mac, 'base64url')
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new CollabReadError('stale-parent')
    const tuple: unknown = JSON.parse(Buffer.from(data, 'base64url').toString())
    if (!Array.isArray(tuple) || tuple.length !== binding.length + 1 || JSON.stringify(tuple.slice(0, -1)) !== JSON.stringify(binding) || !isTreeId(tuple.at(-1))) throw new CollabReadError('stale-parent')
    return String(tuple.at(-1))
  }
  private pageInfo(root: string, parentId: string): CollabParent {
    const page = this.index.page(root, parentId), child = this.index.node(root, parentId), count = page?.count ?? 0
    const complete = page?.complete || child?.node.backend.kind === 'external'
    return { parentId, parentRevision: page?.revision ?? 0, knownChildCount: count, ...(complete ? { childCount: count } : {}),
      hasChildren: count > 0 ? true : complete ? false : 'unknown', hasMore: false }
  }
  private readState(root: string, parent: string, partial: boolean): TreeReadState {
    return this.failures.has(JSON.stringify([root, parent])) ? 'stale' : partial ? 'indexing' : 'ready'
  }
  private visible(row: IndexedRecord, viewer: string): CollabNode {
    const node = this.index.fresh(row.process) ? row.node : { ...row.node, state: 'unknown' as const, endedAt: undefined, capabilities: { ...row.node.capabilities, send: false } }
    const workload = node.backend.kind === 'external'
      ? this.index.fresh(row.process) && node.parentId && this.ctx.sessions.get(SessionId(node.parentId))
        ? node.workload ?? staleWorkload() : staleWorkload(node.workload)
      : this.readWorkload(SessionId(node.id), row.identity)
    const waiting = row.activeDescendants > 0 && node.state === 'idle'
    return viewerNode({ ...node, ...(waiting ? { state: 'waiting-children' as const } : {}), ...workloadFields(workload) }, viewer)
  }

  private rootCoverage(scope: Scope, rootNode: IndexedRecord, page: IndexedPage | undefined): Pick<CollabFirst, 'partial' | 'state' | 'refreshState'> {
    const { root, metadata } = scope
    const supported = metadata.sourceStamp !== undefined && metadata.sourceStamp === rootNode.sourceStamp
    const stale = (rootNode.sourceStamp !== undefined && !supported) || (page !== undefined && !this.index.fresh(page.process) && !supported)
    const failed = this.failures.has(JSON.stringify([root, root]))
    const refreshState = failed ? 'failed' : stale ? 'refreshing' : undefined
    const partial = !page?.complete || refreshState !== undefined
    return { partial, refreshState, state: refreshState ? 'stale' : partial ? 'indexing' : 'ready' }
  }

  private baseline(scope: Scope) {
    const { root } = scope
    this.putRoot(scope)
    const rootNode = this.index.node(root, root)!, page = this.index.page(root, root)
    const coverage = this.rootCoverage(scope, rootNode, page)
    if (coverage.refreshState) this.ctx.logger.debug('collab-baseline rootKey=%s reason=%s',
      this.traceKey(root), coverage.refreshState === 'failed' ? 'parent-build-failed' : 'cached-witness-unconfirmed')
    if (coverage.partial) this.refresh(scope, root, 'foreground')
    return { rootNode, rootVersion: this.index.root(root)!, counts: this.index.counts(root), ...coverage }
  }

  private remember<T>(map: Map<string, T>, key: string, value: T) {
    map.delete(key); map.set(key, value)
    if (map.size > 128) map.delete(map.keys().next().value!)
  }
  private pageRow(root: string, viewer: string, row: IndexedRecord) {
    let node = omitEmptyWorkload(this.visible(row, viewer))
    const id = node.id, info = this.pageInfo(root, id)
    const measure = () => Buffer.byteLength(JSON.stringify(id)) + Buffer.byteLength(JSON.stringify(node))
      + Buffer.byteLength(JSON.stringify(info)) + 3 // Colon and two separators.
    let bytes = measure()
    if (bytes > maxRowBytes) {
      // Keep the row and its navigation address; full metadata remains in detail.
      const { parentId, kind, label, state, backend, capabilities, startedAt, childAddress, current } = node
      node = { id, parentId, kind, label: label.slice(0, 256), state,
        backend: backend.kind === 'external' ? { ...backend, agent: backend.agent.slice(0, 256) } : backend,
        capabilities, startedAt, childAddress, current, activity: [], detailLevel: 'summary' }
      bytes = measure()
      if (bytes > maxRowBytes) throw new CollabReadError('collab-read-failed')
    }
    return { node, info, bytes }
  }

  private childPage(root: string, viewer: string, parent: string, after: string, limit: number, binding: readonly unknown[], budget = pageRowBytes) {
    const rows = this.index.children(root, parent, after, limit + 1)
    const shown: IndexedRecord[] = [], children: CollabParent[] = [], entries: [string, CollabNode][] = []
    for (const row of rows.slice(0, limit)) {
      const { node, info, bytes } = this.pageRow(root, viewer, row)
      if (bytes > budget) break
      budget -= bytes
      shown.push(row)
      entries.push([node.id, node])
      children.push(info)
    }
    const hasMore = shown.length < rows.length
    return { shown, children, entries, hasMore, ...(hasMore ? { nextCursor: this.encodeCursor([...binding, shown.at(-1)!.node.id]) } : {}) }
  }

  async first(viewer: string, signal: AbortSignal | undefined, mode: 'complete' | 'follow'): Promise<CollabFirst> {
    const scope = await this.scope(viewer, signal), { root } = scope
    const paged = mode === 'follow', savedKey = JSON.stringify([viewer, paged])
    try {
      const { rootNode, rootVersion, partial, counts, state, refreshState } = this.baseline(scope)
      const head = this.pageInfo(root, root)
      let nodes: CollabFirst['nodes'], children: CollabFirst['children']
      if (paged) {
        const row = this.pageRow(root, viewer, rootNode)
        const binding = [viewer, root, root, rootVersion.epoch, head.parentRevision, rootVersion.first]
        const page = this.childPage(root, viewer, root, '', firstPageSize, binding, pageRowBytes - row.bytes)
        // Shown rows are already in the index; their receipts do not depend on the root page being complete.
        this.hydrateModels(root, [rootNode, ...page.shown])
        nodes = Object.fromEntries([[root, row.node], ...page.entries])
        children = [{ ...head, hasMore: page.hasMore, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }, ...page.children]
      } else {
        const rows = this.index.children(root, root, '', Number.MAX_SAFE_INTEGER)
        nodes = Object.fromEntries([rootNode, ...rows].map(row => [row.node.id, this.visible(row, viewer)]))
        children = [head, ...rows.map(row => this.pageInfo(root, row.node.id))]
      }
      const result: CollabFirst = { epoch: rootVersion.epoch, revision: rootVersion.first, at: rootVersion.at, rootId: root, currentSessionId: viewer,
        nodes, source: this.ctx.sessions.get(root) ? 'live' : 'index',
        partial: partial || children[0]!.hasMore, state, ...(refreshState ? { refreshState } : {}), counts: { total: counts.total, running: counts.running, pendingDecisions: counts.pendingDecisions },
        questionRevision: rootVersion.question, children }
      this.remember(this.lastFirst, savedKey, result)
      return result
    } catch (error) {
      const saved = this.lastFirst.get(savedKey)
      if (saved?.rootId === root && saved.nodes[root]?.startedAt === scope.metadata.header.createdAt) {
        const nodes = Object.fromEntries(Object.entries(saved.nodes).map(([id, node]) => {
          const stale = { ...node, ...workloadFields(staleWorkload(node.workload)) }
          return [id, paged ? omitEmptyWorkload(stale) : stale]
        }))
        return { ...saved, nodes, partial: true, state: 'stale', refreshState: 'failed' }
      }
      throw new CollabReadError('collab-read-failed', { cause: error })
    }
  }
  async badge(viewer: string, signal?: AbortSignal): Promise<CollabTreeBadge> {
    const scope = await this.scope(viewer, signal), { root } = scope
    try {
      const { rootVersion, partial, counts, state } = this.baseline(scope)
      const result: CollabTreeBadge = { epoch: rootVersion.epoch, revision: rootVersion.badge, total: counts.total, running: counts.running, decisions: counts.pendingDecisions, failed: this.index.failed(root),
        partial: partial || counts.unresolved > 0, state: state === 'ready' && counts.unresolved > 0 ? 'indexing' : state }
      this.remember(this.lastBadge, root, { identity: scope.metadata.header.createdAt, value: result })
      return result
    } catch (error) {
      const saved = this.lastBadge.get(root)
      if (saved?.identity === scope.metadata.header.createdAt) return { ...saved.value, partial: true, state: 'stale' }
      throw new CollabReadError('collab-read-failed', { cause: error })
    }
  }
  async children(input: CollabChildrenInput, signal?: AbortSignal): Promise<CollabChildren> {
    const scope = await this.scope(input.viewerSessionId, signal), { root, viewer } = scope
    this.checkTarget(input, root)
    const continuation = input.firstRevision !== undefined
    // A root continuation already resolved the viewer's canonical root above.
    if ((!continuation || input.parentId !== root) && !await this.authorized(input, input.parentId, signal)) throw new CollabReadError('collab-forbidden')
    const version = this.index.root(root)
    if (!version || input.epoch !== version.epoch) throw new CollabReadError('stale-epoch')
    const info = this.pageInfo(root, input.parentId), page = this.index.page(root, input.parentId)
    if (input.parentRevision !== undefined && input.parentRevision !== info.parentRevision) throw new CollabReadError('stale-parent')
    if (continuation && (input.parentId !== root || input.cursor === undefined)) throw new CollabReadError('collab-invalid-request')
    if (continuation && input.firstRevision !== version.first) throw new CollabReadError('stale-parent')
    const binding = [viewer, root, input.parentId, version.epoch, info.parentRevision]
    if (continuation) binding.push(version.first)
    const after = input.cursor === undefined ? '' : this.afterCursor(input.cursor, binding)
    const limit = input.limit ?? pageSize
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumPageSize) throw new CollabReadError('collab-invalid-request')
    const base = { epoch: version.epoch, revision: info.parentRevision, rootId: root, ...info }
    const parent = this.index.node(root, input.parentId)
    if (continuation) {
      if (parent?.identity !== scope.metadata.header.createdAt) throw new CollabReadError('stale-epoch')
      const { partial, state } = this.rootCoverage(scope, parent, page)
      const { shown, entries, children, hasMore, nextCursor } = this.childPage(root, viewer, input.parentId, after, limit, binding)
      this.hydrateModels(root, shown)
      return { ...base, partial, state, nodes: Object.fromEntries(entries), children, hasMore, ...(nextCursor ? { nextCursor } : {}) }
    }
    const partial = info.hasChildren === 'unknown' || info.childCount === undefined
    if (parent?.node.backend.kind !== 'external' && (!page?.complete || !this.index.fresh(page.process))) this.refresh(scope, input.parentId, 'background')
    const rows = this.index.children(root, input.parentId, after, limit + 1), hasMore = rows.length > limit
    const shown = rows.slice(0, limit), last = shown.at(-1)?.node.id
    this.hydrateModels(root, shown)
    return { ...base, partial, state: this.readState(root, input.parentId, partial), hasMore, ...(hasMore && last ? { nextCursor: this.encodeCursor([...binding, last]) } : {}),
      nodes: Object.fromEntries(shown.map(row => [row.node.id, this.visible(row, viewer)])),
      children: shown.map(row => this.pageInfo(root, row.node.id)) }
  }
  async detail(input: CollabDetailInput, signal?: AbortSignal): Promise<CollabDetail> {
    const { viewerSessionId: viewer, nodeId: id, rootId: root } = input
    const indexed = this.index.node(root, id)
    const external = indexed?.node.backend.kind === 'external'
    if (!external && !await this.authorized(input, id, signal)) throw new CollabReadError('collab-forbidden')
    if (external) this.checkTarget(input, await this.viewerRoot(viewer, signal))
    const version = this.index.root(root)
    if (!version || !indexed) throw new CollabReadError('collab-not-found')
    const cached = this.details.get(JSON.stringify([root, id]))
    if (!external && cached?.epoch === version.epoch && cached.revision === indexed.revision && cached.expires > this.now()) {
      const node = { ...cached.node, ...workloadFields(this.readWorkload(SessionId(id), indexed.identity)) }
      return { epoch: cached.epoch, revision: cached.revision, detailRevision: cached.revision, rootId: root, node: viewerNode(node, viewer) }
    }
    const result = await this.queue.request({ rootId: root, parentId: `detail:${id}`, priority: 'foreground', signal }, async buildSignal => {
      const parentId = indexed.node.parentId
      if (parentId && await this.viewerRoot(parentId, buildSignal) !== root) throw new CollabReadError('collab-forbidden')
      const parent = parentId ? await this.source(SessionId(parentId), buildSignal) : undefined
      const entry = parent?.entries?.find(row => row.id === id)
      let node: CollabNode
      if (external) {
        if (!parent || entry?.mode !== 'external') throw new CollabReadError('collab-forbidden')
        node = externalNode({ ...entry, parentId: parent.session.id }, parent.session.snapshotEvents(parent.session.inheritedEventCount), '')
        if (this.ctx.sessions.get(parent.session.id) !== parent.session) Object.assign(node, workloadFields(staleWorkload(node.workload)))
      } else {
        const source = await this.source(SessionId(id), buildSignal)
        if (delegationParent(source.session.header) !== indexed.node.parentId) throw new CollabReadError('collab-forbidden')
        node = this.fold(source, SessionId(root), parent, entry)
      }
      buildSignal.throwIfAborted()
      if (this.index.root(root)?.epoch !== version.epoch || this.index.node(root, id)?.revision !== indexed.revision) throw new CollabReadError('collab-read-failed')
      if (indexed.activeDescendants > 0) setIdleWait(node, 'children', 'active-descendant')
      return { ...node, detailLevel: 'full' as const }
    })
    signal?.throwIfAborted()
    const key = JSON.stringify([root, id])
    this.details.delete(key)
    this.details.set(key, { epoch: version.epoch, revision: indexed.revision, expires: this.now() + (this.options.treeDetailCacheMs ?? 300000), node: result })
    if (this.details.size > 128) this.details.delete(this.details.keys().next().value!)
    return { epoch: version.epoch, revision: indexed.revision, detailRevision: indexed.revision, rootId: root, node: viewerNode(result, viewer) }
  }
  async questions(input: CollabTarget, signal?: AbortSignal): Promise<CollabQuestions> {
    const scope = await this.scope(input.viewerSessionId, signal), { root } = scope
    this.checkTarget(input, root)
    const { rootVersion, counts, partial: rootPartial } = this.baseline(scope)
    const questions: CollabQuestion[] = []
    let partial = rootPartial || counts.unresolved > 0
    for (const owner of this.index.questionOwners(root)) {
      try {
        const result = await this.queue.request({ rootId: root, parentId: `questions:${owner}`, priority: 'foreground', signal }, async shared => {
          if (await this.viewerRoot(owner, shared) !== root) throw new CollabReadError('collab-forbidden')
          const { session } = await this.source(SessionId(owner), shared)
          return mapQuestions(this.ctx.userQuestions.query(session))
        })
        questions.push(...result)
      } catch (error) { signal?.throwIfAborted(); partial = true; this.warnOnce('collab-questions-unavailable', owner) }
    }
    if (this.index.root(root)?.question !== rootVersion.question) throw new CollabReadError('collab-read-failed')
    return { epoch: rootVersion.epoch, revision: rootVersion.question, rootId: root, questions, partial }
  }

  /** Merge only relevant events for an individual resident source. */
  mark(session: Session, catalog = false, detail = false) {
    if (this.lifetime.signal.aborted) return
    if (this.ctx.sessions.get(session.id) === session) this.workload.attach(session)
    const queued = this.dirty.get(session.id)
    this.dirty.set(session.id, { session, catalog: catalog || !!queued?.catalog, detail: detail || !!queued?.detail })
    if (this.drain) return
    this.drain = (async () => {
      await yieldNow()
      while (this.dirty.size && !this.lifetime.signal.aborted) {
        const [id, change] = this.dirty.entries().next().value!
        this.dirty.delete(id)
        try { await this.writeResident(change.session, change.catalog, change.detail) }
        catch (error) { if (!this.lifetime.signal.aborted) this.warnOnce('collab-live-projection-unavailable', id) }
      }
    })().finally(() => { this.drain = undefined })
  }
  private async writeResident(session: Session, catalogChanged: boolean, detailChanged: boolean) {
    if (this.ctx.sessions.get(session.id) !== session) return
    const scope = await this.scope(session.id, this.lifetime.signal), { root } = scope
    this.putRoot(scope)
    const parentId = delegationParent(session.header), parent = parentId && this.ctx.sessions.get(parentId)
    const catalog = parent && this.catalog(parent)
    const row = catalog && catalog.find(entry => entry.id === session.id && entry.createdAt === session.header.createdAt && entry.mode !== 'external')
    if (parentId && !row && !this.index.node(root, session.id)) return
    const prior = this.index.node(root, session.id)
    if (prior && prior.identity !== session.header.createdAt && !row && parentId) return
    for (const oldRoot of this.index.rootsOf(session.id)) if (oldRoot !== root) this.emit(this.index.write(oldRoot, [], this.now(), undefined, undefined, session.id))
    const entries = this.catalog(session)
    const source = { session, entries }
    const leafIds = session.id !== root && entries !== undefined && entries.length === 0 && (this.index.page(root, session.id)?.count ?? 0) === 0
      ? new Set([session.id])
      : undefined
    this.emit(this.index.write(root, [this.record(source, root, parent ? { session: parent } : undefined, row || undefined)], this.now(), undefined, detailChanged ? session.id : undefined, undefined, leafIds))
    if (catalogChanged && (session.id === root || !!this.index.page(root, session.id))) {
      const key = JSON.stringify([root, session.id])
      if (this.wanted.has(key)) this.rescans.add(key)
      else { this.clearRetry(key); this.refresh(scope, session.id, 'background') }
    }
  }
  event(session: Session, type: string) {
    if (this.lifetime.signal.aborted) return
    if (isWorkloadMilestone(type) && this.ctx.sessions.get(session.id) === session) {
      const meter = this.ctx.get('tokenMeter') as { measure(session: Session): WorkloadMeasurement } | undefined
      const measure = meter && (type === 'step/end' || type === 'compaction/end') ? () => {
        try { return meter.measure(session) }
        catch (error) { this.warnOnce('collab-workload-measure-unavailable', session.id); return undefined }
      } : undefined
      this.workload.observe(session, measure)
      this.mark(session, false, true)
    } else if (type === 'subagent/catalog' || type === 'subagent/descriptor' || type === 'plugin:vsp/external-task' || isExternalTurnEventType(type)) this.mark(session, true, true)
    else if (type === 'plugin:vsp/request-execution' || type === 'model/selection' || /^(turn\/(start|end)|session\/title|plugin:hypo-collab\/|plugin:vsp\/(.*(receipt|capacity|route))|request\/(header|context)|llm\/retry|assistant\/message|tool\/(call|result)|lifecycle\/)/.test(type)) this.mark(session, false, true)
  }
  async close() {
    this.lifetime.abort()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.retryAfter.clear()
    this.dirty.clear(); this.listeners.clear()
    await Promise.all([this.drain, this.queue.close()])
    this.workload.clear(); this.details.clear(); this.lastFirst.clear(); this.lastBadge.clear(); this.index.close()
  }
}
