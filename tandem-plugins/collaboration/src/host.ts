import { safeError } from '@deepseek-ai/dsh-util-values'
/** Host-owned lifecycle, immutable tree reads and permission-checked actions. */
import { setImmediate as yieldNow } from 'node:timers/promises'
import { snapshotDelta } from './snapshot-delta.ts'
import { ColdIndex, inspectionGroups, isInactive, type ColdSummary } from './perf.ts'
import { isExternalTurnEventType, type SubagentCatalogEntry, type SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'
import { Service, type Context } from '@deepseek-ai/cordis'
import { resolve } from 'node:path'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Session, SessionId, SessionSeq, appendPluginRecord, type SessionHeader, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, userInputBody, type UserMessage } from '@deepseek-ai/dsh-llm'
import { TaskCheckpointRequiredError } from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-workspace'
import type { CollabSnapshot, CollabNode, CollabAnswerInput, CollabActionResult, CollabInspectionFailure } from './collab-snapshot.ts'
import { TaskFiles, taskArtifactGuide } from './task-files.ts'
import { summarizeChildWaits, foldNode } from './snapshot.ts'
import { factEvents } from './fact-events.ts'
import { setIdleWait } from './task-facts.ts'
import { mapQuestions } from './questions.ts'
import { MANAGED_TASK_BYTES, replaceTaskFile, TaskDigestPattern, type TaskCoordinate, type TaskUpdateRequest, type TaskUpdateResult } from './task-cas.ts'
import { managerReportGuard } from './manager-report.ts'
import { position, delegationParent } from './authority.ts'
import { foldInspection } from './inspection-fold.ts'
import { Inspector, inspectionDeadline, inspectionFailure, type InspectionReceipt, type InspectionRecord } from './inspection.ts'
import { systemClock, type Clock } from './clock.ts'
import { object } from './util.ts'
import { externalNode, externalInspection } from './external-status.ts'
import { TreeOwner } from './tree-owner.ts'
import type { TreeCommit } from './tree-index.ts'
import type { CollabChildrenInput, CollabDetailInput, CollabTarget } from './tree-wire.ts'
import { restrictWorker, type PermissionConfig } from './tool-permissions.ts'
import { cardCoverage, isBrowserInput, recordCardReview, taskAttempt } from './task-dialogue.ts'
import { handoffCard, type HandBackRequest, type HandBackResult } from './task-handoff-host.ts'
import { checkpointBlocked, checkpointWorkSeq, recordHumanTaskCheckpoint, recordTaskCheckpoint, taskCheckpointCoverage } from './task-checkpoint-receipt.ts'
import { taskReviewNotice } from './parent-report.ts'
import { staleWorkload, workloadFields, type WorkloadMeasurement } from './workload.ts'
export interface CollaborationConfig extends PermissionConfig {
  dataDir: string; maxManagers: number; executorQuietMs: number; managerQuietMs: number; streamSilentMs: number
  retryContinuousMs: number; tickMs: number; inspectionOperationMs?: number; recoveringMs: number; clientPollMs: number
  inactiveAfterMs?: number; snapshotTtlMs?: number; coldIndexSize?: number; summaryBackgroundMs?: number; topologyConcurrency?: number
  treeColdConcurrency?: number; treeColdPerRoot?: number; treeRetryMs?: number; treeDetailCacheMs?: number; treeReadDeadlineMs?: number; treeBuildDeadlineMs?: number
}
interface ResultRecord { schemaVersion: 1; nodeId: string; status: string; at: number }
function parentTaskEvidence(tasks: TaskFiles, session: Session): ColdSummary['taskEvidence'] {
  const task = tasks.observed(session)
  return task && !task.stale && task.validation === undefined ? { rootId: task.fields.rootSessionId, revision: task.revision, subtasks: task.fields.subtasks } : undefined
}
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:hypo-collab/result': ResultRecord } }
declare module '@deepseek-ai/dsh-llm' { interface MessageSourceMap { 'collab-task-validation': { kind: 'collab-task-validation' } } }
declare module '@deepseek-ai/cordis' { interface Events { 'api-session/retain-idle'(session: Session, next: () => Promise<boolean>): Promise<boolean> } interface Context { collaborationHost: CollaborationHost; collaborationClock: Clock }
  interface Events { 'fs/text-mutation'(mutation: { displayPath: string; targetKey: string; content: string; actor: object | undefined; signal: AbortSignal | undefined; verifyUnchanged: () => Promise<void>; acknowledgeCommitted?: () => void }, next: () => Promise<void>): Promise<void> } }
