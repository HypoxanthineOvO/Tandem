/** Host-owned lifecycle, immutable tree reads and permission-checked actions. */
import { Service, type Context } from '@deepseek-ai/cordis'
import { resolve } from 'node:path'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Session, SessionId, appendPluginRecord, type SessionHeader, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-jobs'
import type { CollabSnapshot, CollabNode, CollabAnswerInput, CollabActionResult } from './collab-snapshot.ts'
import { TaskFiles, restoreTask, taskCard } from './task-files.ts'
import { summarizeChildWaits, foldNode, nativeOutcome } from './snapshot.ts'
import { mapQuestions, parentQuestionFromLogs, taskOutcomeFromLogs } from './questions.ts'
import { position, delegationParent } from './authority.ts'
import { foldInspection } from './inspection-fold.ts'
import { Inspector, type InspectionRecord } from './inspection.ts'
import { systemClock, type Clock } from './clock.ts'
import { object } from './util.ts'
import { restrictWorker, type PermissionConfig } from './tool-permissions.ts'
export interface CollaborationConfig extends PermissionConfig {
  dataDir: string; maxManagers: number; executorQuietMs: number; managerQuietMs: number; streamSilentMs: number
  retryContinuousMs: number; tickMs: number; recoveringMs: number; clientPollMs: number
}
interface ResultRecord { schemaVersion: 1; nodeId: string; status: string; at: number }
function taskOutcome(parent: Session | undefined, nodeId: string): { status: string; at: number } | undefined {
  return parent ? taskOutcomeFromLogs(parent.snapshotEvents(parent.inheritedEventCount), nodeId) : undefined
}
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:agent-teams/result': ResultRecord } }
declare module '@deepseek-ai/cordis' { interface Context { collaborationHost: CollaborationHost; collaborationClock: Clock } }
export class CollaborationHost extends Service {
  readonly tasks: TaskFiles
  readonly inspector: Inspector
  private revision = Date.now() * 1000
  private ticking?: Promise<void>
  private readonly inspectionLifetime = new AbortController()
  private readonly stream = new Map<string, { requestSince?: number; lastOutput?: number }>()
  private readonly activeParents = new Map<string, { parent: SessionId; kind: 'main' | 'manager' | 'worker' }>()
  constructor(ctx: Context, readonly config: CollaborationConfig, readonly clock: Clock = ctx.get('collaborationClock') ?? systemClock) {
    super(ctx, 'collaborationHost')
    this.tasks = new TaskFiles(config.dataDir, () => clock.now())
    this.inspector = new Inspector(clock, config, {
      persist: async (id, record) => {
        // Cold-node episodes live on a writable ancestor; nodeId remains the inspected identity.
        const owner = await this.writableAncestor(SessionId(id))
        appendPluginRecord(owner.session, 'plugin:agent-teams/inspection', record)
        await ctx.sessions.flush(owner.session)
      },
      deliver: async (id, recipient, content, effectId) => {
        const sender = ctx.agents.get(SessionId(id)) ?? (await this.writableAncestor(await this.rootId(SessionId(id))))
        await ctx.subagents.sendMessage(sender, SessionId(recipient), [{ type: 'text', text: content }], { signal: this.inspectionLifetime.signal, kind: 'report', reportKind: 'inspection', effectId })
      },
    })
    ctx.on('agent/created', async ({ agent }) => {
      restrictWorker(ctx, agent, config)
      this.inspector.restore(agent.id, this.inspectionEvents(agent.session, ctx.sessions.list()))
      if (position(agent.session.header) !== 'manager') return
      const root = await this.rootId(agent.id)
      await this.tasks.initialize(agent.session, root)
      await ctx.sessions.flush(agent.session)
      const prompt = agent.ctx.get('systemPrompt')
      if (!prompt) throw new Error('Manager task-file hint requires systemPrompt')
      const path = this.tasks.path(root, agent.id)
      agent.ctx.effect(() => prompt.context({ name: 'hypo-collab:task-file', order: 126, required: true, interpolate: false,
        text: `Manager 任务文件：${path}。用 write/edit 维护 YAML frontmatter 与正文；每次修改递增 revision。上报前更新目标、验收、子任务与产物；恢复时先读此文件。` }), 'hypo-collab: logged Manager task-file hint')
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => { this.stream.delete(agent.id) }, { global: true })
    ctx.effect(() => ctx.userQuestions.subscribe(() => { this.revision++ }), 'hypo-collab: committed decision queue revisions')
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
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next(), agent = exec.agent
      if (!agent || result.isError || position(agent.session.header) !== 'manager') return decision
      const args = object(exec.arguments)
      if (!['write','edit'].includes(exec.name) && !(exec.name === 'send_message' && args.kind === 'report')) return decision
      const root = await this.rootId(agent.id)
      const path = typeof args.file_path === 'string' ? resolve(ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd ?? process.cwd(), args.file_path) : undefined
      if (exec.name === 'send_message' || path === this.tasks.path(root, agent.id)) {
        await this.tasks.refresh(agent.session, root)
        await ctx.sessions.flush(agent.session)
      }
      return decision
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      const d = object(event.data)
      const messages = event.type === 'user/message' ? [d] : event.type === 'agent/inbox/spliced' && Array.isArray(d.inserted) ? d.inserted : []
      for (const message of messages) {
        const source = object(object(message).source), metadata = object(source.message)
        if (source.kind !== 'agent-message' || metadata.kind !== 'report' || typeof source.senderSessionId !== 'string') continue
        const sender = ctx.sessions.get(SessionId(source.senderSessionId))
        if (!sender || position(sender.header) !== 'manager') continue
        void this.rootId(sender.id).then(async root => { await this.tasks.refresh(sender, root); await ctx.sessions.flush(sender) }).catch(error => ctx.logger.warn('task report validation failed: %s', String(error)))
      }
    }, { global: true })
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
      // Managers own an explicit task file; an ordinary settled planning turn is not task completion.
      if (status === 'completed' && identity?.kind === 'manager') return
      appendPluginRecord(parent, 'plugin:agent-teams/result', { schemaVersion: 1, nodeId: info.id, status, at: clock.now() })
      void ctx.sessions.flush(parent).catch(error => ctx.logger.warn('result persistence failed: %s', String(error)))
    }, { global: true })
    ctx.effect(() => clock.every(config.tickMs, () => { void this.tick().catch(error => ctx.logger.warn('collaboration inspection failed: %s', String(error))) }), 'hypo-collab: mechanical inspection timer')
    ctx.effect(() => async () => { this.inspectionLifetime.abort(); await this.ticking?.catch(error => ctx.logger.warn('inspection disposed: %s', String(error))) }, 'hypo-collab: drain pending inspection')
  }
  private inspectionEvents(session: Session, sessions: readonly Session[]): import('./util.ts').ObservedEvent[] {
    return sessions.flatMap(source => source.snapshotEvents(source.inheritedEventCount).filter(event => source.id === session.id || String(event.type).replace(/^plugin:(?:vsp|hypo-collab)\//, 'plugin:agent-teams/') === 'plugin:agent-teams/inspection' && object(event.data).nodeId === session.id)).sort((a,b) => a.time-b.time)
  }
  private async writableAncestor(id: SessionId): Promise<Agent> {
    const visited = new Set<string>()
    let cursor = id
    for (;;) {
      if (visited.has(cursor)) throw new Error('cyclic session ancestry')
      visited.add(cursor)
      const live = this.ctx.agents.get(cursor)
      if (live) return live
      const header = await this.header(cursor)
      const parent = delegationParent(header)
      if (!parent) throw new Error('inspection has no writable live ancestor')
      cursor = parent
    }
  }
  /** Resolve true ancestry without waking an Agent or trusting the browser's root claim. */
  async rootId(id: SessionId): Promise<SessionId> {
    const visited = new Set<string>()
    let cursor = id
    for (;;) {
      if (visited.has(cursor)) throw new Error('cyclic session ancestry')
      visited.add(cursor)
      const header = await this.header(cursor)
      const parent = delegationParent(header)
      if (!parent) return cursor
      cursor = parent
    }
  }
  private async header(id: SessionId): Promise<SessionHeader> {
    const live = this.ctx.sessions.get(id)
    if (live) return live.header
    using observation = await this.ctx.sessionQuery.observeSession(id)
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
  /** Observe a cold session as a detached read-only projection source. */
  private async readSession(id: SessionId): Promise<Session> {
    const live = this.ctx.sessions.get(id)
    if (live) return live
    using observation = await this.ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
    return Session.create(id, observation.events, observation.header, observation.inheritedEventCount)
  }
  async snapshot(sessionId: string): Promise<CollabSnapshot> {
    const current = SessionId(sessionId), root = await this.rootId(current)
    const catalog = await this.ctx.subagents.listDescendants(root)
    const rows = catalog.filter(row => row.kind === 'child')
    const sessions: Session[] = [await this.readSession(root)]
    const unreadable = new Map<string, string>()
    // Keep cold reads bounded and concurrent instead of one disk round-trip per child.
    for (let offset = 0; offset < rows.length; offset += 4) {
      await Promise.all(rows.slice(offset, offset + 4).map(async row => {
        try { const session = await this.readSession(row.id); if (delegationParent(session.header) !== row.parentId) throw new Error('catalog parent differs from creation metadata'); sessions.push(session) }
        catch (error) { unreadable.set(row.id, error instanceof Error ? error.message : 'session unavailable') }
      }))
    }
    const questions = mapQuestions(this.ctx.userQuestions.queryTree(root, sessions)), nodes: Record<string, CollabNode> = {}
    for (const session of sessions) {
      const row = rows.find(r => r.id === session.id), own = session.snapshotEvents(session.inheritedEventCount), task = restoreTask(session)
      const parent = sessions.find(s => s.id === delegationParent(session.header))
      const outcome = taskOutcome(parent, session.id)
      nodes[session.id] = foldNode({ header: session.header, events: own, viewer: sessionId, questions, ...(row ? { mode: row.mode, label: row.label } : {}),
        parentQuestionsKnown: true, acceptedParentQuestion: parentQuestionFromLogs(session.id, delegationParent(session.header), own, parent?.snapshotEvents(parent.inheritedEventCount) ?? []),
        agentStatus: this.ctx.agents.get(session.id)?.status, ...(task ? { task: taskCard(task) } : {}), ...(outcome ? { outcome: outcome.status, outcomeAt: outcome.at } : row && nativeOutcome(row) ? { outcome: nativeOutcome(row) } : {}) })
      const health = this.inspector.health(session.id)
      if (health && health.state !== 'recovering' && !['done', 'cancelled', 'error'].includes(nodes[session.id].state)) nodes[session.id].health = health
    }
    // Unavailable branches remain visible; no invented runtime/model facts.
    for (const row of catalog) if (!nodes[row.id]) nodes[row.id] = { id: row.id, parentId: row.parentId, kind: 'worker', label: row.kind === 'child' ? row.label ?? row.id : row.id,
      state: 'idle', backend: row.kind === 'child' && row.mode === 'external' ? { kind: 'external', agent: 'external' } : { kind: 'native' }, activity: [], capabilities: { open: row.kind !== 'child' || row.mode !== 'external', send: false, interrupt: row.parentId === current }, startedAt: 0,
      partial: [unreadable.get(row.id) ?? (row.kind === 'diagnostic' ? row.reason : 'session unavailable')] }
    for (const manager of sessions) {
      const task = restoreTask(manager)
      if (!task) continue
      for (const subtask of task.fields.subtasks) {
        const node = subtask.childId ? nodes[subtask.childId] : undefined
        if (!node || node.parentId !== manager.id) continue
        const dependencies = subtask.dependsOn.flatMap(id => { const dependency = task.fields.subtasks.find(s => s.id === id); return dependency?.childId && nodes[dependency.childId]?.parentId === manager.id ? [dependency.childId] : [] })
        if (dependencies.length) node.dependsOn = dependencies
        if (node.state === 'idle' && subtask.status === 'pending' && subtask.dependsOn.some(id => task.fields.subtasks.find(s => s.id === id)?.status !== 'completed')) node.state = 'queued'
      }
    }
    summarizeChildWaits(nodes)
    if (!nodes[current]) throw new Error('current session is outside the reachable tree')
    return { revision: ++this.revision, at: this.clock.now(), rootId: root, currentSessionId: current, nodes, questions, ...(this.inspector.at !== undefined ? { inspection: { at: this.inspector.at } } : {}), source: 'host' }
  }
  /** Validate every browser action against the complete current tree, then use native executors. */
  async action(viewerId: string, operation: string, targetId: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<CollabActionResult> {
    const snapshot = await this.snapshot(viewerId), target = snapshot.nodes[targetId]
    if (!target) throw new Error('target is outside the current tree')
    if (operation === 'interrupt') {
      if (target.parentId !== viewerId) throw new Error('only the direct parent may interrupt this node')
      this.ctx.subagents.interrupt(SessionId(targetId), { kind: 'user', parentSessionId: SessionId(viewerId) })
      return { ok: true, message: '已请求停止；收到停止确认后再重派。' }
    }
    if (operation === 'sendMessage') {
      if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 32768) throw new Error('message must contain 1–32768 characters')
      const held = await this.acquireOwner(SessionId(viewerId), signal)
      try {
        await this.ctx.subagents.sendMessage(held.agent, SessionId(targetId), [{ type: 'text', text: payload.text }], { signal, kind: 'message' })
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
    this.ticking = this.inspect().finally(() => { this.ticking = undefined })
    return this.ticking
  }
  private async inspect(): Promise<void> {
    this.inspectionLifetime.signal.throwIfAborted()
    const sessions = [...this.ctx.sessions.list()], agents = this.ctx.agents.list()
    const roots = new Set<SessionId>()
    for (const session of sessions) roots.add(await this.rootId(session.id))
    const terminalCatalog = new Set<string>()
    for (const root of roots) for (const row of await this.ctx.subagents.listDescendants(root)) {
      if (nativeOutcome(row)) terminalCatalog.add(row.id)
      if (row.kind !== 'child' || sessions.some(session => session.id === row.id) || row.mode === 'external') continue
      try { sessions.push(await this.readSession(row.id)) }
      catch (error) { this.ctx.logger.warn('inspection cannot observe %s: %s', row.id, String(error)) }
    }
    const nodes = sessions.map(session => {
      const own = session.snapshotEvents(session.inheritedEventCount)
      const parent = sessions.find(s => s.id === delegationParent(session.header))
      const outcome = taskOutcome(parent, session.id)
      const evidence = foldInspection(own, session.header.createdAt, !!delegationParent(session.header), outcome && nativeOutcome(outcome.status) ? outcome.at : undefined)
      if (terminalCatalog.has(session.id) && this.ctx.agents.get(session.id)?.status !== 'running') { evidence.terminal = true; evidence.responsible = false }
      const lastStart = own.findLast(event => event.type === 'turn/start')?.time ?? 0
      if (outcome && outcome.at >= lastStart && ['completed','error','cancelled','aborted','failed'].includes(outcome.status)) { evidence.terminal = true; evidence.responsible = false }
      const questions = mapQuestions(this.ctx.userQuestions.query(session))
      const node = foldNode({ header: session.header, events: own, viewer: session.id, questions, agentStatus: this.ctx.agents.get(session.id)?.status, parentQuestionsKnown: true, acceptedParentQuestion: parentQuestionFromLogs(session.id, delegationParent(session.header), own, parent?.snapshotEvents(parent.inheritedEventCount) ?? []) })
      if (node.state === 'waiting-user') evidence.waiting = '等待用户'
      else if (node.parentQuestion) evidence.waiting = '等待上级答复'
      else if (agents.some(child => delegationParent(child.session.header) === session.id && child.status === 'running')) evidence.waiting = '等待子任务'
      else if (this.ctx.get('jobs')?.list(session.id).some(job => job.owner === session.id && ['running','stopping'].includes(job.status))) evidence.waiting = '等待后台任务'
      const parentTask = parent ? restoreTask(parent) : undefined
      const assigned = parentTask?.fields.subtasks.find(s => s.childId === session.id)
      if (assigned?.status === 'pending' && assigned.dependsOn.some(id => parentTask!.fields.subtasks.find(s => s.id === id)?.status !== 'completed')) evidence.waiting = '等待任务依赖'
      const live = this.stream.get(session.id)
      if (live) { evidence.requestSince = live.requestSince; evidence.lastOutput = live.lastOutput }
      // Idle ordinary conversations without a delegated/task responsibility are not inspected.
      if (position(session.header) === 'main' && this.ctx.agents.get(session.id)?.status === 'idle') evidence.responsible = false
      return { id: session.id, parentId: delegationParent(session.header), label: node.label, kind: position(session.header), evidence }
    })
    for (const session of sessions) this.inspector.restore(session.id, this.inspectionEvents(session, sessions))
    this.inspectionLifetime.signal.throwIfAborted()
    await this.inspector.tick(nodes)
  }
}
