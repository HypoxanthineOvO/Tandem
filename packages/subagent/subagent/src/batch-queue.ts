/** Durable parent-side batching. Delivery never starts or restores a child. */
import { createHash, randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock, type MessageId, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { attributedInput, systemInput, userInputBody } from './input-attribution.ts'
import { SessionSeq, type Session, type SessionId, type SessionLogOffset, type UserMessage } from '@deepseek-ai/dsh-session'
import { ChildLock } from './activation.ts'
import { BatchJournal, type BatchState } from './batch-journal.ts'
import type { SubagentSendMessageOptions } from './types.ts'
import { reportedOutcome, type BatchAttempt, type BatchIdentity, type BatchResult, type BatchSlot } from './batch-records.ts'

const maxMemberTextBytes = 8 * 1024
const maxMessageBytes = 48 * 1024
const admissionRetryMs = 1000
const truncation = '\n...[truncated; see child session / TASK.md]...\n'

function excerpt(text: string, limit: number, bytes: (text: string) => number = Buffer.byteLength): string {
  if (bytes(text) <= limit) return text
  const budget = limit - bytes(truncation)
  const chars = [...text]
  const take = (limit: number, start: number, step: number) => {
    let i = start
    for (; i >= 0 && i < chars.length; i += step) {
      const char = chars[i]
      if (char === undefined) break
      const size = bytes(char)
      if (size > limit) break
      limit -= size
    }
    return i
  }
  if (budget < 0) return chars.slice(0, take(limit, 0, 1)).join('')
  const head = Math.floor(budget * 5 / 7)
  return chars.slice(0, take(head, 0, 1)).join('') + truncation
    + chars.slice(take(budget - head, chars.length - 1, -1) + 1).join('')
}

/**
 * Copy visible text within the per-member UTF-8 byte budget.
 * @param content - child output in message order.
 * @returns text or an excerpt, with an omission marker for nontext-only output.
 */
export function boundedBatchOutput(content: readonly ContentBlock[]): Omit<BatchResult, 'outcome'> {
  const text = content.flatMap(part => part.type === 'text' && part.text !== '' ? [part.text] : []).join('\n')
  return text === '' ? (content.length === 0 ? {} : { outputOmitted: true }) : { text: excerpt(text, maxMemberTextBytes) }
}

/** Parent receipt detection uses physical insertion, not a current inbox item or model turn. */
function receiptExists(session: Session, messageId: MessageId, assistantSeq: SessionSeq): boolean {
  for (let seq = Number(assistantSeq) + 1; seq < session.seq; seq++) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'agent/inbox/spliced' && event.data.inserted.some(input => input.id === messageId)
      || event?.type === 'user/message' && event.data.id === messageId) return true
  }
  return false
}

interface BatchIO {
  flush(session: Session): Promise<boolean>
  parent(id: SessionId): Agent | undefined
  canSend(parent: Agent, rootId: SessionId): boolean
  send(parent: Agent, message: UserMessage): void
  deadlineMs(): number
  warn(detail: string, error: unknown): void
  drained(session: Session): void
  delivered?(session: Session, batchId: string): void
  now?: () => number
}

/** Serialized parent journal and outbox. Failed checkpoints stop dependent effects. */
export class BatchQueue {
  private readonly journals = new WeakMap<Session, BatchJournal>()
  private readonly locks = new ChildLock()
  private readonly timers = new Map<SessionId, { session: Session; timer: NodeJS.Timeout }>()
  private readonly waiting = new Map<SessionId, Session>()
  private readonly active = new Set<Promise<unknown>>()
  private readonly retryAdmissions = new WeakSet<Session>()
  private readonly unflushedReceipts = new WeakMap<Session, string>()
  private stopped = false

  constructor(private readonly io: BatchIO) {}

  private now(): number { return this.io.now?.() ?? Date.now() }

  private run<T>(session: Session, operation: () => Promise<T>): Promise<T> {
    const work = this.locks.run(session.id, operation)
    this.active.add(work)
    void work.then(() => this.active.delete(work), () => this.active.delete(work))
    return work
  }

  private journal(session: Session): BatchJournal {
    let journal = this.journals.get(session)
    if (journal === undefined) {
      journal = new BatchJournal(session)
      this.journals.set(session, journal)
    }
    journal.sync()
    return journal
  }

