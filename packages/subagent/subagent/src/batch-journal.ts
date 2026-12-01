/** Parent-log state for fixed assistant-step batches. Only own records are applied. */
import { SessionSeq, type Session, type SessionEvent, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { reportedOutcome, type BatchAttempt, type BatchMemberRecord, type BatchResult, type BatchResultRecord } from './batch-records.ts'

/** Slot state is rebuilt from required parent records; the first terminal value wins. */
export interface BatchMember {
  attempt?: BatchAttempt
  dispatch?: 'starting' | 'started'
  candidate?: Extract<BatchResultRecord, { state: 'candidate' }>
  lastTerminalReport?: SessionSeq
  terminal?: BatchResult
}

/** A parent batch and its frozen outbox, when assembled. */
export interface BatchState {
  readonly open: Extract<SessionEvent, { type: 'subagent/batch-open' }>['data']
  readonly members: Map<ToolCallId, BatchMember>
  sealed: boolean
  ready?: Extract<Extract<SessionEvent, { type: 'subagent/batch-delivery' }>['data'], { state: 'ready' }>
  received: boolean
}

/** Incremental replay for one loaded parent Session. */
export class BatchJournal {
  readonly batches = new Map<string, BatchState>()
  private readonly pending = new Set<BatchState>()
  private cursor: SessionLogOffset

  constructor(private readonly session: Session) {
    this.cursor = session.inheritedEventCount
  }

  /** Apply newly appended events and return only batches still owed a delivery. */
  sync(): ReadonlySet<BatchState> {
    for (let seq = Number(this.cursor); seq < this.session.seq; seq++) {
      const event = this.session.eventAt(SessionSeq(seq))
      if (event !== undefined) this.apply(event)
    }
    this.cursor = this.session.seq
    return this.pending
  }

  private hasParentCard(attempt: BatchAttempt): boolean {
    return this.session.ownEvents().some((event) => {
      const inputs = event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : []
      return inputs.some(({ source }) => source.kind === 'task-handoff' && source.recipientId === attempt.parentId
        && source.ownerId === attempt.childId && source.attemptId === attempt.activationId && source.trigger === 'task-completed')
    })
  }

  private apply(event: SessionEvent): void {
    if (event.type === 'subagent/batch-open') {
      const open = event.data
      if (open.version !== 1 || open.parentId !== this.session.id || this.batches.has(open.batchId)) return
      const batch: BatchState = { open, members: new Map(open.slots.map(slot => [slot, {}])), sealed: false, received: false }
      this.batches.set(open.batchId, batch)
      this.pending.add(batch)
      return
    }
    if (event.type !== 'subagent/batch-member' && event.type !== 'subagent/batch-sealed'
      && event.type !== 'subagent/batch-result' && event.type !== 'subagent/batch-delivery') return
    const data = event.data
    if (data.version !== 1 || data.parentId !== this.session.id) return
    const batch = this.batches.get(data.batchId)
    if (batch === undefined || data.rootId !== batch.open.rootId || data.assistantSeq !== batch.open.assistantSeq) return
    switch (event.type) {
      case 'subagent/batch-member': {
        const member = batch.members.get(event.data.slot)
        if (member !== undefined) applyMember(member, event.data)
        if (batch.sealed && batch.ready === undefined && [...batch.members.values()].every(member =>
          member.terminal?.outcome === 'start-failed' || member.terminal?.outcome === 'skipped')) {
          batch.received = true
          this.pending.delete(batch)
        }
        return
      }
      case 'subagent/batch-result': {
        const member = batch.members.get(event.data.slot)
        if (member === undefined) return
        const result = event.data
        if (result.state === 'terminal' && result.cardHandedOff === true && batch.sealed && batch.members.size === 1
          && member.terminal === undefined && member.attempt?.activationId === result.activationId
          && member.candidate === undefined && this.hasParentCard(member.attempt)) {
          batch.received = true
          this.pending.delete(batch)
        }
        applyResult(member, result, event.seq)
        return
      }
      case 'subagent/batch-sealed':
        batch.sealed = event.data.slots.length === batch.open.slots.length
          && event.data.slots.every((slot, i) => slot === batch.open.slots[i])
        return
      case 'subagent/batch-delivery': {
        const delivery = event.data
        if (!batch.sealed || delivery.recipient !== batch.open.parentId) return
        if (delivery.state === 'ready') batch.ready ??= delivery
        else if (batch.ready?.messageId === delivery.messageId && batch.ready.digest === delivery.digest) {
          batch.received = true
          this.pending.delete(batch)
        }
      }
    }
  }
}

function applyMember(member: BatchMember, data: BatchMemberRecord): void {
  switch (data.state) {
    case 'reserved': return
    case 'starting':
      if (member.attempt === undefined && member.terminal === undefined) {
        member.attempt = data
        member.dispatch = 'starting'
      }
      return
    case 'started':
      // External providers may return a distinct provider-owned child id.
      if (member.attempt?.activationId === data.activationId) {
        member.attempt = data
        member.dispatch = 'started'
      }
      return
    case 'skipped':
    case 'start-failed':
    case 'unconfirmed':
      if (member.attempt?.activationId === data.activationId) member.terminal ??= { outcome: data.state }
  }
}

function applyResult(member: BatchMember, data: BatchResultRecord, seq: SessionSeq): void {
  if (data.state === 'timed-out') {
    member.terminal ??= { outcome: 'timed-out' }
    return
  }
  if (member.attempt?.activationId !== data.activationId) return
  switch (data.state) {
    case 'candidate':
      if (member.terminal === undefined) {
        member.candidate = data
        if (reportedOutcome(data.resultStatus) !== undefined) member.lastTerminalReport = seq
      }
      return
    case 'withdrawn': delete member.candidate; return
    case 'terminal': member.terminal ??= data.result; return
    case 'late': return
  }
}
