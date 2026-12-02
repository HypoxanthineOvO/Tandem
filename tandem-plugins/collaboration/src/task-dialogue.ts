/** Coverage comes from the accepted browser inbox, not from model-supplied input ids. */
import { appendPluginRecord, pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import { object } from './util.ts'

export type BrowserInput = { readonly attemptId: string; readonly turn: number; readonly inputId: MessageId; readonly throughSeq: number }
export type CardReview = BrowserInput & { readonly revision: number; readonly digest: string; readonly requestId: string }
export type CardCoverage = { readonly required: BrowserInput; readonly covered?: CardReview; readonly needsUpdate: boolean }

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap { 'plugin:hypo-collab/task-reviewed': CardReview }
}

/** Match the producer's trusted peer marker on an ordinary user input. */
export function isBrowserInput(message: UserMessage): boolean {
  return message.source.kind === 'user' && 'viaBrowserPeer' in message.source && message.source.viaBrowserPeer === true
}

/** A new delegate receives a new native activation id. Recover old tasks by immutable session identity. */
export function taskAttempt(session: Session): string {
  const activation = session.ownEvents().findLast(event => {
    if (String(event.type) !== 'subagent/activation') return false
    const record = object(event.data)
    return record.phase === 'accepted' && record.childId === session.id
  })
  const id = object(activation?.data).activationId
  return typeof id === 'string' ? id : `legacy:${session.id}:${session.header.createdAt}`
}

/** Select the latest accepted browser input, including one that steered an existing turn. */
export function cardCoverage(session: Session, attemptId = taskAttempt(session)): CardCoverage | undefined {
  let turn = 0, ended = false, successful = false
  let required: BrowserInput | undefined, covered: CardReview | undefined
  const inserted = new Set<MessageId>()
  for (const event of session.ownEvents()) {
    if (event.type === 'turn/start') turn = event.data.turn
    else if (event.type === 'turn/end' && required?.turn === turn) {
      ended = true
      successful = event.data.reason.kind === 'completed'
    } else if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) if (isBrowserInput(message)) inserted.add(message.id)
    } else if (event.type === 'user/message' && turn && inserted.delete(event.data.id) && isBrowserInput(event.data)) {
      required = { attemptId, inputId: event.data.id, turn, throughSeq: event.seq }
      ended = false
      successful = false
    } else {
      const record = pluginRecordOf(event)
      if (record?.type !== 'plugin:hypo-collab/task-reviewed') continue
      const value = object(record.data)
      if (value.attemptId === attemptId && typeof value.inputId === 'string' && Number.isSafeInteger(value.turn)
        && Number.isSafeInteger(value.throughSeq) && Number.isSafeInteger(value.revision) && typeof value.digest === 'string' && typeof value.requestId === 'string') covered = value as CardReview
    }
  }
  if (!required) return
  return { required, ...(covered ? { covered } : {}), needsUpdate: covered?.inputId !== required.inputId || covered.throughSeq !== required.throughSeq || (ended && !successful) }
}

/** Append at most one coverage receipt for the same admitted input and card. The caller flushes. */
export function recordCardReview(session: Session, review: CardReview): void {
  const previous = cardCoverage(session, review.attemptId)?.covered
  if (previous?.inputId === review.inputId && previous.digest === review.digest && previous.revision === review.revision) return
  appendPluginRecord(session, 'plugin:hypo-collab/task-reviewed', review)
}