  /** Reserve and seal every slot before tool dispatch; resume never replaces the plan. */
  async open(session: Session, rootId: SessionId, assistantSeq: SessionSeq, slots: readonly ToolCallId[]): Promise<void> {
    if (slots.length < 2) return
    await this.run(session, async () => {
      if (this.stopped) throw new Error('Subagent batch admission is closed')
      const journal = this.journal(session)
      const batchId = `${session.id}:${assistantSeq}`
      let batch = journal.batches.get(batchId)
      if (batch === undefined) {
        if (alreadyDispatched(session, assistantSeq)) return
        if (new Set(slots).size !== slots.length) throw new Error('Delegate call ids must be distinct within an assistant step')
        const openedAt = this.now()
        session.append('subagent/batch-open', { version: 1, parentId: session.id, rootId, assistantSeq, batchId, slots,
          openedAt, deadlineAt: openedAt + this.io.deadlineMs() })
        this.journal(session)
        batch = journal.batches.get(batchId)
      }
      if (batch === undefined || batch.open.rootId !== rootId) throw new Error('Delegate root does not match the durable batch plan')
      if (!batch.sealed) this.seal(session, batch)
      await this.checkpoint(session)
      this.schedule(session)
    })
  }

  private seal(session: Session, batch: BatchState): void {
    const identity = coordinates(batch.open)
    for (const slot of batch.open.slots) session.append('subagent/batch-member', { ...identity, slot, state: 'reserved' })
    session.append('subagent/batch-sealed', { ...identity, slots: batch.open.slots })
  }

  /** Bind a call from the current static step; an unplanned call keeps legacy delivery. */
  async start(session: Session, slot: ToolCallId, childId: SessionId): Promise<BatchAttempt | undefined> {
    return this.run(session, async () => {
      const journal = this.journal(session)
      const assistantSeq = currentAssistant(session)
      if (assistantSeq === undefined) return
      const batch = journal.batches.get(`${session.id}:${assistantSeq}`)
      const member = batch?.members.get(slot)
      if (batch === undefined || member === undefined) return
      if (this.stopped || !batch.sealed || member.attempt !== undefined || member.terminal !== undefined) throw new Error('Delegate slot is already closed or claimed; inspect the original call before retrying')
      if (this.closed(batch)) return
      const attempt: BatchAttempt = { ...coordinates(batch.open), slot, childId, activationId: randomUUID() }
      session.append('subagent/batch-member', { ...attempt, state: 'starting' })
      await this.checkpoint(session)
      return attempt
    })
  }

  /** Commit an accepted execution before it can report to the parent. */
  async started(session: Session, attempt: BatchAttempt): Promise<void> {
    await this.run(session, async () => {
      const member = this.journal(session).batches.get(attempt.batchId)?.members.get(attempt.slot)
      if (member?.attempt?.activationId !== attempt.activationId) throw new Error('Delegated activation has no matching batch reservation')
      session.append('subagent/batch-member', { ...attempt, state: 'started' })
      await this.checkpoint(session)
    })
  }

  /** Account an admission rejection whose execution could not have begun. */
  async startFailed(session: Session, attempt: BatchAttempt): Promise<void> {
    await this.run(session, async () => {
      const member = this.journal(session).batches.get(attempt.batchId)?.members.get(attempt.slot)
      if (member?.dispatch !== 'starting' || member.terminal !== undefined || member.attempt?.activationId !== attempt.activationId) return
      session.append('subagent/batch-member', { ...attempt, state: 'start-failed' })
      await this.checkpoint(session)
    })
  }

  /** Classify planned but unstarted calls from committed dispatch and result receipts. */
  async reconcile(session: Session, assistantSeq?: SessionSeq): Promise<void> {
    await this.run(session, () => this.advance(session, assistantSeq))
  }

  /** Recover the original activation by its exact child and attempt identities. */
  restore(session: Session, childId: SessionId, activationId: string): BatchAttempt | undefined {
    for (const batch of this.journal(session).batches.values()) {
      for (const member of batch.members.values()) {
        if (member.attempt?.childId === childId && member.attempt.activationId === activationId) return member.attempt
      }
    }
  }

  /** A replayed delivery or the absolute deadline closes admission to the batch. */
  private closed(batch: BatchState, at = this.now()): boolean {
    return batch.received || batch.ready !== undefined || batch.open.deadlineAt <= at
  }

