/** Rebuildable lightweight Session directory; foreground pages never enumerate or replay the corpus. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SESSION_FORMAT_VERSION, type Session, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision, type SessionPersistence, type SessionPersistenceListOptions, type SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { Domain, DomainSpec, DomainTableSpec, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {} }
/** Event-derived execution responsibility; unknown plugin lifecycles remain conservative. */
export interface ActivityFold {
  activityAt: number
  open: boolean
  inbox: number
  goal: boolean
  task: boolean
  continuity: boolean
  questions: Record<string, boolean>
  children: Record<string, boolean>
}
export interface ActivityRow {
  header: SessionHeader
  revision: string
  source: string
  seq: number
  state: ActivityFold
  known: boolean
  attention: boolean
  activityResponsibility?: boolean
  formatStatus?: 'current' | 'migration-required'
}
const foldSchema = z.object({
  activityAt: z.number().finite().nonnegative(),
  open: z.boolean(), inbox: z.number().int(), goal: z.boolean(), task: z.boolean(), continuity: z.boolean(),
  questions: z.record(z.string(), z.boolean()), children: z.record(z.string(), z.boolean()),
})
const headerSchema = z.custom<SessionHeader>((value) => {
  const h = object(value)
  return h.version === SESSION_FORMAT_VERSION && typeof h.id === 'string' && typeof h.createdAt === 'number' && Number.isSafeInteger(h.createdAt) && h.createdAt >= 0 && typeof h.isSeeded === 'boolean'
    && (h.cwd === undefined || typeof h.cwd === 'string') && (h.parentSession === undefined || typeof h.parentSession === 'string') && (h.origin === undefined || h.origin === 'subagent')
})
const rowSchema = z.object({ header: headerSchema, revision: z.string(), source: z.string(), seq: z.number().int().gte(-1), state: foldSchema, known: z.boolean(), attention: z.boolean(), activityResponsibility: z.boolean().optional(), formatStatus: z.enum(['current','migration-required']).optional() }) as z.ZodType<ActivityRow>
const tableSpec: DomainTableSpec<SessionId, ActivityRow> = { valueSchema: rowSchema }
const indexSpec = { name: 'session_list_index', version: 1, layout: 'per-record', invalidRecords: 'backup-and-skip', tables: { sessions: tableSpec } } as const satisfies DomainSpec
export interface ListIndexConfig { recentWindowMs: number; refreshMs: number; rebuildDelayMs: number; writeDelayMs: number }
export interface IndexPageRequest { mode?: 'recent' | 'history' | 'all'; cursor?: string; limit?: number; currentSessionIds?: readonly SessionId[]; includeSubagents?: boolean }
export interface IndexPage { rows: readonly ActivityRow[]; historyCount: number; nextCursor?: string; indexState: 'indexing' | 'ready' | 'error'; recentIds: ReadonlySet<SessionId> }
type PageIdentity = Pick<SessionHeader, 'id' | 'createdAt'>
interface PageCut {
  readonly mode: NonNullable<IndexPageRequest['mode']>
  readonly scope: string
  readonly expiresAt: number
  readonly source: symbol | undefined
  readonly visible: readonly SessionId[]
  readonly candidates: readonly PageIdentity[]
  readonly historyCount: number
  readonly recentIds: ReadonlySet<SessionId>
}
const CURSOR_LIFETIME_MS = 5 * 60_000
const MAX_PAGE_CUTS = 16
const MAX_CUT_IDENTITIES = 100_000
const cursorPattern = /^([A-Za-z0-9_-]{22})\.([1-9]\d{0,5})\.([A-Za-z0-9_-]{43})$/
const invalidCursor = () => new RemoteError('gateway/bad-request', 'Session list cursor expired or no longer matches this request. Refresh the list.', {})
const terminal = (value: unknown): boolean => ['completed','done','success','failed','error','cancelled','aborted','settled'].includes(String(typeof value === 'string' ? value : object(value).kind))
export function emptyActivity(at: number): ActivityFold {
  return { activityAt: at, open: false, inbox: 0, goal: false, task: false, continuity: false, questions: {}, children: {} }
}
/** Increment only from committed own events; inspection writes are not user activity. */
export function applyActivity(state: ActivityFold, event: Pick<SessionEvent, 'type' | 'data' | 'time'>): void {
  const type = String(event.type), d = object(event.data)
  if (['user/message','agent/inbox/spliced','assistant/message','assistant/attempt','tool/call','tool/result','turn/start','turn/end','goal/change','schedule/change','subagent/catalog'].includes(type)) state.activityAt = Math.max(state.activityAt, event.time)
  if (type === 'turn/start') state.open = true
  if (type === 'turn/end') state.open = false
  if (type === 'agent/inbox/spliced') state.inbox += (Array.isArray(d.inserted) ? d.inserted.length : 0) - (typeof d.removedCount === 'number' ? d.removedCount : 0)
  if (type === 'goal/change') state.goal = d.operation !== 'clear' && !['complete','blocked','paused'].includes(String(object(d.goal).phase))
  if (type === 'user-question/batch') state.questions[String(d.callId)] = !['answered','skipped','cancelled'].includes(String(d.status))
  if (type === 'plugin:hypo-collab/task-snapshot') state.task = !['completed','failed'].includes(String(object(d.fields).status))
  if (type.startsWith('continuity/')) state.continuity = true
  if (type === 'subagent/catalog' && typeof d.childId === 'string') state.children[d.childId] = true
  if (type === 'plugin:hypo-collab/result' && typeof d.nodeId === 'string' && terminal(d.status)) state.children[d.nodeId] = false
  if (type === 'user/message') {
    const source = object(d.source), meta = object(source.message)
    if (source.kind === 'agent-message' && typeof source.senderSessionId === 'string' && (meta.kind === 'result' && terminal(meta.resultStatus ?? 'completed') || meta.kind === 'report' && meta.reportKind === 'completed')) state.children[source.senderSessionId] = false
  }
}
export function activityAttention(state: ActivityFold): boolean {
  return state.open || state.inbox > 0 || state.goal || state.task || state.continuity
    || Object.values(state.questions).some(Boolean) || Object.values(state.children).some(Boolean)
}
const order = (a: ActivityRow, b: ActivityRow): number =>
  b.state.activityAt - a.state.activityAt || (a.header.id < b.header.id ? -1 : a.header.id > b.header.id ? 1 : 0)

