/** Checkpoint coverage recorded by the card tool, separate from browser-round coverage. */
import { appendPluginRecord, pluginRecordOf, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { TaskCoordinate } from './task-cas.ts'
import { object } from './util.ts'

interface CheckpointReceipt extends TaskCoordinate {
  readonly callId: ToolCallId
  readonly throughSeq: SessionSeq
}

interface HumanCheckpointReceipt extends TaskCoordinate {
  readonly inputId: MessageId
  readonly throughSeq: SessionSeq
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:hypo-collab/task-checkpoint': CheckpointReceipt
    'plugin:hypo-collab/task-human-checkpoint': HumanCheckpointReceipt
  }
}

export function checkpointBlocked(event: SessionEvent | undefined): boolean {
  return event?.type === 'turn/end' && event.data.reason.kind === 'error'
    && event.data.reason.error.code === 'TASK_CHECKPOINT_REQUIRED'
}

function isBookkeeping(event: SessionEvent): boolean {
  const type = String(event.type)
  return type.startsWith('plugin:hypo-collab/task-') || type.startsWith('compaction/')
    || event.type === 'step/end' || event.type === 'agent/inbox/spliced'
    || (event.type === 'turn/end' && event.data.reason.kind === 'completed')
}

/** Latest own event requiring human review, excluding bookkeeping on failed admission and retry. */
export function checkpointWorkSeq(session: Session, throughSeq = SessionSeq(session.seq - 1)): SessionSeq | undefined {
  return session.ownEvents().findLast(event => event.seq <= throughSeq && !isBookkeeping(event)
    && event.type !== 'turn/start' && !checkpointBlocked(event))?.seq
}

/** The Host accepts only an authenticated input for this exact card and work position. The caller flushes. */
export function recordHumanTaskCheckpoint(session: Session, card: TaskCoordinate, inputId: MessageId, throughSeq: SessionSeq): void {
  appendPluginRecord(session, 'plugin:hypo-collab/task-human-checkpoint', { revision: card.revision, digest: card.digest, inputId, throughSeq })
}

/** A tool call absent from the owner log cannot establish model coverage. The caller flushes. */
export function recordTaskCheckpoint(session: Session, callId: ToolCallId, card: TaskCoordinate): void {
  const events = session.ownEvents()
  const callAt = events.findLastIndex(event => event.type === 'tool/call' && event.data.callId === callId
    && event.data.name === 'collab_update_task' && event.data.notDispatched !== true)
  if (callAt < 0) return
  const answer = events.slice(0, callAt).findLast(event => event.type === 'assistant/message' || event.type === 'turn/start')
  if (answer?.type !== 'assistant/message') return
  if (events.some(event => {
    const row = pluginRecordOf(event)
    return row?.type === 'plugin:hypo-collab/task-checkpoint' && object(row.data).callId === callId
  })) return
  appendPluginRecord(session, 'plugin:hypo-collab/task-checkpoint', { revision: card.revision, digest: card.digest, callId, throughSeq: answer.seq })
}

/** Check only logged bookkeeping after the model last reviewed this exact card. */
export function taskCheckpointCoverage(session: Session, card: TaskCoordinate, throughSeq: SessionSeq): SessionSeq | undefined {
  if (!session.isOwnSeq(throughSeq)) return
  const events = session.ownEvents()
  const saved = events.map(pluginRecordOf).findLast(record => {
    const data = object(record?.data)
    return (record?.type === 'plugin:hypo-collab/task-checkpoint' || record?.type === 'plugin:hypo-collab/task-human-checkpoint')
      && data.revision === card.revision && data.digest === card.digest
  })
  const { callId, inputId, throughSeq: anchor } = object(saved?.data)
  if (typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || anchor < 0 || !session.isOwnSeq(SessionSeq(anchor))) return
  if (saved?.type === 'plugin:hypo-collab/task-human-checkpoint') {
    if (typeof inputId === 'string' && checkpointWorkSeq(session, throughSeq) === anchor) return throughSeq
    return
  }
  if (typeof callId !== 'string') return
  for (const event of events) {
    if (event.seq <= anchor || event.seq > throughSeq || isBookkeeping(event)) continue
    if (event.type === 'tool/call' && event.data.callId === callId || event.type === 'tool/result' && event.data.message.toolCallId === callId && !event.data.message.isError) continue
    return
  }
  return throughSeq
}