  /**
   * Check whether this activation can still submit or withdraw a candidate.
   * @param session - the parent's Session.
   * @param attempt - the delegation whose slot is checked.
   * @returns whether the slot is started and can accept a report.
   */
  isOpen(session: Session, attempt: BatchAttempt): boolean {
    const batch = this.journal(session).batches.get(attempt.batchId)
    const member = batch?.members.get(attempt.slot)
    return batch !== undefined && !this.closed(batch) && member?.attempt?.activationId === attempt.activationId
      && member.dispatch === 'started' && member.terminal === undefined
  }

  /**
   * Read the last accepted report, including after the slot detaches.
   * @param session - the parent's Session.
   * @param attempt - the delegation whose candidate is read.
   * @param after - when set, the final child turn start seq.
   * @returns the matching report, if one is still recorded.
   */
  candidate(session: Session, attempt: BatchAttempt, after?: SessionSeq) {
    const candidate = this.journal(session).batches.get(attempt.batchId)?.members.get(attempt.slot)?.candidate
    if (candidate?.activationId === attempt.activationId && (after === undefined || candidate.reportedAt > after)) return candidate
  }

  /**
   * Find the last accepted terminal report, including one withdrawn by a later question.
   * @param session - the parent's Session.
   * @param attempt - the reporting child's batch slot.
   * @returns the report's sequence number in the parent log.
   */
  lastTerminalReport(session: Session, attempt: BatchAttempt): SessionSeq | undefined {
    const member = this.journal(session).batches.get(attempt.batchId)?.members.get(attempt.slot)
    return member?.attempt?.activationId === attempt.activationId ? member.lastTerminalReport : undefined
  }

  /** Save explicit worker output without adding it to the parent inbox. */
  async report(
    session: Session, attempt: BatchAttempt, message: UserMessage, effectId: string | undefined, reportedAt: SessionLogOffset,
    freezeWorkload?: () => import('./result-workload.ts').FrozenResultWorkload | undefined,
  ): Promise<MessageId | undefined> {
    return this.run(session, async () => {
      if (!this.isOpen(session, attempt)) return
      const member = this.journal(session).batches.get(attempt.batchId)?.members.get(attempt.slot)
      if (member?.attempt?.activationId !== attempt.activationId) throw new Error('Report has no matching delegation attempt')
      if (effectId !== undefined && member.candidate?.effectId === effectId) {
        await this.checkpoint(session)
        return member.candidate.messageId
      }
      const resultStatus = message.source.kind === 'agent-message' ? message.source.message?.resultStatus : undefined
      session.append('subagent/batch-result', { ...slotCoordinates(attempt), state: 'candidate', activationId: attempt.activationId,
        messageId: message.id, reportedAt, ...(resultStatus === undefined ? {} : { resultStatus }),
        ...(effectId === undefined ? {} : { effectId }),
        content: { ...boundedBatchOutput(userInputBody(message)), ...freezeWorkload?.() } })
      await this.checkpoint(session)
      return message.id
    })
  }

  /** An explicit question or blocked report supersedes an earlier completion candidate. */
  async withdraw(session: Session, attempt: BatchAttempt): Promise<void> {
    await this.run(session, async () => {
      if (!this.isOpen(session, attempt) || this.candidate(session, attempt) === undefined) return
      session.append('subagent/batch-result', { ...slotCoordinates(attempt), state: 'withdrawn', activationId: attempt.activationId })
      await this.checkpoint(session)
    })
  }

  /**
   * Commit a slot's terminal result while the batch accepts settlements.
   * @param session - the parent's Session.
   * @param attempt - the delegation whose execution settled.
   * @param terminal - the child's execution outcome and output.
   * @param options - final turn cut, output suppression, or previously recorded settlement time.
   * @returns whether the batch owns delivery of the settlement.
   */
  async settle(
    session: Session, attempt: BatchAttempt, terminal: BatchResult,
    options: { finalTurnStart?: SessionSeq | undefined; suppressOutput?: boolean; settledAt?: number } = {},
  ): Promise<boolean> {
    return this.run(session, async () => {
      const batch = this.journal(session).batches.get(attempt.batchId)
      const member = batch?.members.get(attempt.slot)
      if (batch === undefined || member?.attempt?.activationId !== attempt.activationId) throw new Error('Settlement has no matching delegation attempt')
      if (member.terminal === undefined || member.terminal.outcome === 'timed-out') {
        if (this.closed(batch, options.settledAt) || member.terminal !== undefined) {
          this.background(session)
          return false
        }
        const candidate = options.suppressOutput ? undefined : this.candidate(session, attempt, options.finalTurnStart)
        let result = terminal
        if (candidate !== undefined) {
          if (terminal.outcome === 'completed') {
            const { text: _text, outputOmitted: _omitted, ...rest } = terminal
            const output = candidate.content.text === undefined ? terminal : { ...rest, ...candidate.content }
            result = { ...output, outcome: reportedOutcome(candidate.resultStatus) ?? 'completed' }
          } else if (candidate.content.text !== undefined) {
            result = this.failureWithReport(terminal, candidate.content.text)
          }
        }
        session.append('subagent/batch-result', { ...slotCoordinates(attempt), activationId: attempt.activationId, state: 'terminal', result })
      } else if (member.terminal.outcome === 'skipped' || member.terminal.outcome === 'start-failed'
        || member.terminal.outcome === 'unconfirmed' && member.dispatch === 'starting') {
        return false
      }
      try {
        await this.checkpoint(session)
        return true
      } finally {
        this.background(session)
      }
    })
  }