/** Owns derived records, background reconciliation and per-id invalidations. */
export class SessionListIndex {
  private readonly cuts = new Map<string, PageCut>()
  private readonly cursorKey = randomBytes(32)
  private readonly rows = new Map<SessionId, ActivityRow>()
  private readonly invalid = new Set<SessionId>()
  private readonly queue = new Set<SessionId>()
  private readonly rebuildRetries = new Map<SessionId, { delay: number; readyAt: number }>()
  private readonly dirty = new Set<SessionId>()
  private readonly live = new WeakMap<Session, { state: ActivityFold; seq: number }>()
  private table?: KvTable<SessionId, ActivityRow>
  private domain?: Domain<typeof indexSpec>
  private initializing: Promise<void> | undefined
  private refreshing: Promise<void> | undefined
  private worker: Promise<void> | undefined
  private writes: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setInterval> | undefined
  private rebuildTimer: ReturnType<typeof setTimeout> | undefined
  private rebuildTimerAt = 0
  private writeTimer: ReturnType<typeof setTimeout> | undefined
  private started = false
  private stopped = false
  private scanned = false
  private fault = false
  private persistence: SessionPersistence | undefined
  constructor(private readonly ctx: Context, readonly config: ListIndexConfig, private readonly publish: (row: ActivityRow) => void) {
    ctx.on('session/created', (session) => { this.acceptLive(session) })
    ctx.on('session/event', (session, event) => { this.acceptLive(session, event) })
    ctx.on('agent/status', ({ agent }) => { this.acceptLive(agent.session); const row = this.rows.get(agent.id); if (row?.header.origin === 'subagent') this.publishAncestor(agent.id); else if (row) this.emitRow(row) })
    ctx.on('session/disposed', (session) => { this.invalidate(session.id) })
    ctx.effect(() => async () => {
      this.stopped = true
      this.cuts.clear()
      if (this.timer) clearInterval(this.timer)
      if (this.rebuildTimer) clearTimeout(this.rebuildTimer)
      if (this.writeTimer) clearTimeout(this.writeTimer)
      const pending = [this.initializing, this.refreshing, this.worker, this.writes]
      await Promise.allSettled(pending.filter(job => job !== undefined))
      await this.flush()
      await this.domain?.close()
    }, 'session list index lifecycle')
  }
  initialize(): Promise<void> {
    return this.initializing ??= (async () => {
      this.currentPersistence()
      const facility = this.ctx.get('storageDomain')
      if (facility) {
        this.domain = await facility.open(indexSpec); this.table = this.domain.table('sessions')
      }
      for (const session of this.ctx.sessions.list()) this.acceptLive(session)
    })()
  }
  start(): void {
    if (this.stopped) return
    if (this.timer) {
      if (!this.scanned && !this.refreshing) setImmediate(() => { void this.reconcile().catch(error => this.report(error)) })
      return
    }
    this.started = true
    void this.initialize().then(() => {
      if (!this.stopped && !this.scanned) setImmediate(() => {
        void this.reconcile().catch((error: unknown) => { this.report(error) })
      })
    }, error => this.report(error))
    this.timer = setInterval(() => { void this.reconcile().catch(error => this.report(error)) }, this.config.refreshMs); this.timer.unref()
  }
  private emitRow(row: ActivityRow): void { if (this.started && !this.stopped) this.publish(row) }
  private report(error: unknown): void { this.fault = true; this.ctx.logger.warn('session list index reconciliation failed: %s', String(error)) }
  private currentPersistence(): SessionPersistence | undefined {
    const current = this.ctx.get('sessionPersistence')
    if (current?.identity !== this.persistence?.identity) {
      this.persistence = current
      this.cuts.clear()
      this.rebuildRetries.clear()
      this.scanned = false
      this.fault = false
      for (const id of this.rows.keys()) this.invalid.add(id)
    }
    return current
  }
  private invalidate(id: SessionId): void {
    const live = this.ctx.sessions.get(id)
    if (live) this.acceptLive(live)
    else {
      this.invalid.add(id)
      const pending = [...this.queue]
      this.queue.clear()
      this.queue.add(id)
      for (const other of pending) this.queue.add(other)
      this.scheduleWorker()
    }
  }
  /**
   * List stored headers for consumers that apply their own ordering and pagination.
   * @param options - optional cancellation for the inventory read.
   * @returns stored Session headers from the current index.
   */
  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted()
    await this.initialize()
    this.currentPersistence()
    if (!this.scanned) await this.reconcile()
    options?.signal?.throwIfAborted()
    this.start()
    const sessions = this.ctx.sessions
    return [...this.rows.values()].filter(row => sessions.get(row.header.id) === undefined).map(row => ({
      header: structuredClone(row.header),
      revision: SessionPersistenceRevision(row.revision),
      ...(row.formatStatus === undefined ? {} : { formatStatus: row.formatStatus }),
    }))
  }

  /** One header/stat inventory, outside the foreground list call; every provider still checks duplicate ids. */
  reconcile(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.started = true
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      await this.initialize()
      const persistence = this.currentPersistence()
      const snapshots = persistence ? await persistence.list() : []
      if (this.stopped) return
      const sessions = this.ctx.sessions
      const projectionCache = this.ctx.get('sessionProjectionCache')
      const seen = new Set<SessionId>()
      for (const snapshot of snapshots) {
        const id = snapshot.header.id
        if (seen.has(id)) throw new Error(`duplicate Session id in directory: ${id}`)
        seen.add(id)
        if (sessions.get(id)) continue
        const physicalSource = snapshot.location?.path
        const cached = this.table?.get(id)
        if (!this.rows.has(id) && physicalSource !== undefined && cached?.source === physicalSource
          && cached.revision === String(snapshot.revision)) {
          this.rows.set(id, cached)
        }
        const prior = this.rows.get(id)
        if (prior?.revision === String(snapshot.revision) && (physicalSource === undefined || prior.source === physicalSource)) {
          if (!prior.known || this.invalid.has(id)) this.queue.add(id)
          continue
        }
        this.acceptHint(snapshot, projectionCache); this.queue.add(id)
      }
      for (const id of [...this.rows.keys()]) {
        if (seen.has(id) || sessions.get(id)) continue
        this.rows.delete(id)
        this.invalid.delete(id)
        this.rebuildRetries.delete(id)
        await this.publishMissing(id)
      }
      // Classify ordinary conversations before optional child rows; leaf histories never block the first page.
      const prioritized = [...this.queue].sort((a, b) => Number(this.rows.get(a)?.header.origin === 'subagent') - Number(this.rows.get(b)?.header.origin === 'subagent'))
      this.queue.clear(); for (const id of prioritized) this.queue.add(id)
      this.scanned = true; this.fault = false; this.scheduleWorker()
    })().catch((error) => { this.fault = true; throw error }).finally(() => { this.refreshing = undefined })
    return this.refreshing
  }
  private async publishMissing(id: SessionId): Promise<void> {
    await this.table?.delete(id)
    this.ctx.emit('session/visibility-changed', id)
    this.ctx.emit('api-session/removed', id)
  }
  private acceptHint(snapshot: SessionPersistenceSnapshot, cache: Context['sessionProjectionCache'] | undefined): void {
    const header = snapshot.header
    const values = object(cache?.cachedSnapshot(header, ['sessionListMetadata'])?.values)
    const prompt = object(values.sessionListMetadata).lastPromptAt
    const state = emptyActivity(Math.max(header.createdAt, typeof prompt === 'number' ? prompt : 0))
    const row: ActivityRow = { source: snapshot.location?.path ?? '', header: structuredClone(header), revision: String(snapshot.revision), seq: -1, state, known: false, attention: false, ...(snapshot.formatStatus ? { formatStatus: snapshot.formatStatus } : {}) }
    this.rows.set(header.id, row); this.invalid.delete(header.id)
    this.emitRow(row)
  }
  private acceptLive(session: Session, event?: SessionEvent): void {
    let fold = this.live.get(session)
    if (!fold) {
      const state = emptyActivity(session.header.createdAt)
      for (const own of session.snapshotEvents(session.inheritedEventCount)) applyActivity(state, own)
      fold = { state, seq: session.seq }; this.live.set(session, fold)
    } else if (event && event.seq >= fold.seq && event.seq >= session.inheritedEventCount) {
      applyActivity(fold.state, event)
      fold.seq = event.seq + 1
    }
    const state = structuredClone(fold.state), row: ActivityRow = { source: this.ctx.get('sessionPersistence')?.constructor.name ?? '', header: structuredClone(session.header), revision: `live:${session.seq}`, seq: session.seq - 1, state, known: true, attention: activityAttention(state), formatStatus: 'current' }
    this.rebuildRetries.delete(session.id)
    this.rows.set(session.id, row); this.invalid.delete(session.id); this.dirty.add(session.id); this.scheduleWrite()
    if (event && ['agent/inbox/spliced','turn/start','turn/end','goal/change','user-question/batch'].includes(String(event.type))) { if (row.header.origin === 'subagent') this.publishAncestor(session.id); else this.emitRow(row) }
  }
  private scheduleWorker(): void {
    if (this.stopped || !this.started || this.worker || !this.queue.size) return
    const now = Date.now()
    let readyAt = Infinity
    for (const id of this.queue) {
      readyAt = Math.min(readyAt, this.rebuildRetries.get(id)?.readyAt ?? now)
      if (readyAt <= now) break
    }
    const runAt = Math.max(now + this.config.rebuildDelayMs, readyAt)
    if (this.rebuildTimer && this.rebuildTimerAt <= runAt) return
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer)
    this.rebuildTimerAt = runAt
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = undefined
      const now = Date.now()
      for (const id of this.queue) {
        if ((this.rebuildRetries.get(id)?.readyAt ?? now) > now) continue
        this.queue.delete(id)
        this.worker = this.rebuild(id).catch((error) => {
          this.invalid.add(id)
          this.retryRebuild(id, this.rows.get(id)?.formatStatus !== 'migration-required')
          this.ctx.logger.warn('session list index row rebuild failed for %s: %s', id, String(error))
        }).finally(() => {
          this.worker = undefined
          this.scheduleWorker()
        })
        return
      }
      this.scheduleWorker()
    }, runAt - now); this.rebuildTimer.unref()
  }
  /** Rebuild exactly one changed source; never called by page(). */
  private async rebuild(id: SessionId): Promise<void> {
    if (this.stopped) return
    const live = this.ctx.sessions.get(id)
    if (live) { this.rebuildRetries.delete(id); this.acceptLive(live); return }
    const persistence = this.currentPersistence(), snapshot = await persistence?.stat(id)
    if (!snapshot || !persistence) {
      this.rebuildRetries.delete(id)
      const existed = this.rows.delete(id)
      this.invalid.delete(id)
      if (existed) await this.publishMissing(id)
      else await this.table?.delete(id)
      return
    }
    if (this.rows.get(id)?.known && this.rows.get(id)?.revision === String(snapshot.revision)) {
      this.rebuildRetries.delete(id); this.invalid.delete(id); return
    }
    const handle = await persistence.open(id, 'read')
    let events: readonly SessionEvent[]
    try { events = (await handle.read()).events }
    finally { await handle.close() }
    const state = emptyActivity(handle.header.createdAt)
    let deadline = performance.now() + 8
    for (const event of events) {
      if (event.seq >= handle.inheritedEventCount) applyActivity(state, event)
      if (performance.now() >= deadline) { await new Promise<void>(resolve => setImmediate(resolve)); deadline = performance.now() + 8 }
    }
    const after = await persistence?.stat(id)
    if (!after || String(after.revision) !== String(snapshot.revision) || this.ctx.sessions.get(id) || this.ctx.get('sessionPersistence')?.identity !== persistence?.identity) {
      this.retryRebuild(id, snapshot.formatStatus !== 'migration-required')
      return
    }
    const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
    const row: ActivityRow = { source: after.location?.path ?? '', header: handle.header, revision: String(after.revision), seq: events.at(-1)?.seq ?? -1, state, known: true, attention: activityAttention(state) || activity.length > 0, activityResponsibility: activity.length > 0, ...(after.formatStatus ? { formatStatus: after.formatStatus } : {}) }
    if (this.stopped) return
    this.rebuildRetries.delete(id)
    this.rows.set(id, row); this.invalid.delete(id); this.dirty.add(id); this.scheduleWrite()
    this.emitRow(row); this.publishAncestor(id)
  }
  private retryRebuild(id: SessionId, enqueue = true): void {
    const delay = Math.min(30_000, Math.max(1000, (this.rebuildRetries.get(id)?.delay ?? this.config.rebuildDelayMs) * 2))
    this.rebuildRetries.set(id, { delay, readyAt: Date.now() + delay })
    if (enqueue) this.queue.add(id)
  }
  private scheduleWrite(): void {
    if (this.stopped || this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      void this.flush().catch(error => this.report(error))
    }, this.config.writeDelayMs)
    this.writeTimer.unref()
  }
  /** Write only exact durable cuts; failures retain dirty metadata for a later retry. */
  flush(): Promise<void> {
    this.writes = this.writes.catch((_error) => {
      /* A failed derived write retains dirty ids; the next flush retries them. */
    }).then(async () => {
      if (!this.table) return
      for (const id of [...this.dirty]) {
        const row = this.rows.get(id)
        if (!row) { this.dirty.delete(id); continue }
        let durable = row
        const live = this.ctx.sessions.get(id)
        if (live) {
          if (row.source !== this.currentPersistence()?.constructor.name) continue
          const seq = live.seq
          if (row.seq !== seq - 1 || !await this.ctx.sessions.flush(live) || live.seq !== seq) continue
          const snapshot = await this.currentPersistence()?.stat(id)
          if (!snapshot || live.seq !== seq || this.rows.get(id) !== row) continue
          durable = { ...row, source: snapshot.location?.path ?? '', revision: String(snapshot.revision) }
        } else if (row.revision.startsWith('live:')) { this.queue.add(id); this.scheduleWorker(); continue }
        await this.table.put(id, durable)
        if (this.rows.get(id) === row) this.dirty.delete(id)
      }
    })
    return this.writes
  }
  private publishAncestor(id: SessionId): void {
    const seen = new Set<SessionId>()
    let row = this.rows.get(id)
    while (row?.header.origin === 'subagent' && row.header.parentSession && !seen.has(row.header.id)) { seen.add(row.header.id); row = this.rows.get(row.header.parentSession) }
    if (row && row.header.id !== id) this.emitRow(row)
  }
  private attentionOf(row: ActivityRow, agents: Context['agents'], jobs: { list(id: SessionId): readonly { status: string }[] } | undefined, memo = new Map<SessionId, boolean>(), seen = new Set<SessionId>()): boolean {
    const known = memo.get(row.header.id)
    if (known !== undefined) return known
    if (seen.has(row.header.id)) return true
    seen.add(row.header.id)
    const own = { ...row.state, children: {} }
    const activeJob = jobs?.list(row.header.id).some((job: { status: string }) => ['running','stopping'].includes(job.status))
    const children = Object.entries(row.state.children).some(([id, pending]) => {
      const child = this.rows.get(SessionId(id))
      if (child && (agents.get(child.header.id)?.status === 'running' || this.attentionOf(child, agents, jobs, memo, new Set(seen)))) return true
      return pending && (!child?.known || this.invalid.has(SessionId(id)))
    })
    const attention = agents.get(row.header.id)?.status === 'running' || !!activeJob || row.activityResponsibility === true || activityAttention(own) || children
    memo.set(row.header.id, attention); return attention
  }
  isRecent(row: ActivityRow, cutoff = Date.now() - this.config.recentWindowMs): boolean {
    return row.state.activityAt >= cutoff || this.attentionOf(row, this.ctx.agents, this.ctx.get('jobs'))
  }

  /** Header-only descendants of returned roots, separate from visible list membership. */
  descendants(roots: ReadonlySet<SessionId>, allows: (id: SessionId) => boolean): ActivityRow[] {
    const result: ActivityRow[] = []
    const sessions = this.ctx.sessions
    for (const row of this.rows.values()) {
      if (row.header.origin !== 'subagent' || !allows(row.header.id)) continue
      let header: SessionHeader | undefined = row.header
      const seen = new Set<SessionId>()
      while (header?.origin === 'subagent' && header.parentSession && !seen.has(header.id)) { seen.add(header.id); header = this.rows.get(header.parentSession)?.header ?? sessions.get(header.parentSession)?.header }
      if (header && roots.has(header.id)) result.push(row)
    }
    return result
  }

  private makeCursor(key: string, offset: number): string {
    const payload = `${key}.${offset}`
    return `${payload}.${createHmac('sha256', this.cursorKey).update(payload).digest('base64url')}`
  }

  private restoreCut(cursor: string, mode: PageCut['mode'], scope: string, allows: (id: SessionId) => boolean) {
    const match = cursorPattern.exec(cursor)
    if (!match) throw invalidCursor()
    const key = match[1] ?? '', offset = Number(match[2]), cut = this.cuts.get(key)
    if (cut === undefined || cut.mode !== mode || cut.scope !== scope
      || cut.expiresAt < Date.now() || cut.source !== this.persistence?.identity
      || offset < 1 || offset >= cut.candidates.length || !timingSafeEqual(Buffer.from(cursor), Buffer.from(this.makeCursor(key, offset)))
      || !cut.visible.every(allows)) throw invalidCursor()
    return { key, offset, cut }
  }

  private storeCut(cut: PageCut): string {
    // Bound retained identities as well as cursor count. A newer cut can evict any older cut.
    if (cut.visible.length > MAX_CUT_IDENTITIES) throw new RemoteError('gateway/bad-request', 'This Session directory is too large to page as one snapshot.', {})
    let identities = cut.visible.length
    for (const [key, previous] of this.cuts) {
      if (previous.expiresAt < Date.now()) this.cuts.delete(key)
      else identities += previous.visible.length
    }
    for (const [key, previous] of this.cuts) {
      if (this.cuts.size < MAX_PAGE_CUTS && identities <= MAX_CUT_IDENTITIES) break
      this.cuts.delete(key)
      identities -= previous.visible.length
    }
    const key = randomBytes(16).toString('base64url')
    this.cuts.set(key, cut)
    return key
  }

  private indexState(): IndexPage['indexState'] {
    // A failed historical read waits for reconciliation. Clients can stop polling a stalled row.
    for (const [id, retry] of this.rebuildRetries) {
      const row = this.rows.get(id)
      if (row && row.header.origin !== 'subagent' && (row.formatStatus === 'migration-required' || retry.delay === 30_000)) return 'error'
    }
    return this.fault ? 'error' : this.scanned && ![...this.rows.values()].some(row => row.header.origin !== 'subagent' && (!row.known || this.invalid.has(row.header.id))) ? 'ready' : 'indexing'
  }

  /** Freeze membership and order per cursor; summary fields and authorization remain current. */
  async page(request: IndexPageRequest, allows: (id: SessionId) => boolean, signal?: AbortSignal): Promise<IndexPage> {
    await this.initialize(); this.currentPersistence(); signal?.throwIfAborted()
    const mode = request.mode ?? 'recent', limit = request.limit ?? (mode === 'all' ? 10000 : 50)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > (mode === 'all' ? 10000 : 200)) throw new RemoteError('gateway/bad-request', 'Session list limit is out of range.', {})
    if ((request.currentSessionIds?.length ?? 0) > 32) throw new RemoteError('gateway/bad-request', 'Too many current Session ids.', {})
    const current = new Set(request.currentSessionIds ?? [])
    const scope = JSON.stringify([request.includeSubagents === true, [...current].sort()])
    if (request.cursor !== undefined) {
      const { key, offset, cut } = this.restoreCut(request.cursor, mode, scope, allows)
      const rows: ActivityRow[] = []
      let next = offset
      for (; next < cut.candidates.length && rows.length < limit; next++) {
        const identity = cut.candidates[next]
        if (identity === undefined) break
        const row = this.rows.get(identity.id)
        if (row?.header.createdAt === identity.createdAt && !this.invalid.has(identity.id)) rows.push(row)
      }
      return { rows, recentIds: cut.recentIds, historyCount: cut.historyCount, indexState: this.indexState(),
        ...(next < cut.candidates.length ? { nextCursor: this.makeCursor(key, next) } : {}) }
    }
    if (mode === 'all' && !this.scanned) await this.reconcile()
    signal?.throwIfAborted()
    const persistence = this.persistence
    const cache = this.ctx.get('sessionProjectionCache')
    const { sessions, agents } = this.ctx
    const jobs = this.ctx.get('jobs')
    for (const id of current) {
      signal?.throwIfAborted()
      if (!allows(id) || this.rows.has(id) && !this.invalid.has(id)) continue
      const options = signal ? { signal } : undefined
      const snapshot = await persistence?.stat(id, options)
      if (snapshot) { this.acceptHint(snapshot, cache); this.queue.add(id); this.scheduleWorker() }
    }
    const available = [...this.rows.values()].filter(row => allows(row.header.id) && (request.includeSubagents === true || row.header.origin !== 'subagent') && (!this.invalid.has(row.header.id) || sessions.get(row.header.id)))
    const memo = new Map<SessionId, boolean>(), cutoff = Date.now() - this.config.recentWindowMs
    const mandatory = new Set<SessionId>(), recentIds = new Set<SessionId>()
    for (const row of available) {
      const id = row.header.id
      if (this.attentionOf(row, agents, jobs, memo) || current.has(id)) mandatory.add(id)
      if (mandatory.has(id) || row.state.activityAt >= cutoff) recentIds.add(id)
    }
    const priorityOrder = (a: ActivityRow, b: ActivityRow) =>
      Number(mandatory.has(b.header.id)) - Number(mandatory.has(a.header.id)) || order(a, b)
    const history = available.filter(row => !recentIds.has(row.header.id))
    const pinned = mode === 'recent' ? available.filter(row => mandatory.has(row.header.id)).sort(order) : []
    const candidates = mode === 'history' ? history.sort(order) : mode === 'all' ? available.sort(priorityOrder)
      : available.filter(row => recentIds.has(row.header.id) && !mandatory.has(row.header.id)).sort(order)
    const rows = [...pinned, ...candidates.slice(0, limit)]
    let nextCursor: string | undefined
    if (candidates.length > limit) {
      const key = this.storeCut({ mode, scope, source: this.persistence?.identity, expiresAt: Date.now() + CURSOR_LIFETIME_MS,
        visible: available.map(row => row.header.id),
        candidates: candidates.map(({ header: { id, createdAt } }) => ({ id, createdAt })),
        historyCount: history.length, recentIds,
      })
      nextCursor = this.makeCursor(key, limit)
    }
    return { rows, recentIds, historyCount: history.length, indexState: this.indexState(), ...(nextCursor ? { nextCursor } : {}) }
  }
}