export class CollaborationHost extends Service {
  readonly tasks: TaskFiles
  readonly inspector: Inspector
  private readonly tree: TreeOwner
  private readonly coldIndex: ColdIndex
  private readonly viewed = new Map<string, number>()
  private readonly snapshots = new Map<string, { epoch: number; cached?: { at: number; epoch: number; value: CollabSnapshot } }>()
  private readonly coldReads = new Map<string, Promise<Session>>()
  private readonly pendingSummaries = new Set<Promise<void>>()
  private readonly rebuilding = new Map<SessionId, SessionId>()
  private rebuildingTask?: Promise<void>
  private readonly rebuildErrors = new Map<string, string>()
  private readonly delivered = new Map<string, CollabSnapshot>()
  private readonly processStartedAt = Date.now() - process.uptime() * 1000
  private revision = Date.now() * 1000
  private ticking?: Promise<void>
  private readonly inspectionLifetime = new AbortController()
  private readonly stream = new Map<string, { requestSince?: number; lastOutput?: number }>()
  private readonly activeParents = new Map<string, { parent: SessionId; kind: 'main' | 'manager' | 'worker' }>()
  private readonly externalParents = new Map<string, SessionId>()
  private readonly pendingTaskReviews = new Set<SessionId>()
  private readonly checkpointRecoveryErrors = new WeakMap<Agent, string>()
  constructor(ctx: Context, readonly config: CollaborationConfig, readonly clock: Clock = ctx.get('collaborationClock') ?? systemClock) {
    super(ctx, 'collaborationHost')
    this.tasks = new TaskFiles(config.dataDir, () => clock.now())
    this.tree = new TreeOwner(ctx, config, this.tasks, () => clock.now())
    this.coldIndex = new ColdIndex(config.dataDir, config.coldIndexSize ?? 4096)
    this.inspector = new Inspector(clock, config, {
      persist: async (id, record, signal) => {
        // Cold-node episodes live on a writable ancestor; nodeId remains the inspected identity.
        const owner = await this.writableAncestor(this.externalParents.get(id) ?? SessionId(id), signal)
        signal.throwIfAborted()
        const last = owner.session.snapshotEvents(owner.session.inheritedEventCount).findLast(event => String(event.type) === 'plugin:hypo-collab/inspection' && object(event.data).nodeId === id)
        if (!last || JSON.stringify(last.data) !== JSON.stringify(record)) appendPluginRecord(owner.session, 'plugin:hypo-collab/inspection', record)
        if (!await ctx.sessions.flush(owner.session)) throw new Error('inspection record has no durability listener')
      },
      deliver: async (id, recipient, content, effectId, signal) => {
        try {
          const sender = ctx.agents.get(SessionId(id)) ?? (await this.writableAncestor(this.externalParents.get(id) ?? await this.rootId(SessionId(id), signal), signal))
          const options = { signal, kind: 'report' as const, reportKind: 'inspection', systemNotice: '协作巡检', effectId }
          await ctx.subagents.sendMessage(sender, SessionId(recipient), [{ type: 'text', text: content }], options)
        } catch (error) {
          signal.throwIfAborted()
          if (['NOT_CONTINUABLE', 'UNAUTHORIZED', 'PARENT_UNAVAILABLE'].includes(String(object(error).code))) return { state: 'not-admitted' }
          throw error
        }
        return this.inspectionReceipt(SessionId(recipient), effectId, signal)
      },
      lookup: (recipient, effectId, signal) => this.inspectionReceipt(SessionId(recipient), effectId, signal),
    })
    ctx.on('api-session/retain-idle', async (session, next) => {
      if (await next()) return true
      const root = this.coldIndex.rows.get(session.id)
      if (!root || root.revision !== `live:${session.seq}` || root.attention || !root.settled) return true
      const pending = [...root.children], seen = new Set<string>()
      while (pending.length) {
        const child = pending.pop()!
        if (seen.has(child.id)) continue
        seen.add(child.id)
        if (child.mode === 'external' || this.ctx.sessions.get(child.id)) return true
        const row = this.coldIndex.rows.get(child.id)
        if (!row || !row.settled || row.attention || (this.viewed.get(child.id) ?? 0) > this.clock.now()) return true
        const stored = await this.ctx.get('sessionPersistence')?.stat(child.id)
        if (!stored || row.revision !== String(stored.revision)) return true
        const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: child.id }, () => Promise.resolve([]))
        if (activity.length) return true
        pending.push(...row.children)
      }
      return false
    })
    ctx.on('agent/created', async ({ agent }) => {
      this.tree.mark(agent.session, true)
      this.invalidateSession(agent.session)
      restrictWorker(ctx, agent, () => this.config)
      this.inspector.restore(agent.id, () => this.inspectionEvents(agent.session, ctx.sessions.list()))
      if (!delegationParent(agent.session.header)) return
      const manager = position(agent.session.header) === 'manager'
      let root: SessionId
      try { root = await this.rootId(agent.id) }
      catch (error) {
        if (manager) throw error
        ctx.logger.warn('task card owner lineage unavailable for %s: %s', agent.id, String(error))
        return
      }
      await this.tasks.initialize(agent.session, root)
      if (!await ctx.sessions.flush(agent.session)) throw new Error('Task card durability is unavailable')
      const prompt = agent.ctx.get('systemPrompt')
      if (!prompt) return
      const path = this.tasks.path(root, agent.id)
      agent.ctx.effect(() => prompt.context({ name: 'hypo-collab:task-file', order: 126, required: true, interpolate: false,
        text: manager
          ? `任务卡：${path}（用 collab_status 读版本，用 collab_update_task 更新。改正文可用 write/edit 并递增 revision）。\n${taskArtifactGuide}`
          : `任务卡：${path}（交回前可用 collab_status 读版本，用 collab_update_task 记录产物和状态）。` }), 'hypo-collab: logged owner task-file hint')
    }, { global: true })
    ctx.on('agent/inbox/inserted', ({ agent, message }) => this.recoverCheckpointOnInput(agent, message), { global: true })
    ctx.on('agent/pre-step', async ({ agent, signal, messages }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || !delegationParent(agent.session.header)) return decision
      const human = decision.messages.findLast(message => messages.some(input => input.id === message.id && isBrowserInput(input)) && isBrowserInput(message))
      if (!human) return decision
      if (!this.tasks.observed(agent.session) && !this.tasks.card(agent.session)) {
        await this.tasks.initialize(agent.session, await this.rootId(agent.id, signal))
        if (!await ctx.sessions.flush(agent.session)) return decision
      }
      return { ...decision, messages: [...decision.messages, taskReviewNotice(human, this.tasks.observed(agent.session))] }
    }, { global: true })
    ctx.on('subagent/result-workload', owner => {
      if ('session' in owner) return this.frozenWorkload(owner.session)
      const events = owner.parent.ownEvents()
      const terminal = owner.terminal
      const node = externalNode({ id: owner.childId, parentId: owner.parent.id }, terminal === undefined ? events : [...events, {
        type: 'subagent/external-turn', seq: SessionSeq(owner.parent.seq), time: terminal.at, data: terminal,
      }], owner.parent.id)
      return node.workloadText === undefined ? undefined : {
        ...(node.workload === undefined ? {} : { workload: { ...node.workload } }), workloadText: node.workloadText,
      }
    }, { global: true })
    ctx.on('subagent/task-handoff-completed', async info => {
      const signal = this.inspectionLifetime.signal
      const owner = await this.completedOwner(info.childId, info.activationId, signal)
      if (!owner) return false
      const candidate = await this.completionCardFromOwner(owner, info.outcome, signal)
      if (!candidate) return false
      const { recipientId, rootId, session, accepted } = candidate
      const result = await this.deliverCard(session, rootId, recipientId, accepted, 'task-completed', this.inspectionLifetime.signal)
      if (result.status === 'unconfirmed') {
        throw new Error(`Terminal task card handoff not confirmed for ${info.childId}: ${result.status}`)
      }
      return result.status === 'delivered' || result.status === 'duplicate'
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      this.tree.mark(agent.session, true, true)
      this.invalidateSession(agent.session)
      this.stream.delete(agent.id)
      const update = (async () => {
        const children = ctx.get('sessionProjections')?.snapshot(agent.session, ['subagentCatalog']).values.subagentCatalog ?? []
        const stored = await ctx.get('sessionPersistence')?.stat(agent.id)
        this.remember(agent.session, stored ? String(stored.revision) : `live:${agent.session.seq}`, children)
      })()
      this.pendingSummaries.add(update)
      void update.catch(error => ctx.logger.warn('terminal summary unavailable %s: %s', agent.id, String(error))).finally(() => this.pendingSummaries.delete(update))
    }, { global: true })
    ctx.effect(() => ctx.userQuestions.subscribe((session, batches) => {
      this.tree.mark(session, false, true)
      this.revision++
      this.invalidateSession(session)
      // Ordinary messages and tool results also notify this subscriber. Their new seq
      // already invalidates the cold summary. Rebuild immediately for question transitions.
      if (batches.length || this.coldIndex.rows.get(session.id)?.questions?.length) {
        this.remember(session, `live:${session.seq}`, ctx.get('sessionProjections')?.snapshot(session, ['subagentCatalog']).values.subagentCatalog ?? [])
      }
    }), 'hypo-collab: committed decision queue revisions')
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (frame.type === 'start') this.stream.set(agent.id, { requestSince: clock.now(), lastOutput: clock.now() })
      else if (frame.type === 'end') this.stream.delete(agent.id)
      else {
        const chunk = frame.chunk
        if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.length || chunk.type === 'tool-call-delta' && (chunk.name || chunk.argumentsDelta)) {
          const state = this.stream.get(agent.id); if (state) state.lastOutput = frame.time
        }
      }
    }, { global: true })
    ctx.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      if (decision.kind !== 'allow') return decision
      const reason = await managerReportGuard(ctx, this, exec)
      return reason ? { kind: 'deny', reason } : decision
    }, { global: true })
    ctx.on('fs/text-mutation', async ({ displayPath, targetKey, content, actor, signal, verifyUnchanged, acknowledgeCommitted }, next) => {
      if (!await this.tasks.managesPath(displayPath, targetKey)) return next()
      const id = object(actor).id
      const agent = typeof id === 'string' ? ctx.agents.get(SessionId(id)) : undefined
      if (!agent || actor !== agent || position(agent.session.header) !== 'manager' || !delegationParent(agent.session.header)) throw new Error('此任务卡只能由负责的 Manager 用 collab_update_task 修改。')
      const root = await this.rootId(agent.id, signal)
      const path = this.tasks.path(root, agent.id)
      if (targetKey !== path || (displayPath !== path && await this.tasks.managesPath(displayPath))) throw new Error('此写入入口不能修改该任务卡；请用 collab_update_task。')
      await this.tasks.mutateText(agent.session, root, content, id => this.ownsTaskChild(agent, root, id, signal), () => ctx.sessions.flush(agent.session), async upgraded => {
        if (upgraded !== undefined) {
          await replaceTaskFile(path, upgraded, async () => { await verifyUnchanged(); signal?.throwIfAborted() })
        } else {
          await verifyUnchanged(); signal?.throwIfAborted(); await next()
        }
      }, signal, acknowledgeCommitted)
    }, { global: true })
    ctx.on('session/event', (session, event) => { this.invalidateSession(session); this.tree.event(session, event.type) }, { global: true })
    ctx.on('agent/status', ({ agent }) => { this.invalidateSession(agent.session); this.tree.mark(agent.session, false, true) }, { global: true })
    ctx.on('subagent/start', info => {
      const child = ctx.sessions.get(info.id)
      const parent = child && delegationParent(child.header)
      if (child && parent) this.activeParents.set(info.id, { parent, kind: position(child.header) })
    }, { global: true })
    ctx.on('subagent/end', info => {
      const identity = this.activeParents.get(info.id)
      this.activeParents.delete(info.id)
      const parent = identity && ctx.sessions.get(identity.parent)
      if (!parent) return
      const status = typeof info.stopReason === 'string' ? info.stopReason : String(object(info.stopReason).kind ?? 'error')
      // Managers own an explicit task file, and a continuable child's settled activation is an ordinary turn end; neither is task completion.
      if (status === 'completed' && (identity?.kind === 'manager'
        || ctx.get('sessionProjections')?.snapshot(parent, ['subagentCatalog']).values.subagentCatalog?.find(entry => entry.id === info.id)?.mode !== 'one-shot')) return
      appendPluginRecord(parent, 'plugin:hypo-collab/result', { schemaVersion: 1, nodeId: info.id, status, at: clock.now() })
      void ctx.sessions.flush(parent).catch(error => ctx.logger.warn('result persistence failed: %s', String(error)))
    }, { global: true })
    ctx.inject(['jobs'], scope => {
      scope.effect(() => scope.jobs.events.subscribe({ owners: 'all' }, event => {
        if (event.type !== 'output' && event.type !== 'progress' && event.job.owner) {
          const session = this.ctx.sessions.get(event.job.owner)
          if (session) this.tree.mark(session, false, true)
        }
      }), 'hypo-collab: committed job status')
    })
    ctx.effect(() => () => this.tree.close(), 'hypo-collab: drain scoped tree builds')
    ctx.effect(() => clock.every(config.tickMs, () => { void this.tick().catch(error => ctx.logger.warn('collaboration inspection failed: %s', String(error))) }), 'hypo-collab: mechanical inspection timer')
    ctx.effect(() => async () => { this.inspectionLifetime.abort(); await this.ticking?.catch(error => ctx.logger.warn('inspection disposed: %s', String(error))); await this.rebuildingTask; await Promise.allSettled(this.pendingSummaries); await this.coldIndex.flush() }, 'hypo-collab: drain pending inspection')
  }
  /** Subscribe to committed root changes; listeners never observe a partial transaction. */
  onTreeCommit(listener: (commit: TreeCommit) => void) { return this.tree.onCommit(listener) }
  /** Resolve a viewer's canonical lineage without restoring an Agent. */
  treeViewerRoot(viewer: string, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.viewerRoot(viewer, scoped)) }
  /** Validate a scoped resource before publication. */
  treeTargetAuthorized(input: CollabTarget, targetId: string, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.authorized(input, targetId, scoped)) }
  /** Return the epoch of an authorized parent for a followed baseline. */
  treeParentEpoch(input: CollabTarget, parentId: string, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.parentEpoch(input, parentId, scoped)) }
  /**
   * @param viewer - session whose ancestry determines the root and row capabilities.
   * @param signal - cancellation of this read.
   * @param mode - complete unary layer by default; follow sends a bounded head and schedules receipt hydration.
   * @returns Main, direct rows and the root's continuation cursor when needed.
   */
  first(viewer: string, signal?: AbortSignal, mode: 'complete' | 'follow' = 'complete') {
    return this.tree.withDeadline(signal, scoped => this.tree.first(viewer, scoped, mode))
  }
  /** Read one parent's immediate children and their page metadata. */
  children(input: CollabChildrenInput, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.children(input, scoped)) }
  /** Read only the selected node and its direct owner. */
  detail(input: CollabDetailInput, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.detail(input, scoped)) }
  /** Read lightweight counts without walking the tree. */
  firstBadge(viewer: string, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.badge(viewer, scoped)) }
  /** Read question bodies only for an explicit decision view. */
  questions(input: CollabTarget, signal?: AbortSignal) { return this.tree.withDeadline(signal, scoped => this.tree.questions(input, scoped)) }
  private inspectionEvents(session: Session, sessions: readonly Session[]): import('./util.ts').ObservedEvent[] {
    return sessions.flatMap(source => source.snapshotEvents(source.inheritedEventCount).filter(event => source.id === session.id || String(event.type) === 'plugin:hypo-collab/inspection' && object(event.data).nodeId === session.id)).sort((a,b) => a.time-b.time)
  }
  private async writableAncestor(id: SessionId, signal?: AbortSignal): Promise<Agent> {
    const visited = new Set<string>()
    let cursor = id
    for (;;) {
      signal?.throwIfAborted()
      if (visited.has(cursor)) throw new Error('cyclic session ancestry')
      visited.add(cursor)
      const live = this.ctx.agents.get(cursor)
      if (live) return live
      const header = await this.header(cursor, signal)
      const parent = delegationParent(header)
      if (!parent) throw new Error('inspection has no writable live ancestor')
      cursor = parent
    }
  }
  private async inspectionReceipt(recipient: SessionId, effectId: string, signal: AbortSignal): Promise<InspectionReceipt> {
    const find = (events: readonly SessionEvent[]) => {
      for (const event of events) {
        const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : []
        for (const value of messages) {
          const message = object(value), source = object(message.source), messageMeta = object(source.message), attribution = object(message.attributionV1)
          if (source.effectId === effectId && (source.kind === 'agent-message' && messageMeta.target === recipient || source.kind === 'subagent-system-notice' && attribution.recipientSessionId === recipient && attribution.senderKind === 'system')) return message
        }
      }
      return undefined
    }
    const live = this.ctx.sessions.get(recipient)
    if (live) {
      const receipt = find(live.snapshotEvents(live.inheritedEventCount))
      const messageId = object(object(receipt?.source).message).messageId ?? receipt?.id
      if (typeof messageId !== 'string' || !await this.ctx.sessions.flush(live)) return { state: 'unknown' }
      signal.throwIfAborted()
      return { state: 'accepted', messageId }
    }
    // The live writer is gone; inspect the stored suffix without waking the recipient.
    const store = this.ctx.get('sessionPersistence')
    if (!store || !await store.stat(recipient, { signal })) return { state: 'unknown' }
    await using reader = await store.open(recipient, 'read', { signal })
    const receipt = find((await reader.read(reader.inheritedEventCount, undefined, { signal })).events)
    const messageId = object(object(receipt?.source).message).messageId ?? receipt?.id
    return typeof messageId === 'string' ? { state: 'accepted', messageId } : { state: 'unknown' }
  }
  /** Resolve true ancestry without waking an Agent or trusting the browser's root claim.
   * @param id - viewer or detail session.
   * @param signal - when present, cancel metadata reads for this caller only.
   * @returns the root id established by the session headers.
   */
  async rootId(id: SessionId, signal?: AbortSignal): Promise<SessionId> {
    const visited = new Set<string>()
    let cursor = id
    for (;;) {
      if (visited.has(cursor)) throw new Error('cyclic session ancestry')
      visited.add(cursor)
      const header = await this.header(cursor, signal)
      signal?.throwIfAborted()
      const parent = delegationParent(header)
      if (!parent) return cursor
      cursor = parent
    }
  }
  private async header(id: SessionId, signal?: AbortSignal): Promise<SessionHeader> {
    signal?.throwIfAborted()
    const live = this.ctx.sessions.get(id)
    if (live) return live.header
    const stored = await this.ctx.get('sessionPersistence')?.stat(id, { signal })
    signal?.throwIfAborted()
    if (stored) return stored.header
    using observation = await this.ctx.sessionQuery.observeSession(id, { projectionMode: 'none', signal })
    return observation.header
  }
  private async acquireOwner(id: SessionId, signal: AbortSignal): Promise<{ agent: Agent; release(): void }> {
    const existing = this.ctx.agents.get(id)
    const runtime = this.ctx.subagents as typeof this.ctx.subagents & { acquireLive?: (requester: Agent | undefined, id: SessionId, signal: AbortSignal) => Promise<{ agent: Agent; release(): void }> }
    let acquired: { agent: Agent; release(): void } | undefined
    try { acquired = await runtime.acquireLive?.(undefined, id, signal) }
    catch (error) { if (object(error).code === 'ROOT_NOT_LIVE') throw new Error('请先打开主会话，再提交答复或发送消息。', { cause: error }); throw error }
    // Retain even an already-live Agent: a previous stage-only hold may be closing its idle activation.
    if (!acquired && existing) return { agent: existing, release() {} }
    if (!acquired) throw new Error('open the conversation to restore it before submitting answers or messages')
    return acquired
  }
  /** Observe cold logs once per operation; only lightweight metadata survives inactive reads. */
  private async readSession(id: SessionId, loaded?: Map<string, Session>, signal?: AbortSignal): Promise<Session> {
    signal?.throwIfAborted()
    const live = this.ctx.sessions.get(id) ?? loaded?.get(id)
    if (live) return live
    if (signal) {
      using observation = await this.ctx.sessionQuery.observeSession(id, { signal })
      signal.throwIfAborted()
      const session = Session.fromRestore(id, observation.events, observation.header, observation.inheritedEventCount, 'shared-frozen')
      this.remember(session, String(observation.revision), observation.projections?.values.subagentCatalog ?? [])
      loaded?.set(id, session)
      return session
    }
    let pending = this.coldReads.get(id)
    if (!pending) {
      pending = (async () => {
        using observation = await this.ctx.sessionQuery.observeSession(id)
        const session = Session.fromRestore(id, observation.events, observation.header, observation.inheritedEventCount, 'shared-frozen')
        this.remember(session, String(observation.revision), observation.projections?.values.subagentCatalog ?? [])
        return session
      })()
      this.coldReads.set(id, pending)
      void pending.finally(() => { if (this.coldReads.get(id) === pending) this.coldReads.delete(id) }).catch(() => { /* Every reader receives the same failure. */ })
    }
    const session = await pending
    loaded?.set(id, session)
    return session
  }
  private remember(session: Session, revision: string, children: SubagentCatalogEntry[]): ColdSummary {
    const own = session.snapshotEvents(session.inheritedEventCount), questions = mapQuestions(this.ctx.userQuestions.query(session))
    const task = this.tasks.card(session), evidence = foldInspection(own, session.header.createdAt, !!delegationParent(session.header))
    const node = foldNode({ header: session.header, events: own, viewer: '', questions, parentEvents: [], ...(task ? { task } : {}) })
    let inbox = 0, goal = false, schedule = false, continuity = false
    for (const event of own) {
      const d = object(event.data)
      if (event.type === 'agent/inbox/spliced') inbox += (Array.isArray(d.inserted) ? d.inserted.length : 0) - (typeof d.removedCount === 'number' ? d.removedCount : 0)
      if (String(event.type) === 'goal/change') goal = d.operation !== 'clear' && !['complete', 'blocked', 'paused'].includes(String(object(d.goal).phase))
      // Historical reminders and continuity responsibilities are kept conservative; current schedule owners also participate in the activity waterfall.
      if (String(event.type) === 'schedule/change') schedule = true
      if (String(event.type).startsWith('continuity/')) continuity = true
    }
    const lastBoundary = own.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
    // Terminal facts end responsibility; an idle continuable node is cold-admittable but stays watched while its evidence is still responsible.
    const terminal = ['delivered', 'cancelled', 'failed'].includes(node.taskFacts?.outcome ?? '')
      || position(session.header) === 'main' && lastBoundary?.type === 'turn/end'
      || node.execution?.lastRunOutcome === 'completed' && node.execution.phase === 'idle' && !['in_progress', 'blocked'].includes(task?.status ?? '')
    const settled = terminal || node.state === 'idle'
    const attention = inbox > 0 || goal || schedule || continuity || !!node.parentQuestion || questions.some(q => ['open','continued','partial','answer-queued'].includes(q.status)) || (!terminal && evidence.responsible)
    const inspections = own.filter(e => String(e.type) === 'plugin:hypo-collab/inspection')
    const summary: ColdSummary = { revision, header: session.header, children, lastActivity: evidence.lastActivity, settled, attention,
      inspections, questions, factEvents: factEvents(own), taskEvidence: parentTaskEvidence(this.tasks, session), taskValidation: task?.validation, externalNodes: Object.fromEntries(children.filter(child => child.mode === 'external').map(child => [child.id, externalNode({ ...child, parentId: session.id }, own, '')])), node: { id: node.id, parentId: node.parentId, kind: node.kind, label: node.label, state: node.state, startedAt: node.startedAt,
        role: node.role, endedAt: node.endedAt, lastActivityAt: evidence.lastActivity, backend: node.backend, activity: [], capabilities: node.capabilities, childAddress: node.childAddress, stateDetail: '详情按需加载', ...(node.lastAction ? { lastAction: { ...node.lastAction, text: '' } } : {}) } }
    this.coldIndex.put(summary)
    return summary
  }
  private async summary(id: SessionId, loaded: Map<string, Session>): Promise<ColdSummary> {
    await this.coldIndex.load()
    const live = this.ctx.sessions.get(id)
    if (live) {
      const revision = `live:${live.seq}`, previous = this.coldIndex.rows.get(id)
      if (previous?.revision === revision) return previous
      const children = await this.ctx.subagents.listChildren(id)
      return this.remember(live, revision, children)
    }
    const stored = await this.ctx.get('sessionPersistence')?.stat(id), previous = this.coldIndex.rows.get(id)
    if (stored && previous?.revision === String(stored.revision)) return previous
    const session = await this.readSession(id, loaded)
    return this.coldIndex.rows.get(id) ?? this.remember(session, String(stored?.revision), [])
  }
  private async inactiveIds(catalog: readonly SubagentDescendantListEntry[], loaded: Map<string, Session>, verified: ReadonlySet<string>): Promise<Set<string>> {
    const protectedIds = new Set<string>()
    for (const [id, until] of this.viewed) { if (until > this.clock.now()) protectedIds.add(id); else this.viewed.delete(id) }
    for (const session of this.ctx.sessions.list()) protectedIds.add(session.id)
    for (const row of catalog) {
      const summary = row.kind === 'diagnostic' || !verified.has(row.id) ? undefined : this.coldIndex.rows.get(row.id)
      if (!summary || !isInactive(summary, this.clock.now(), this.config.inactiveAfterMs ?? 172800000, false)) protectedIds.add(row.id)
      if (protectedIds.has(row.id)) continue
      const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: row.id }, () => Promise.resolve([]))
      if (activity.length || this.ctx.get('jobs')?.list(row.id).some(job => ['running','stopping'].includes(job.status))) protectedIds.add(row.id)
    }
    const byId = new Map(catalog.map(row => [row.id, row]))
    for (const id of [...protectedIds]) {
      let cursor = byId.get(SessionId(id))?.parentId
      const visited = new Set<string>()
      while (cursor && !visited.has(cursor)) { visited.add(cursor); protectedIds.add(cursor); cursor = byId.get(cursor)?.parentId }
    }
    const inactive = new Set(catalog.filter(row => row.kind !== 'diagnostic' && !protectedIds.has(row.id) && this.coldIndex.rows.has(row.id)).map(row => row.id))
    for (const id of inactive) loaded.delete(id)
    return inactive
  }
  async poll(sessionId: string, detailIds: readonly string[] = [], afterRevision?: number, signal?: AbortSignal): Promise<CollabSnapshot | import('./snapshot-delta.ts').CollabDelta> {
    const previous = this.delivered.get(sessionId), snapshot = await this.tree.withDeadline(signal, scoped => this.snapshot(sessionId, detailIds, scoped))
    signal?.throwIfAborted()
    this.delivered.delete(sessionId); this.delivered.set(sessionId, snapshot)
    if (this.delivered.size > 128) this.delivered.delete(this.delivered.keys().next().value!)
    return previous && previous.revision === afterRevision ? snapshotDelta(previous, snapshot) : snapshot
  }
  /** Reading may converge a prior-process execution, but never a startup in this process. */
  private async reconcileExternalSessions(sessions: Session[], signal = this.inspectionLifetime.signal): Promise<void> {
    for (let index = 0; index < sessions.length; index++) {
      const session = sessions[index], latest = new Map<string, Record<string, unknown>>()
      for (const event of session.snapshotEvents(session.inheritedEventCount)) {
        const data = object(event.data), descriptor = object(data.descriptor)
        if (isExternalTurnEventType(event.type) && typeof descriptor.childId === 'string') latest.set(descriptor.childId, data)
      }
      if (![...latest.values()].some(data => data.status === 'running' && typeof data.at === 'number' && data.at < Date.now() - process.uptime() * 1000)) continue
      try { await this.ctx.subagents.reconcileExternal(session.id, signal) }
      catch (error) { if (object(error).code !== 'ROOT_NOT_LIVE') throw error }
      sessions[index] = await this.readSession(session.id, undefined, signal)
    }
  }
  private invalidateRoot(root: SessionId): void {
    const slot = this.snapshots.get(root)
    if (slot) slot.epoch++
  }
  private invalidateSession(session: Session): void {
    if (!this.snapshots.size) return
    let id = session.id, parent = delegationParent(session.header)
    const seen = new Set<SessionId>()
    while (parent && !seen.has(id)) {
      seen.add(id)
      id = parent
      const header = this.ctx.sessions.get(id)?.header ?? this.coldIndex.rows.get(id)?.header
      if (!header) {
        // A detached ancestor can still belong to a cached or currently building tree.
        for (const slot of this.snapshots.values()) {
          if (!slot.cached || slot.cached.value.nodes[id] || slot.cached.value.nodes[session.id]) slot.epoch++
        }
        this.invalidateRoot(id)
        return
      }
      parent = delegationParent(header)
    }
    this.invalidateRoot(id)
  }
  async snapshot(sessionId: string, detailIds: readonly string[] = [], signal?: AbortSignal): Promise<CollabSnapshot> {
    const current = SessionId(sessionId), root = await this.rootId(current, signal)
    signal?.throwIfAborted()
    let newlyViewed = !this.viewed.has(current)
    for (const id of detailIds) {
      if (await this.rootId(SessionId(id), signal) !== root) throw Object.assign(new Error('detail node is outside the reachable tree'), { code: 'collab-outside-tree' })
      if (!this.viewed.has(id)) newlyViewed = true
      this.viewed.set(id, this.clock.now() + this.config.clientPollMs * 3)
    }
    this.viewed.set(current, this.clock.now() + this.config.clientPollMs * 3)
    const slot = this.snapshots.get(root) ?? { epoch: 0 }
    this.snapshots.delete(root)
    this.snapshots.set(root, slot)
    const oldest = this.snapshots.keys().next().value
    if (this.snapshots.size > 64 && oldest !== undefined) this.snapshots.delete(oldest)
    const cached = slot.cached
    let snapshot: CollabSnapshot
    if (cached && this.clock.now() - cached.at < (this.config.snapshotTtlMs ?? 1500) && cached.epoch === slot.epoch && !newlyViewed) snapshot = cached.value
    else snapshot = await this.tree.sharedSnapshot(root, signal, async shared => {
      const epoch = slot.epoch
      const value = await this.buildSnapshot(root, shared)
      shared.throwIfAborted()
      slot.cached = { at: this.clock.now(), epoch, value }
      return value
    })
    signal?.throwIfAborted()
    if (newlyViewed && detailIds.some(id => snapshot.nodes[id]?.detailLevel !== 'full')) {
      this.snapshots.delete(root)
      snapshot = await this.snapshot(sessionId, detailIds, signal)
    }
    return { ...snapshot, currentSessionId: current, nodes: Object.fromEntries(Object.entries(snapshot.nodes).map(([id, node]) => [id, { ...node, current: id === current,
      capabilities: { ...node.capabilities, interrupt: node.parentId === current && (node.backend.kind === 'native' || node.state === 'running') } }])) }
  }
  /** Read headers and persisted catalogs only; a cache miss never restores a cold Session. */
  private async lightCatalog(root: SessionId, signal?: AbortSignal): Promise<{ catalog: SubagentDescendantListEntry[]; verified: Set<string>; partial: Set<string>; responsible: Set<string>; pendingCounts: Map<string, number>; headers: Map<string, SessionHeader> }> {
    await this.coldIndex.load()
    signal?.throwIfAborted()
    const catalog: SubagentDescendantListEntry[] = [], verified = new Set<string>(), partial = new Set<string>(), responsible = new Set<string>(), pendingCounts = new Map<string, number>(), headers = new Map<string, SessionHeader>()
    const visited = new Set<string>(), queue: { id: SessionId; parentId?: SessionId; depth: number; entry?: SubagentCatalogEntry }[] = [{ id: root, depth: 0 }]
    for (let offset = 0; offset < queue.length;) {
      const batch = queue.slice(offset, offset + (this.config.topologyConcurrency ?? 8)); offset += batch.length
      const results = await Promise.all(batch.map(async row => {
        if (visited.has(row.id)) return undefined
        visited.add(row.id)
        if (row.entry?.mode === 'external') return { row, children: [] as SubagentCatalogEntry[] }
        try {
          const live = this.ctx.sessions.get(row.id), stored = live ? undefined : await this.ctx.get('sessionPersistence')?.stat(row.id, { signal })
          const header = live?.header ?? stored?.header
          if (!header || row.parentId && delegationParent(header) !== row.parentId) throw new Error('creation ancestry unavailable or changed')
          headers.set(row.id, header)
          const revision = live ? `live:${live.seq}` : String(stored!.revision), summary = this.coldIndex.rows.get(row.id)
          if (summary?.revision === revision) { verified.add(row.id); return { row, children: summary.children } }
          partial.add(row.id)
          // A cached catalog is a topology hint only. It cannot attest terminal state.
          const block = live ? this.ctx.get('sessionProjections')?.snapshot(live, ['subagentCatalog', 'userQuestions']) : this.ctx.get('sessionProjectionCache')?.cachedSnapshot(header, ['subagentCatalog', 'userQuestions'])
          const questions = block?.values.userQuestions
          pendingCounts.set(row.id, questions?.batches ? questions.batches.reduce((sum, batch) => sum + (['open','continued','partial'].includes(batch.status) ? batch.questions.length : 0), 0) : questions?.active?.reduce((sum, batch) => sum + batch.questions.length, 0) ?? 0)
          if (questions?.active?.length || questions?.batches?.some(batch => ['open','continued','partial','answer-queued'].includes(batch.status))) responsible.add(row.id)
          return { row, children: block?.values.subagentCatalog ?? summary?.children ?? [] }
        } catch (error) {
          signal?.throwIfAborted()
          partial.add(row.id)
          this.rebuildErrors.set(row.id, safeError('collab-session-unavailable').message)
          return { row, children: [] as SubagentCatalogEntry[], failed: true }
        }
      }))
      signal?.throwIfAborted()
      for (const result of results) {
        if (!result) continue
        const { row, children } = result
        if (row.entry && row.parentId) {
          if (result.failed || row.entry.mode === 'unknown') catalog.push({ kind: 'diagnostic', id: row.id, parentId: row.parentId, depth: row.depth, reason: 'unavailable' })
          else catalog.push({ ...row.entry, kind: 'child', parentId: row.parentId, depth: row.depth, hasChildren: children.length > 0, activity: this.ctx.agents.get(row.id)?.status === 'running' ? 'running' : 'inactive' })
        }
        for (const entry of children) queue.push({ id: entry.id, parentId: row.id, depth: row.depth + 1, entry })
      }
      await yieldNow()
    }
    signal?.throwIfAborted()
    return { catalog, verified, partial, responsible, pendingCounts, headers }
  }
  /** One host-owned, paced queue; disposal cancels pending work and drains the current observation. */
  private rebuild(root: SessionId, ids: Iterable<string>): void {
    if (this.inspectionLifetime.signal.aborted) return
    for (const id of ids) if (this.rebuilding.size < (this.config.coldIndexSize ?? 4096)) this.rebuilding.set(SessionId(id), root)
    if (this.rebuildingTask || !this.rebuilding.size) return
    this.rebuildingTask = (async () => {
      await yieldNow()
      while (this.rebuilding.size && !this.inspectionLifetime.signal.aborted) {
        const [id, owner] = this.rebuilding.entries().next().value!
        this.rebuilding.delete(id)
        try {
          if (await this.rootId(id) !== owner) throw new Error('background node is outside the reachable tree')
          const summary = await this.summary(id, new Map())
          this.rebuildErrors.delete(id)
          for (const child of summary.children) if (child.mode !== 'external' && !this.coldIndex.rows.has(child.id) && this.rebuilding.size < (this.config.coldIndexSize ?? 4096)) this.rebuilding.set(child.id, owner)
          this.invalidateRoot(owner); this.revision++
        } catch (_error) { this.rebuildErrors.set(id, safeError('collab-session-unavailable').message); this.invalidateRoot(owner) }
        if (!this.inspectionLifetime.signal.aborted) await new Promise<void>(resolve => {
          const signal = this.inspectionLifetime.signal
          const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
          const timer = setTimeout(finish, this.config.summaryBackgroundMs ?? 25)
          signal.addEventListener('abort', finish, { once: true })
        })
      }
    })().finally(() => { this.rebuildingTask = undefined; this.rebuilding.clear() })
  }
  private async buildSnapshot(root: SessionId, signal: AbortSignal): Promise<CollabSnapshot> {
    const current = root, sessionId = root, loaded = new Map<string, Session>()
    const topology = await this.lightCatalog(root, signal), catalog = topology.catalog
    const rows = catalog.filter(row => row.kind === 'child' && row.mode !== 'external')
    const needed = new Set<string>([root])
    for (const [id, until] of this.viewed) if (until > this.clock.now()) needed.add(id)
    // Responsibility admission precedes every cold body read, including ancestors.
    const liveRows = await Promise.all(this.ctx.sessions.list().map(async live => ({ live, root: await this.rootId(live.id, signal) })))
    for (const { live, root: liveRoot } of liveRows) {
      if (liveRoot !== root) continue
      needed.add(live.id)
      let cursor = delegationParent(live.header)
      while (cursor) { needed.add(cursor); cursor = delegationParent(await this.header(cursor, signal)) }
    }
    for (const id of topology.responsible) needed.add(id)
    for (const row of catalog) if (row.kind === 'child' && row.mode === 'external') needed.add(row.parentId)
    for (const row of rows) {
      const summary = this.coldIndex.rows.get(row.id)
      const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: row.id }, () => Promise.resolve([]))
      if (summary?.attention || activity.length || this.ctx.get('jobs')?.list(row.id).some(job => ['running','stopping'].includes(job.status))) needed.add(row.id)
    }
    const byId = new Map(catalog.map(row => [row.id, row]))
    for (const id of [...needed]) {
      let cursor = byId.get(SessionId(id))?.parentId
      const seen = new Set<string>()
      while (cursor && !seen.has(cursor)) { seen.add(cursor); needed.add(cursor); cursor = byId.get(cursor)?.parentId }
    }
    const sessions: Session[] = [], unreadable = new Map<string, string>()
    for (const id of needed) {
      // Viewed ids from another tree never affect this root's shared build.
      signal.throwIfAborted()
      if (await this.rootId(SessionId(id), signal).catch(error => { signal.throwIfAborted(); return undefined }) !== root) continue
      try {
        const session = await this.readSession(SessionId(id), loaded, signal)
        if (this.ctx.sessions.get(session.id)) this.remember(session, `live:${session.seq}`, this.ctx.get('sessionProjections')?.snapshot(session, ['subagentCatalog']).values.subagentCatalog ?? [])
        sessions.push(session)
      } catch (_error) { signal.throwIfAborted(); unreadable.set(id, safeError('collab-session-unavailable').message) }
    }
    signal.throwIfAborted()
    await this.reconcileExternalSessions(sessions, signal)
    signal.throwIfAborted()
    const inactive = new Set(rows.filter(row => topology.verified.has(row.id) && !needed.has(row.id) && isInactive(this.coldIndex.rows.get(row.id)!, this.clock.now(), this.config.inactiveAfterMs ?? 172800000, false)).map(row => row.id))
    const questions = mapQuestions(this.ctx.userQuestions.queryTree(root, sessions))
    for (const id of topology.verified) if (!sessions.some(session => session.id === id)) for (const question of this.coldIndex.rows.get(id)?.questions ?? []) if (!questions.some(q => q.id === question.id)) questions.push(question)
    const nodes: Record<string, CollabNode> = {}
    const full = new Map(sessions.map(session => [session.id, session]))
    const parents = new Map<string, { events: readonly import('./util.ts').ObservedEvent[]; task?: ColdSummary['taskEvidence'] }>()
    const parentFacts = (id: SessionId | undefined) => {
      if (!id) return undefined
      const previous = parents.get(id)
      if (previous) return previous
      const live = full.get(id), cached = topology.verified.has(id) ? this.coldIndex.rows.get(id) : undefined
      const events = live ? live.snapshotEvents(live.inheritedEventCount) : cached?.factEvents
      if (!events) return undefined
      const value = { events, task: live ? parentTaskEvidence(this.tasks, live) : cached?.taskEvidence }
      parents.set(id, value)
      return value
    }
    const inputForParent = (id: string, parentId: SessionId | undefined) => {
      const parent = parentFacts(parentId)
      const subtask = parent?.task?.rootId === root ? parent.task.subtasks.find(task => task.childId === id) : undefined
      return { parentEvents: parent?.events, parentAcceptance: subtask && parent?.task ? { status: subtask.status, revision: parent.task.revision } : undefined }
    }
    for (const session of sessions) {
      const row = rows.find(r => r.id === session.id), own = session.snapshotEvents(session.inheritedEventCount), task = this.tasks.card(session)
      nodes[session.id] = foldNode({ header: session.header, events: own, viewer: sessionId, questions, ...(row ? { mode: row.mode, label: row.label } : {}),
        ...inputForParent(session.id, delegationParent(session.header)), agentStatus: this.ctx.agents.get(session.id)?.status, ...(task ? { task } : {}) })
      const health = this.inspector.health(session.id)
      if (health && health.state !== 'recovering' && !['done', 'cancelled', 'error'].includes(nodes[session.id].state)) nodes[session.id].health = health
    }
    for (const row of rows) {
      if (nodes[row.id]) continue
      const summary = this.coldIndex.rows.get(row.id)
      if (!summary?.factEvents || !topology.verified.has(row.id) || unreadable.has(row.id)) continue
      const { execution, taskFacts, acceptance, freshness, state, parentQuestion, endedAt } = foldNode({ header: summary.header, events: summary.factEvents, viewer: sessionId, questions,
        mode: row.mode, ...inputForParent(row.id, row.parentId), taskValidation: summary.taskValidation })
      nodes[row.id] = { ...summary.node, execution, taskFacts, acceptance, freshness, state, parentQuestion, endedAt,
        label: row.label ?? summary.node.label, childAddress: { parentSessionId: row.parentId, childSessionId: row.id, mode: row.mode }, capabilities: { open: true, send: row.mode === 'continuable', interrupt: false }, partial: ['detail-not-loaded'], stateDetail: inactive.has(row.id) ? '详情按需加载' : undefined }
    }
    // External IDs never enter the Session store. Only the catalog-verified direct parent's own suffix is authorized.
    for (const row of catalog) if (row.kind === 'child' && row.mode === 'external') {
      const parent = sessions.find(s => s.id === row.parentId)
      const cachedExternal = topology.verified.has(row.parentId) ? this.coldIndex.rows.get(row.parentId)?.externalNodes?.[row.id] : undefined
      const node = parent ? externalNode(row, parent.snapshotEvents(parent.inheritedEventCount), sessionId, { rootOnline: this.ctx.agents.get(root) !== undefined, processStartedAt: this.processStartedAt }) : cachedExternal ? { ...cachedExternal, capabilities: { ...cachedExternal.capabilities, interrupt: row.parentId === sessionId && cachedExternal.state === 'running' } } : externalNode(row, undefined, sessionId, { rootOnline: this.ctx.agents.get(root) !== undefined, processStartedAt: this.processStartedAt })
      if (!parent && cachedExternal) Object.assign(node, workloadFields(staleWorkload(node.workload)))
      const health = this.inspector.health(row.id)
      if (!node.external?.pendingReconciliation && health && health.state !== 'recovering' && (node.state === 'running' || node.state === 'unknown' || node.external?.cleanup)) node.health = health
      nodes[row.id] = node
    }
    // Unavailable native branches remain visible; no invented runtime/model facts.
    for (const row of catalog) if (!nodes[row.id]) nodes[row.id] = { id: row.id, parentId: row.parentId, kind: topology.headers.has(row.id) ? position(topology.headers.get(row.id)!) : this.coldIndex.rows.get(row.id)?.node.kind ?? 'worker', label: row.kind === 'child' ? row.label ?? row.id : this.coldIndex.rows.get(row.id)?.node.label ?? row.id, role: this.coldIndex.rows.get(row.id)?.node.role, lastActivityAt: this.coldIndex.rows.get(row.id)?.lastActivity,
      state: 'unknown', backend: row.kind === 'child' && row.mode === 'external' ? { kind: 'external', agent: 'external' } : { kind: 'native' }, activity: [], capabilities: { open: row.kind !== 'child' || row.mode !== 'external', send: false, interrupt: row.parentId === current }, startedAt: 0,
      ...(row.kind === 'child' && row.mode !== 'external' ? { childAddress: { parentSessionId: row.parentId, childSessionId: row.id, mode: row.mode } } : {}),
       partial: [unreadable.get(row.id) ?? this.rebuildErrors.get(row.id) ?? 'summary-pending'], detailLevel: 'unknown' }
    for (const manager of sessions) {
      const task = this.tasks.observed(manager)
      if (!task || task.stale || task.fields.rootSessionId !== root) continue
      for (const subtask of task.fields.subtasks) {
        const node = subtask.childId ? nodes[subtask.childId] : undefined
        if (!node || node.parentId !== manager.id) continue
        const dependencies = subtask.dependsOn.flatMap(id => { const dependency = task.fields.subtasks.find(s => s.id === id); return dependency?.childId && nodes[dependency.childId]?.parentId === manager.id ? [dependency.childId] : [] })
        if (dependencies.length) node.dependsOn = dependencies
        if (subtask.status === 'pending' && subtask.dependsOn.some(id => task.fields.subtasks.find(s => s.id === id)?.status !== 'completed')) setIdleWait(node, 'dependency', 'validated-parent-task-card')
      }
    }
    if (!nodes[current]) nodes[current] = { id: root, kind: 'main', label: root, state: 'unknown', backend: { kind: 'native' }, activity: [], capabilities: { open: true, send: false, interrupt: false }, startedAt: 0, partial: ['summary-pending'], detailLevel: 'unknown' }
    for (const node of Object.values(nodes)) node.detailLevel ??= sessions.some(s => s.id === node.id) || node.backend.kind === 'external' ? 'full' : 'summary'
    // Flush and rebuild run outside the first-screen request.
    this.rebuild(root, topology.partial)
    for (const node of Object.values(nodes)) {
      if (node.backend.kind === 'native') Object.assign(node, workloadFields(this.tree.readWorkload(SessionId(node.id), node.startedAt || undefined)))
      if (this.ctx.get('jobs')?.list(SessionId(node.id)).some(job => job.owner === node.id && ['running', 'stopping'].includes(job.status))) setIdleWait(node, 'background', 'jobs')
      if (!node.execution) {
        node.execution = { phase: 'unknown', evidence: { source: 'node-unavailable' } }
        node.taskFacts = { outcome: node.parentId ? 'open' : 'unassigned', evidence: { source: 'node-unavailable' } }
        node.acceptance = { status: 'unknown', evidence: { source: 'node-unavailable' } }
        const previous = this.snapshots.get(root)?.cached?.value.nodes[node.id]?.freshness
        node.freshness = { status: 'unknown', snapshotRevision: 0, observedAt: previous?.reasonCode === 'node-unavailable' ? previous.observedAt : this.clock.now(), reasonCode: 'node-unavailable' }
      }
    }
    summarizeChildWaits(nodes)
    for (const node of Object.values(nodes)) {
      const delivery = this.inspector.delivery(node.id)
      if (delivery) node.inspectionDelivery = delivery
    }
    const inspection = this.inspector.snapshot()
    if (inspection?.lastPass) inspection.lastPass = { ...inspection.lastPass,
      failedNodes: inspection.lastPass.failedNodes?.filter(failure => nodes[failure.id] !== undefined),
      failedTrees: inspection.lastPass.failedTrees?.filter(failure => failure.id === root || nodes[failure.id] !== undefined) }
    if (!nodes[current]) throw new Error('current session is outside the reachable tree')
    return { revision: ++this.revision, at: this.clock.now(), rootId: root, currentSessionId: current, nodes, questions, ...(inspection ? { inspection } : {}), source: 'host', partial: topology.partial.size || Object.values(nodes).some(node => node.state === 'unknown') ? ['topology-incomplete'] : undefined }
  }
  /** Counts read headers, projections and parent-owned external receipts, never cold body details. */
  badge(sessionId: string, signal?: AbortSignal): Promise<import('./collab-snapshot.ts').CollabBadgeSnapshot> {
    return this.tree.withDeadline(signal, scoped => this.legacyBadge(sessionId, scoped))
  }
  private async legacyBadge(sessionId: string, signal: AbortSignal): Promise<import('./collab-snapshot.ts').CollabBadgeSnapshot> {
    const root = await this.rootId(SessionId(sessionId), signal)
    signal?.throwIfAborted()
    const topology = await this.lightCatalog(root, signal)
    const liveRows = await Promise.all(this.ctx.sessions.list().map(async session => ({ session, root: await this.rootId(session.id, signal) })))
    signal?.throwIfAborted()
    const live = liveRows.filter(row => row.root === root).map(row => row.session), ids = new Set(topology.catalog.map(row => String(row.id)))
    for (const session of live) if (session.id !== root) ids.add(session.id)
    let running = 0, partial = topology.partial.size > 0
    for (const id of ids) {
      const row = topology.catalog.find(row => row.id === id)
      if (row?.kind === 'child' && row.mode === 'external') {
        const parent = live.find(session => session.id === row.parentId)
        const node = parent ? externalNode(row, parent.snapshotEvents(parent.inheritedEventCount), sessionId, { rootOnline: this.ctx.agents.get(root) !== undefined, processStartedAt: this.processStartedAt }) : topology.verified.has(row.parentId) ? this.coldIndex.rows.get(row.parentId)?.externalNodes?.[id] : undefined
        const pending = node?.state === 'running' && !this.ctx.agents.get(root) && (node.lastAction?.at ?? node.startedAt) < this.processStartedAt
        if (!node || node.state === 'unknown' || pending) partial = true
        if (node?.state === 'running' && !pending) running++
      } else if (this.ctx.agents.get(SessionId(id))?.status === 'running' || topology.verified.has(id) && this.coldIndex.rows.get(id)?.node.state === 'running') running++
    }
    const pending = (questions: readonly import('./collab-snapshot.ts').CollabQuestion[]) => questions.filter(question => ['open','continued','partial'].includes(question.status)).length
    let decisions = pending(mapQuestions(this.ctx.userQuestions.queryTree(root, live)))
    for (const id of new Set([String(root), ...ids])) if (!live.some(session => session.id === id)) decisions += topology.verified.has(id) ? pending(this.coldIndex.rows.get(id)?.questions ?? []) : topology.pendingCounts.get(id) ?? 0
    this.rebuild(root, topology.partial)
    return { revision: ++this.revision, total: ids.size, running, decisions, partial }
  }
  /** Validate every browser action against the complete current tree, then use native executors. */
  /** UI writers cannot supply a verified task owner and must direct users to the structured tool. */
  protectsTaskMutation(path: string, includesDescendants = false): Promise<boolean> {
    return this.tasks.protectsPath(path, includesDescendants)
  }
  private async ownsTaskChild(agent: Agent, root: SessionId, id: string, signal?: AbortSignal): Promise<boolean> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(id) || id === agent.id || id === root) return false
    const row = (await this.ctx.subagents.listChildren(agent.id, signal)).find(child => child.id === id)
    if (!row || row.mode === 'unknown') return false
    if (row.mode === 'external') return true
    try { return delegationParent(await this.header(SessionId(id), signal)) === agent.id }
    catch (_error) { signal?.throwIfAborted(); return false }
  }
  async updateTask(agent: Agent, request: TaskUpdateRequest & { reviewedThrough?: boolean; sourceCallId?: ToolCallId }, signal: AbortSignal): Promise<TaskUpdateResult> {
    if (this.ctx.agents.get(agent.id) !== agent || !delegationParent(agent.session.header)) return { status: 'invalid', reasonCode: 'not-task-owner' }
    let root: SessionId
    try { root = await this.rootId(agent.id, signal) }
    catch (_error) { signal.throwIfAborted(); return { status: 'unconfirmed', reasonCode: 'task-owner-lineage-unverified' } }
    if (!this.tasks.observed(agent.session) && this.tasks.card(agent.session) === undefined) {
      await this.tasks.initialize(agent.session, root)
      if (!await this.ctx.sessions.flush(agent.session)) return { status: 'unconfirmed', reasonCode: 'task-snapshot-pending' }
    }
    const { reviewedThrough, sourceCallId, ...change } = request
    const covered = cardCoverage(agent.session)?.required
    const hasPatch = Object.keys(change.patch).length > 0
    if (!hasPatch && (!reviewedThrough || (!covered && !sourceCallId) || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(request.requestId))) return { status: 'invalid', reasonCode: 'no-task-change-or-direct-input' }
    const flush = () => this.ctx.sessions.flush(agent.session)
    const result = hasPatch
      ? await this.tasks.update(agent.session, root, change, id => this.ownsTaskChild(agent, root, id, signal), flush, signal)
      : { status: 'updated' as const, revision: change.expectedRevision, digest: change.expectedDigest }
    if (result.status === 'updated' || result.status === 'file-written-snapshot-pending') this.invalidateRoot(root)
    if (result.status !== 'updated') return result
    if (covered || (reviewedThrough && sourceCallId)) {
      const reviewed = await this.tasks.withAcceptedCard(agent.session, root, result, async () => {
        signal.throwIfAborted()
        if (covered && cardCoverage(agent.session)?.required.inputId !== covered.inputId) {
          return { status: 'conflict' as const, reasonCode: 'newer-direct-input' }
        }
        this.pendingTaskReviews.add(agent.id)
        if (covered) recordCardReview(agent.session, { ...covered, revision: result.revision, digest: result.digest, requestId: request.requestId })
        if (reviewedThrough && sourceCallId) recordTaskCheckpoint(agent.session, sourceCallId, result)
        try {
          if (await flush()) { this.pendingTaskReviews.delete(agent.id); return result }
        } catch (error) { this.ctx.logger.warn('task review checkpoint failed: %s', String(error)) }
        return { status: 'unconfirmed' as const, reasonCode: 'task-review-pending', revision: result.revision, digest: result.digest }
      })
      if (!reviewed) return { status: 'conflict', reasonCode: 'revision-or-digest-conflict' }
      if (reviewed.status !== 'updated') return reviewed
    }
    this.tree.mark(agent.session, false, true)
    return result
  }

  private frozenWorkload(session: Session) {
    const { workload, workloadText } = workloadFields(this.tree.readWorkload(session.id, session.header.createdAt))
    return workloadText === undefined ? undefined : { ...(workload === undefined ? {} : { workload: { ...workload } }), workloadText }
  }

  /** Reuse a current measurement produced by compaction without measuring again. */
  recordWorkloadContext(session: Session, measurement: WorkloadMeasurement): void {
    this.tree.recordWorkloadContext(session, measurement)
  }

  private recoverCheckpointOnInput(agent: Agent, message: UserMessage): void {
    if (!isBrowserInput(message) || this.ctx.agents.get(agent.id) !== agent || !delegationParent(agent.session.header)
      || position(agent.session.header) !== 'manager' || agent.status !== 'idle' || agent.maintenanceActive) return
    const attribution = message.attributionV1
    if (attribution?.senderKind !== 'human' || attribution.category !== 'direct-input' || attribution.recipientSessionId !== agent.id) return
    const body = userInputBody(message)
    const block = body[0]
    if (body.length !== 1 || block?.type !== 'text' || !block.text.startsWith('补卡确认 ')
      || !checkpointBlocked(agent.session.ownEvents().findLast(event => event.type === 'turn/end'))) return
    const hold = agent.runMaintenance(async signal => {
      try {
        const issue = await this.confirmCheckpoint(agent, message, block.text.slice('补卡确认 '.length), signal)
        if (issue) this.checkpointRecoveryErrors.set(agent, issue)
        else this.checkpointRecoveryErrors.delete(agent)
      } catch (error) {
        this.checkpointRecoveryErrors.set(agent, '补卡未确认；请核对当前卡片后重试。')
        this.ctx.logger.warn('Manager checkpoint confirmation failed for %s: %s', agent.id, String(error))
      }
    })
    // Inbox notifications run before followup wakes the driver, which waits for this reservation.
    void hold.catch(error => this.ctx.logger.warn('Manager checkpoint reservation failed for %s: %s', agent.id, String(error)))
  }

  private async confirmCheckpoint(agent: Agent, message: UserMessage, payload: string, signal: AbortSignal): Promise<string | undefined> {
    if (Buffer.byteLength(payload) > MANAGED_TASK_BYTES + 512) return '补卡确认过长；请缩短补丁后重试。'
    let input: unknown
    try { input = JSON.parse(payload) }
    catch (_error) { return '补卡确认需要完整 JSON。' }
    const { throughSeq, expectedRevision, expectedDigest, patch } = object(input)
    if (Object.keys(object(input)).length !== 4 || typeof throughSeq !== 'number' || !Number.isSafeInteger(throughSeq)
      || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
      || typeof expectedDigest !== 'string' || !TaskDigestPattern.test(expectedDigest)
      || typeof patch !== 'object' || patch === null || Array.isArray(patch)) return '补卡确认坐标或补丁无效。'
    const session = agent.session
    const work = checkpointWorkSeq(session)
    if (work === undefined || work !== throughSeq) return '待复核历史已变化；请用最新坐标重新确认。'
    const root = await this.rootId(agent.id, signal)
    const flush = () => this.ctx.sessions.flush(session)
    const result = Object.keys(patch).length === 0
      ? { status: 'updated' as const, revision: expectedRevision, digest: expectedDigest }
      : await this.tasks.update(session, root, { expectedRevision, expectedDigest, patch: object(patch), requestId: message.id },
        id => this.ownsTaskChild(agent, root, id, signal), flush, signal)
    if (result.status !== 'updated') return `补卡未确认（${result.status}）；请核对当前卡片后重试。`
    const accepted = await this.tasks.withAcceptedCard(session, root, result, async () => {
      signal.throwIfAborted()
      if (this.ctx.agents.get(agent.id) !== agent || checkpointWorkSeq(session) !== work) return false
      this.pendingTaskReviews.add(agent.id)
      recordHumanTaskCheckpoint(session, result, message.id, work)
      if (!await flush()) return false
      this.pendingTaskReviews.delete(agent.id)
      return true
    })
    if (!accepted) return '卡片或历史的复核未确认；请核对最新坐标后重试。'
    this.invalidateRoot(root)
    this.tree.mark(session, false, true)
  }

  /** Describe the same-session recovery only when a Manager has a card to review. */
  missingTaskCheckpoint(owner: SessionId, throughSeq: SessionSeq): TaskCheckpointRequiredError | undefined {
    const agent = this.ctx.agents.get(owner)
    if (!agent || !delegationParent(agent.session.header) || position(agent.session.header) !== 'manager') return
    if (agent.maintenanceActive && !checkpointBlocked(agent.session.ownEvents().findLast(event => event.type === 'turn/end'))) return
    const card = this.tasks.observed(agent.session)
    const work = checkpointWorkSeq(agent.session, throughSeq)
    if (!card || card.stale || work === undefined) return
    const ticket = JSON.stringify({ throughSeq: work, expectedRevision: card.revision, expectedDigest: card.digest, patch: {} })
    const failure = this.checkpointRecoveryErrors.get(agent)
    return new TaskCheckpointRequiredError(`压缩暂停：任务卡尚未覆盖当前历史。${failure ?? ''} 核对任务卡和历史后，在本 Manager 空闲时发送「补卡确认 ${ticket}」。需要更新时将字段放入 patch；无需修改才保留空补丁。`)
  }

  /** Read complete bytes only for the live owner and a proven checkpoint boundary. */
  async readAcceptedCard(owner: SessionId, requestedThroughSeq: SessionSeq, signal: AbortSignal) {
    const agent = this.ctx.agents.get(owner)
    if (!agent || !delegationParent(agent.session.header) || this.pendingTaskReviews.has(owner)) return
    const root = await this.rootId(agent.id, signal)
    return this.tasks.withAcceptedCard(agent.session, root, undefined, async snapshot => {
      signal.throwIfAborted()
      if (this.ctx.agents.get(owner) !== agent || this.pendingTaskReviews.has(owner)) return
      const coveredThroughSeq = taskCheckpointCoverage(agent.session, snapshot, requestedThroughSeq)
      if (coveredThroughSeq === undefined) return
      return { owner, revision: snapshot.revision, digest: snapshot.digest, rawBytes: new TextEncoder().encode(snapshot.raw), coveredThroughSeq }
    })
  }

  /** The status tool must not treat an appended but unflushed review as accepted. */
  taskReviewPending(owner: SessionId): boolean { return this.pendingTaskReviews.has(owner) }

  /** Card coordinates for the currently addressed browser conversation, never an arbitrary target. */
  async handoffStatus(viewerId: SessionId, signal: AbortSignal) {
    let session: Session
    try { session = await this.readSession(viewerId, undefined, signal) }
    catch (error) { signal.throwIfAborted(); if (object(error).code === 'SESSION_QUERY_SESSION_NOT_FOUND') return { status: 'unsupported' } as const; throw error }
    if (!delegationParent(session.header)) return { status: 'unsupported' } as const
    if (this.pendingTaskReviews.has(viewerId)) return { status: 'needs-update' } as const
    const accepted = await handoffCard(this.tasks, session, await this.rootId(viewerId, signal))
    return accepted.status === 'ready'
      ? { status: 'ready' as const, revision: accepted.snapshot.revision, digest: accepted.snapshot.digest }
      : { status: accepted.status }
  }

  /** Browser RPC: the child coordinate is authorized against the real viewing session. */
  async handBack(viewerId: SessionId, request: HandBackRequest, signal: AbortSignal): Promise<HandBackResult> {
    if (viewerId !== request.childId) throw Object.assign(new Error('handoff can only be requested from the current child conversation'), { code: 'collab-outside-tree' })
    let session: Session
    try { session = await this.readSession(request.childId, undefined, signal) }
    catch (error) { signal.throwIfAborted(); if (object(error).code === 'SESSION_QUERY_SESSION_NOT_FOUND') return { status: 'unsupported' }; throw error }
    const parent = delegationParent(session.header)
    if (!parent) return { status: 'unsupported' }
    if (this.pendingTaskReviews.has(session.id)) return { status: 'needs-update' }
    const root = await this.rootId(session.id, signal)
    const accepted = await handoffCard(this.tasks, session, root, { revision: request.expectedRevision, digest: request.expectedDigest })
    if (accepted.status !== 'ready') return accepted
    return this.deliverCard(session, root, accepted.direct ? root : parent, accepted, 'manual', signal)
  }

  /** Called only after native execution settled. A continuable turn ending alone is not enough. */
  async completionCard(childId: SessionId, activationId: string, outcome: string, signal: AbortSignal) {
    const owner = await this.completedOwner(childId, activationId, signal)
    return owner && this.completionCardFromOwner(owner, outcome, signal)
  }

  private async completedOwner(childId: SessionId, activationId: string, signal: AbortSignal): Promise<Session | undefined> {
    let session: Session
    try { session = await this.readSession(childId, undefined, signal) }
    catch (error) { signal.throwIfAborted(); if (object(error).code === 'SESSION_QUERY_SESSION_NOT_FOUND') return; throw error }
    if (!delegationParent(session.header) || taskAttempt(session) !== activationId || this.ctx.agents.get(childId)?.status === 'running') return
    return session
  }

  private async completionCardFromOwner(session: Session, outcome: string, signal: AbortSignal) {
    if (outcome !== 'completed' && outcome !== 'error' || this.pendingTaskReviews.has(session.id)) return
    const parent = delegationParent(session.header)
    if (!parent) return
    const rootId = await this.rootId(session.id, signal)
    const accepted = await handoffCard(this.tasks, session, rootId)
    if (accepted.status !== 'ready') return
    const terminal = outcome === 'completed' ? 'completed' : 'failed'
    if (!accepted.snapshot.fields.goal.trim() || accepted.snapshot.fields.status !== terminal || accepted.snapshot.revision === 0) return
    return { rootId, parentId: parent, recipientId: accepted.direct ? rootId : parent, snapshot: accepted.snapshot, session, accepted }
  }

  private async deliverCard(session: Session, root: SessionId, recipientId: SessionId, accepted: Extract<Awaited<ReturnType<typeof handoffCard>>, { status: 'ready' }>, trigger: 'manual' | 'task-completed', signal: AbortSignal): Promise<HandBackResult> {
    const recipient = this.ctx.agents.get(recipientId)
    if (!recipient) return { status: 'unavailable' }
    const { snapshot, attemptId } = accepted
    const coordinate: TaskCoordinate = { revision: snapshot.revision, digest: snapshot.digest }
    signal.throwIfAborted()
    const result = await this.tasks.withAcceptedCard(session, root, coordinate, async () => (await this.ctx.serial('subagent/task-handoff-deliver', recipient, {
      rootId: root, ownerId: session.id, attemptId, trigger,
      card: { ...coordinate, fields: { ...snapshot.fields }, markdown: snapshot.markdown },
      freezeWorkload: () => this.frozenWorkload(session),
      current: async () => {
        const newest = this.ctx.sessions.get(session.id)
        if (this.pendingTaskReviews.has(session.id) || (newest && newest !== session) || taskAttempt(session) !== attemptId) return false
        const coverage = cardCoverage(session, attemptId)
        if (!coverage) return !accepted.direct
        return accepted.direct && !coverage.needsUpdate && coverage.covered?.revision === coordinate.revision && coverage.covered.digest === coordinate.digest
      },
    })) ?? { status: 'unavailable' as const })
    return result ?? { status: 'conflict' }
  }
  async action(viewerId: string, operation: string, targetId: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<CollabActionResult> {
    this.invalidateRoot(await this.rootId(SessionId(viewerId), signal))
    let snapshot = await this.snapshot(viewerId)
    if (snapshot.nodes[targetId]?.backend.kind !== 'external') snapshot = await this.snapshot(viewerId, [targetId])
    const target = snapshot.nodes[targetId]
    if (!target) throw new Error('target is outside the current tree')
    if (operation === 'interrupt') {
      if (target.parentId !== viewerId) throw new Error('only the direct parent may interrupt this node')
      if (target.backend.kind === 'external' && !target.capabilities.interrupt) throw new Error('external task is not confirmed running')
      const receipt = this.ctx.subagents.interrupt(SessionId(targetId), { kind: 'user', parentSessionId: SessionId(viewerId) })
      return receipt.accepted ? { ok: true, message: '已请求停止；收到停止确认后再重派。' } : { ok: false, message: '该节点当前没有运行中的任务（not-running）。' }
    }
    if (operation === 'sendMessage') {
      if (!target.capabilities.send) throw new Error(target.backend.kind === 'external' ? target.external?.pendingReconciliation ? '可能已中断，待根会话打开后对账；续聊暂不可用' : target.state === 'running' ? '外部子代理正在运行，请等待本轮结算后续聊' : '该后端不支持续聊' : 'this node does not support messages')
      if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 32768) throw new Error('message must contain 1–32768 characters')
      const held = await this.acquireOwner(SessionId(viewerId), signal)
      try {
        if (target.backend.kind === 'external') await this.ctx.subagents.sendHumanExternal(held.agent, SessionId(targetId), SessionId(target.parentId!), [{ type: 'text', text: payload.text }], { kind: 'user' }, signal)
        else await this.ctx.subagents.sendMessage(held.agent, SessionId(targetId), [{ type: 'text', text: payload.text }], { signal, kind: 'message' })
        return { ok: true }
      } finally { held.release() }
    }
    if (operation === 'answerQuestion' || operation === 'stageAnswer') {
      const expectedRevision = payload.expectedRevision
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('expectedRevision from the displayed question batch is required')
      const acquired = await this.acquireOwner(SessionId(targetId), signal), owner = acquired.agent
      try {
        const rawAnswers = operation === 'stageAnswer' ? [payload] : payload.answers
        if (typeof payload.callId !== 'string' || !Array.isArray(rawAnswers) || rawAnswers.length > 256) throw new Error('invalid answer batch')
        const answers = rawAnswers.map(input => {
          const a = object(input)
          if (typeof a.questionId !== 'string' || !Array.isArray(a.selected) || !a.selected.every(s => typeof s === 'string') || (a.custom !== undefined && typeof a.custom !== 'string') || (a.skipped !== undefined && typeof a.skipped !== 'boolean')) throw new Error('invalid answer')
          if (a.skipped === true && (a.selected.length || a.custom)) throw new Error('skip must not contain an answer')
          return { id: a.questionId, selected: a.selected as string[], ...(typeof a.custom === 'string' ? { custom: a.custom } : {}) }
        })
        const result = operation === 'stageAnswer'
          ? await this.ctx.userQuestions.stageAnswer(owner, ToolCallId(payload.callId), answers[0], expectedRevision)
          : await this.ctx.userQuestions.submitBatch(owner, ToolCallId(payload.callId), { answers, expectedRevision })
        return { ok: result.status === 'submitted' || result.status === 'already-submitted', message: result.status,
          revision: result.batch.revision, questions: mapQuestions([result.batch]) }
      } finally { acquired.release() }
    }
    throw new Error('unknown collaboration action')
  }
  tick(): Promise<void> {
    if (this.ticking) return this.ticking
    const attemptedAt = this.clock.now(), signal = this.inspectionLifetime.signal
    this.ticking = this.inspect(attemptedAt, signal).catch(async error => {
      if (this.inspector.lastAttemptAt !== attemptedAt || signal.aborted && this.inspector.lastPass?.status !== 'cancelled') await this.inspector.tick([], { attemptedAt, signal, failedTrees: [inspectionFailure('host', 'observe', error)] })
      throw error
    }).finally(() => { this.ticking = undefined; for (const slot of this.snapshots.values()) slot.epoch++ })
    return this.ticking
  }
  private async inspect(attemptedAt: number, signal: AbortSignal): Promise<void> {
    const failedNodes: CollabInspectionFailure[] = [], failedTrees: CollabInspectionFailure[] = []
    const observe = async <T>(id: string, failures: CollabInspectionFailure[], work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
      try { return await inspectionDeadline(this.config.inspectionOperationMs ?? 5000, signal, work) }
      catch (error) { signal.throwIfAborted(); failures.push(inspectionFailure(id, 'observe', error)); return undefined }
    }
    const sessions: Session[] = [], agents = this.ctx.agents.list(), roots = new Set<SessionId>()
    const rootOf = new Map<SessionId, SessionId>(), loaded = new Map<string, Session>(), inactive = new Set<string>()
    const externalRows = new Map<string, import('./external-status.ts').ExternalIdentity>()
    this.externalParents.clear()
    for (const session of this.ctx.sessions.list()) {
      const root = await observe(session.id, failedTrees, stop => this.rootId(session.id, stop))
      if (root) { roots.add(root); rootOf.set(session.id, root); sessions.push(session) }
    }
    for (const root of roots) {
      const topology = await observe(root, failedTrees, stop => this.lightCatalog(root, stop))
      if (!topology) continue
      const catalog = topology.catalog
      this.rebuild(root, topology.partial)
      for (const id of await observe(root, failedTrees, () => this.inactiveIds(catalog, loaded, topology.verified)) ?? []) inactive.add(id)
      if (catalog.some(row => row.kind === 'diagnostic')) failedTrees.push({ id: root, stage: 'observe', reasonCode: 'tree-partial' })
      const externalOwners = new Set(catalog.filter(row => row.kind === 'child' && row.mode === 'external').map(row => row.parentId))
      for (const row of catalog) {
        if (row.kind === 'child' && row.mode === 'external') { externalRows.set(row.id, row); this.externalParents.set(row.id, row.parentId); continue }
        if (inactive.has(row.id) || rootOf.has(row.id)) continue
        const session = await observe(row.id, failedNodes, async stop => {
          const summary = this.coldIndex.rows.get(row.id)
          const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: row.id }, () => Promise.resolve([]))
          stop.throwIfAborted()
          const responsible = summary?.attention || summary && !summary.settled || topology.responsible.has(row.id) || externalOwners.has(row.id) || activity.length || this.ctx.get('jobs')?.list(row.id).some(job => ['running','stopping'].includes(job.status))
          if (row.kind !== 'diagnostic' && !responsible && (this.viewed.get(row.id) ?? 0) <= attemptedAt) return undefined
          const session = await this.readSession(row.id, loaded, stop)
          if (delegationParent(session.header) !== row.parentId) throw new Error('catalog parent differs from creation metadata')
          return session
        })
        if (session) { sessions.push(session); rootOf.set(session.id, root) }
      }
    }
    const ancestry = new Map(sessions.map(session => [session.id, session])), unverified = new Set<string>()
    for (let index = 0; index < sessions.length; index++) {
      const session = sessions[index]!, parentId = delegationParent(session.header)
      if (!parentId || ancestry.has(parentId)) continue
      const root = rootOf.get(session.id) ?? session.id
      const parent = await observe(root, failedTrees, () => this.readSession(parentId, loaded))
      if (!parent) { unverified.add(session.id); continue }
      ancestry.set(parentId, parent); rootOf.set(parentId, root); sessions.push(parent); inactive.delete(parentId)
    }
    for (let i = 0; i < sessions.length; i++) {
      const current = sessions[i], one = [current]
      if (await observe(current.id, failedNodes, async stop => { await this.reconcileExternalSessions(one, stop); return true })) { sessions[i] = one[0]; ancestry.set(current.id, one[0]) }
    }
    const verified = (session: Session): boolean => {
      const seen = new Set<string>(); let current: Session | undefined = session
      while (current) {
        if (seen.has(current.id) || unverified.has(current.id)) return false
        seen.add(current.id)
        const parent = delegationParent(current.header)
        if (!parent) return true
        current = ancestry.get(parent)
      }
      return false
    }
    const externalNodes: CollabNode[] = []
    for (const row of externalRows.values()) {
      const parentId = SessionId(row.parentId), parent = ancestry.get(parentId), root = rootOf.get(parentId)
      if (!parent || !root || !verified(parent)) { failedNodes.push({ id: row.id, stage: 'observe', reasonCode: 'parent-unverified' }); continue }
      try { externalNodes.push(externalNode(row, parent.snapshotEvents(parent.inheritedEventCount), row.parentId, { rootOnline: this.ctx.agents.get(root) !== undefined, processStartedAt: this.processStartedAt })) }
      catch (error) { failedNodes.push(inspectionFailure(row.id, 'observe', error)) }
    }
    const nodes: import('./inspection.ts').InspectionNode[] = sessions.filter(verified).flatMap(session => {
      try {
      const own = session.snapshotEvents(session.inheritedEventCount)
      const parentId = delegationParent(session.header)
      const parent = parentId && ancestry.get(parentId)
      const questions = mapQuestions(this.ctx.userQuestions.query(session))
      const node = foldNode({ header: session.header, events: own, viewer: session.id, questions, agentStatus: this.ctx.agents.get(session.id)?.status,
        parentEvents: parent?.snapshotEvents(parent.inheritedEventCount) })
      const evidence = foldInspection(own, session.header.createdAt)
      const ownTask = this.tasks.card(session)
      if (delegationParent(session.header) && !parent) evidence.responsible = false
      if (node.execution?.phase === 'idle' && (['delivered', 'cancelled', 'failed'].includes(node.taskFacts?.outcome ?? '')
        || node.execution.lastRunOutcome === 'completed' && !['in_progress', 'blocked'].includes(ownTask?.status ?? ''))) { evidence.terminal = true; evidence.responsible = false }
      if (node.state === 'waiting-user') evidence.waiting = '等待用户'
      else if (node.parentQuestion) evidence.waiting = '等待上级答复'
      else if (agents.some(child => delegationParent(child.session.header) === session.id && child.status === 'running') || externalNodes.some(child => child.parentId === session.id && child.state === 'running')) evidence.waiting = '等待子任务'
      else if (this.ctx.get('jobs')?.list(session.id).some(job => job.owner === session.id && ['running','stopping'].includes(job.status))) evidence.waiting = '等待后台任务'
      const parentTask = parent ? this.tasks.observed(parent) : undefined
      const assigned = parentTask?.fields.subtasks.find(s => s.childId === session.id)
      if (!parentTask?.stale && assigned?.status === 'pending' && assigned.dependsOn.some(id => parentTask!.fields.subtasks.find(s => s.id === id)?.status !== 'completed')) evidence.waiting = '等待任务依赖'
      const live = this.stream.get(session.id)
      if (live) { evidence.requestSince = live.requestSince; evidence.lastOutput = live.lastOutput }
      // Idle ordinary conversations without a delegated/task responsibility are not inspected.
      if (position(session.header) === 'main' && this.ctx.agents.get(session.id)?.status === 'idle') evidence.responsible = false
      return [{ id: session.id, parentId: delegationParent(session.header), label: node.label, kind: position(session.header), evidence }]
      } catch (error) { failedNodes.push(inspectionFailure(session.id, 'observe', error)); return [] }
    })
    const needed = new Set([...sessions.map(session => session.id), ...externalNodes.map(node => node.id)].filter(id => !this.inspector.has(id)))
    if (needed.size) {
      const sources = sessions.map(session => ({ id: session.id, events: session.snapshotEvents(session.inheritedEventCount) }))
      // Cold ancestor records remain available even when their bodies are omitted.
      for (const id of inactive) { const summary = this.coldIndex.rows.get(id); if (summary) sources.push({ id: SessionId(id), events: summary.inspections as SessionEvent[] }) }
      const allowed = new Map<string, Set<string>>()
      const parents = new Map(sessions.map(session => [session.id, delegationParent(session.header)]))
      for (const node of externalNodes) {
        const ancestors = new Set<string>(); let cursor = node.parentId
        while (cursor && !ancestors.has(cursor)) { ancestors.add(cursor); cursor = parents.get(SessionId(cursor)) }
        allowed.set(node.id, ancestors)
      }
      const grouped = await inspectionGroups(sources, needed, allowed)
      for (const id of needed) this.inspector.restore(id, grouped.get(id) ?? [])
    }
    for (const node of externalNodes) {
      nodes.push({ id: node.id, parentId: node.parentId, label: node.label, kind: 'worker', evidence: externalInspection(node) })
    }
    await this.inspector.tick(nodes, { attemptedAt, signal, failedNodes, failedTrees })
    await observe('cold-index', [], () => this.coldIndex.flushIfDue())
  }
}