  /**
   * Check whether this exact attempt was included in an acknowledged batch.
   * @param session - the parent's Session.
   * @param attempt - the external execution's reserved slot.
   * @returns whether the batch durably delivered the terminal result.
   */
  deliveryConfirmed(session: Session, attempt: BatchAttempt): boolean {
    const batch = this.journal(session).batches.get(attempt.batchId)
    const member = batch?.members.get(attempt.slot)
    const outcome = member?.terminal?.outcome
    return batch?.received === true && batch.ready !== undefined && this.unflushedReceipts.get(session) !== attempt.batchId
      && member?.attempt?.activationId === attempt.activationId && member.dispatch === 'started'
      && outcome !== undefined && outcome !== 'timed-out'
  }

  private failureWithReport({ outputOmitted: _omitted, ...terminal }: BatchResult, report: string): BatchResult {
    const text = terminal.text === undefined ? report : `${terminal.text}\n${report}`
    return { ...terminal, text: excerpt(text, maxMemberTextBytes) }
  }

  /** Whether a parent Session has any pending batch or receipt checkpoint. */
  hasPending(session: Session): boolean {
    return this.unflushedReceipts.has(session) || this.journal(session).sync().size > 0
  }

  /** Retry only from a parent log, using the frozen message and insertion witness. */
  background(session: Session): void {
    if (this.stopped) return
    if (!this.hasPending(session)) {
      this.detach(session)
      return
    }
    void this.reconcile(session).catch(error => this.io.warn(`Batch delivery is unconfirmed for parent ${session.id}`, error))
  }

  /** Cancel timers and wait for the queued parent operations before owner teardown. */
  async dispose(): Promise<void> {
    this.stopped = true
    const entries = [...this.timers.values()]
    for (const entry of entries) clearTimeout(entry.timer)
    this.timers.clear()
    this.waiting.clear()
    await Promise.allSettled(this.active)
  }

  /** Maintenance thaw revisits ready deliveries without opening a Session. */
  thaw(): void {
    for (const session of this.waiting.values()) this.background(session)
  }

  /** The next Agent incarnation gets its own readiness callbacks. */
  detach(session: Session): void {
    if (this.waiting.get(session.id) === session) this.waiting.delete(session.id)
    const scheduled = this.timers.get(session.id)
    if (scheduled?.session !== session) return
    clearTimeout(scheduled.timer)
    this.timers.delete(session.id)
  }

  private async advance(session: Session, finishedSeq?: SessionSeq): Promise<void> {
    if (this.stopped) return
    const journal = this.journal(session)
    try {
      const pendingReceipt = this.unflushedReceipts.get(session)
      if (pendingReceipt !== undefined) await this.checkpointReceipt(session, pendingReceipt)
      this.retryAdmissions.delete(session)
      for (const batch of journal.sync()) {
        const startSeq = session.seq
        if (!batch.sealed) this.seal(session, batch)
        this.classifyUndispatched(session, batch, finishedSeq)
        journal.sync()
        if (batch.received) {
          if (session.seq !== startSeq) await this.checkpoint(session)
          continue
        }
        if (batch.ready === undefined && (batch.open.deadlineAt <= this.now()
          || [...batch.members.values()].every(member => member.terminal !== undefined))) {
          const message = batchMessage(batch)
          session.append('subagent/batch-delivery', { ...coordinates(batch.open), recipient: session.id, state: 'ready', message,
            messageId: message.id, digest: createHash('sha256').update(JSON.stringify(message)).digest('hex') })
          journal.sync()
        }
        if (batch.ready !== undefined) await this.deliver(session, batch.ready)
        else if (session.seq !== startSeq) await this.checkpoint(session)
      }
    } catch (error: unknown) {
      this.retryAdmissions.add(session)
      throw error
    } finally {
      this.schedule(session)
    }
    if (!this.hasPending(session)) this.io.drained(session)
  }

  private classifyUndispatched(session: Session, batch: BatchState, finishedSeq?: SessionSeq): void {
    if ([...batch.members.values()].every(member => member.dispatch === 'started' || member.terminal !== undefined)) return
    const assistant = session.eventAt(batch.open.assistantSeq)
    if (assistant?.type !== 'assistant/message') return
    const calls = new Map<ToolCallId, boolean>()
    const results = new Map<ToolCallId, boolean>()
    let finished = batch.open.assistantSeq === finishedSeq
    for (let seq = Number(batch.open.assistantSeq) + 1; seq < session.seq; seq++) {
      const event = session.eventAt(SessionSeq(seq))
      if (event?.type === 'step/end' && event.data.turn === assistant.data.turn && event.data.step === assistant.data.step) {
        finished = true
        break
      }
      if (event?.type === 'tool/call' && event.data.turn === assistant.data.turn && event.data.step === assistant.data.step) {
        calls.set(event.data.callId, event.data.notDispatched !== true)
      }
      if (event?.type === 'tool/result' && event.data.turn === assistant.data.turn && event.data.step === assistant.data.step) {
        results.set(event.data.message.source.callId, event.data.message.isError === true)
      }
    }
    if (!finished) return
    for (const [slot, member] of batch.members) {
      if (member.dispatch === 'started' || member.terminal !== undefined) continue
      const state = !calls.get(slot) ? 'skipped'
        : results.get(slot) === true && member.attempt === undefined ? 'start-failed' : 'unconfirmed'
      session.append('subagent/batch-member', { ...coordinates(batch.open), slot, state,
        ...(member.attempt === undefined ? {} : { activationId: member.attempt.activationId, childId: member.attempt.childId }) })
    }
  }

  private async deliver(session: Session, ready: NonNullable<BatchState['ready']>): Promise<void> {
    await this.checkpoint(session)
    if (ready.message.id !== ready.messageId || createHash('sha256').update(JSON.stringify(ready.message)).digest('hex') !== ready.digest) {
      throw new Error('Durable batch payload does not match its receipt identity')
    }
    if (!receiptExists(session, ready.messageId, ready.assistantSeq)) {
      const parent = this.io.parent(session.id)
      if (this.stopped || parent?.session !== session || !this.io.canSend(parent, ready.rootId)) return
      this.io.send(parent, ready.message)
      if (!receiptExists(session, ready.messageId, ready.assistantSeq)) throw new Error('Parent inbox admission was not observed')
    }
    await this.checkpoint(session)
    if (this.journal(session).batches.get(ready.batchId)?.received !== true) {
      session.append('subagent/batch-delivery', { ...coordinates(ready), recipient: session.id, state: 'received', messageId: ready.messageId, digest: ready.digest })
      this.unflushedReceipts.set(session, ready.batchId)
      await this.checkpointReceipt(session, ready.batchId)
    }
    this.journal(session)
  }

  private async checkpointReceipt(session: Session, batchId: string): Promise<void> {
    await this.checkpoint(session)
    this.unflushedReceipts.delete(session)
    this.io.delivered?.(session, batchId)
  }

  private schedule(session: Session): void {
    this.detach(session)
    if (this.stopped) return
    const hasParent = this.io.parent(session.id)?.session === session
    let next = Infinity
    for (const batch of this.journal(session).sync()) {
      if (batch.ready === undefined) next = Math.min(next, batch.open.deadlineAt)
      else if (hasParent) this.waiting.set(session.id, session)
    }
    if (hasParent && this.retryAdmissions.has(session)) next = this.now() + admissionRetryMs
    if (next === Infinity) return
    const timer = setTimeout(() => {
      this.timers.delete(session.id)
      this.background(session)
    }, Math.min(2_147_483_647, Math.max(0, next - this.now())))
    timer.unref()
    this.timers.set(session.id, { session, timer })
  }

  private async checkpoint(session: Session): Promise<void> {
    if (!await this.io.flush(session)) throw new Error('Subagent batch Session checkpoint was not acknowledged')
  }
}

function coordinates({ version, batchId, parentId, rootId, assistantSeq }: BatchIdentity): BatchIdentity {
  return { version, batchId, parentId, rootId, assistantSeq }
}

function slotCoordinates(attempt: BatchAttempt): BatchSlot {
  return { ...coordinates(attempt), slot: attempt.slot }
}

/** An in-flight step recorded before batching is not retroactively grouped on resume. */
function alreadyDispatched(session: Session, assistantSeq: SessionSeq): boolean {
  const assistant = session.eventAt(assistantSeq)
  if (assistant?.type !== 'assistant/message') return false
  for (let seq = Number(assistantSeq) + 1; seq < session.seq; seq++) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'tool/result' && event.data.turn === assistant.data.turn && event.data.step === assistant.data.step
      && assistant.data.message.content.some(call => call.type === 'tool-call' && call.name === 'delegate'
        && call.id === event.data.message.toolCallId)) return true
  }
  return false
}

function currentAssistant(session: Session): SessionSeq | undefined {
  for (let seq = Number(session.seq) - 1; seq >= session.inheritedEventCount; seq--) {
    const entry = session.eventAt(SessionSeq(seq))
    if (entry?.type === 'assistant/message') return entry.seq
    if (entry?.type === 'step/end' || entry?.type === 'turn/end') return
  }
}

function batchMessage(batch: BatchState): UserMessage {
  const { batchId, parentId } = batch.open
  const members = [...batch.members].map(([slot, member]) => {
    const result = member.terminal
    const status = result === undefined || result.outcome === 'timed-out'
      ? (member.attempt === undefined ? 'not-started' : 'still-running') : result.outcome
    return { slot, child: member.attempt?.childId, status, text: result?.text, outputOmitted: result?.outputOmitted,
      workload: result?.workload, workloadText: result?.workloadText?.zh }
  })
  const counts: Partial<Record<typeof members[number]['status'], number>> = {}
  for (const { status } of members) counts[status] = (counts[status] ?? 0) + 1
  const title = counts['still-running'] === undefined && counts['not-started'] === undefined
    ? '子代理批次完成：\n' : '子代理批次进度（仍在执行的子代理将单独报告）：\n'
  const payload = { batchId, counts, members }
  let text = JSON.stringify(payload)
  const limit = maxMessageBytes - Buffer.byteLength(title)
  if (Buffer.byteLength(text) > limit) {
    const skeleton = JSON.stringify({ ...payload, members: members.map(member => ({
      ...member, text: member.text === undefined ? undefined : '',
    })) })
    const withText = members.filter(member => member.text !== undefined).length
    const available = Math.floor((limit - Buffer.byteLength(skeleton)) / Math.max(1, withText))
    const jsonBytes = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2
    text = JSON.stringify({ ...payload, members: members.map(member => ({
      ...member, text: member.text === undefined || available < 6 ? undefined : excerpt(member.text, available, jsonBytes),
    })) })
  }
  if (Buffer.byteLength(text) > limit) text = JSON.stringify({ batchId, counts, membersOmitted: true })
  const content = [{ type: 'text' as const, text: title + text }]
  return createUserMessage({ ...attributedInput(content, systemInput(parentId, '子代理', 'settlement')),
    source: { kind: 'subagent-system-notice', effectId: `subagent-batch:${batchId}` } })
}

/** Classify explicit uplinks without guessing from message text. */
export function classifyBatchReport(options: SubagentSendMessageOptions): 'normal' | 'question' | 'candidate' {
  if (options.systemNotice !== undefined || options.reportKind === 'human-summary' || options.kind === 'answer') return 'normal'
  if (options.kind === 'question' || options.kind === 'report' && options.reportKind === 'blocked'
    || options.kind === 'result' && options.resultStatus === 'blocked') return 'question'
  if (options.kind === 'result' || options.kind === 'report' && options.reportKind === 'completed') return 'candidate'
  return 'normal'
}

/** Tell a continuable batch worker which uplinks actually notify its parent. */
export function batchTaskPrompt(prompt: readonly ContentBlock[]): ContentBlock[] {
  return [...prompt, { type: 'text', text: '本任务属于一批委派。工作交付时请调用 send_message(to:"parent", kind:"result", message:交付内容)，然后结束当前回合；结果会随同批任务一起发送。需要上级作决定时，用 kind:"question" 立即提问；尚在等待答复时不要发 result。' }]
}
