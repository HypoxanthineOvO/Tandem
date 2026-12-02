/** One row per durable user-question identity; no guessed escalation origin. */
import type { UserQuestionBatch } from '@deepseek-ai/dsh-user-questions'
import type { CollabQuestion } from './collab-snapshot.ts'
import { object, snippet, text, type ObservedEvent } from './util.ts'
/** Inbox acceptance and later model admission are the same native message, not two replies. */
export function acceptedAgentMessages(events: readonly ObservedEvent[]): { at: number; seq?: number; index: number; message: Record<string, unknown> }[] {
  const seen = new Set<string>(), accepted: ReturnType<typeof acceptedAgentMessages> = []
  for (const [index, event] of events.entries()) {
    const d = object(event.data), values = event.type === 'user/message' ? [d] : event.type === 'agent/inbox/spliced' && Array.isArray(d.inserted) ? d.inserted : []
    for (const value of values) {
      const message = object(value), source = object(message.source), metadata = object(source.message)
      if (source.kind !== 'agent-message') continue
      const id = typeof metadata.messageId === 'string' ? metadata.messageId : typeof message.id === 'string' ? message.id : undefined
      const key = id === undefined ? undefined : JSON.stringify([source.senderSessionId, id])
      if (key && seen.has(key)) continue
      if (key) seen.add(key)
      accepted.push({ at: event.time, ...(event.seq === undefined ? {} : { seq: event.seq }), index, message })
    }
  }
  return accepted
}

/** Read the host-authored sender/recipient fields; an attribution disagreement never grants authority. */
export function addressedAgentMessage(value: unknown, senderId: string, targetId: string): Record<string, unknown> | undefined {
  const message = object(value), source = object(message.source), metadata = object(source.message)
  const attributionValue = message.attributionV1 ?? source.attributionV1
  const attribution = object(attributionValue)
  if (source.senderSessionId !== senderId || (source.kind !== 'agent-message' && !(source.kind === 'subagent-delegation' && attribution.category === 'delegation'))) return undefined
  if (metadata.target !== undefined && metadata.target !== targetId) return undefined
  if (attributionValue !== undefined && (attribution.senderKind !== 'agent' || attribution.senderSessionId !== senderId || attribution.recipientSessionId !== targetId)) return undefined
  if (metadata.target !== targetId && attribution.recipientSessionId !== targetId) return undefined
  return { ...metadata, kind: metadata.kind ?? attribution.category, messageId: metadata.messageId ?? message.id }
}

/** A result received by the verified direct parent or a Host activation outcome in its log. */
export interface TaskOutcomeRecord { status: string; at: number; explicit: boolean; index: number; seq?: number; messageId?: string; effectId?: string }
export function taskOutcomeFromLogs(events: readonly ObservedEvent[], nodeId: string, parentId: string): TaskOutcomeRecord[] {
  const records: TaskOutcomeRecord[] = []
  for (const [index, event] of events.entries()) {
    const d = object(event.data)
    if (event.type === 'plugin:hypo-collab/result' && d.nodeId === nodeId && typeof d.status === 'string' && typeof d.at === 'number') records.push({ status: d.status, at: d.at, explicit: false, index, ...(event.seq === undefined ? {} : { seq: event.seq }) })
  }
  for (const { at, seq, index, message } of acceptedAgentMessages(events)) {
    const metadata = addressedAgentMessage(message, nodeId, parentId), source = object(message.source)
    if (!metadata || metadata.kind !== 'result' && !(metadata.kind === 'report' && metadata.reportKind === 'completed')) continue
    if (typeof metadata.messageId !== 'string' || !metadata.messageId) continue
    records.push({ status: metadata.kind === 'report' ? 'completed' : typeof metadata.resultStatus === 'string' ? metadata.resultStatus : 'completed', at, explicit: true, index,
      ...(seq === undefined ? {} : { seq }), messageId: metadata.messageId, ...(typeof source.effectId === 'string' ? { effectId: source.effectId } : {}) })
  }
  return records.sort((first, second) => first.index - second.index)
}
/** A rendered JSON receipt may carry the return id; native text-only receipts use the inbox effect id. */
function answerReceiptMessageId(data: Record<string, unknown>): string | undefined {
  const meta = object(data.meta)
  if (typeof meta.messageId === 'string') return meta.messageId
  try {
    const value = object(JSON.parse(text(object(data.message))))
    return typeof value.messageId === 'string' ? value.messageId : undefined
  } catch (_error) { return undefined /* Native confirmation text is not JSON. */ }
}
/** One accepted answer clears its replied-to question once, never a later question. */
export function parentQuestionFromLogs(childId: string, parentId: string | undefined, childEvents: readonly ObservedEvent[], parentEvents: readonly ObservedEvent[]): { text: string; at: number } | undefined {
  if (!parentId) return undefined
  type AnswerCall = { id: string; index: number; replyTo?: string }
  const calls = new Map<string, AnswerCall>(), receipts: { call: AnswerCall; messageId?: string }[] = [], receivedCalls = new Set<string>()
  for (const [index, event] of parentEvents.entries()) {
    const d = object(event.data)
    if (event.type === 'tool/call' && d.name === 'send_message') {
      let args: Record<string, unknown> = {}
      try { args = object(JSON.parse(String(d.arguments))) } catch (_error) { /* Invalid arguments are not an accepted reply. */ }
      if (args.kind === 'answer' && (args.agent_id === childId || args.to === childId)) {
        const id = String(d.callId)
        if (!calls.has(id)) calls.set(id, { id, index, ...(typeof args.reply_to === 'string' ? { replyTo: args.reply_to } : {}) })
      }
    } else if (event.type === 'tool/result') {
      const message = object(d.message), callId = String(message.toolCallId), call = calls.get(callId)
      if (call && message.isError !== true && !receivedCalls.has(callId)) {
        receivedCalls.add(callId); receipts.push({ call, messageId: answerReceiptMessageId(d) })
      }
    }
  }
  const seen = new Set<string>(), questions: { id: string; index: number }[] = []
  const open = new Map<string, { text: string; at: number }>()
  const terminal = ['completed', 'done', 'success', 'settled', 'error', 'failed', 'cancelled', 'aborted', 'stopped', 'interrupted']
  for (const { at, index, message } of acceptedAgentMessages(parentEvents)) {
    const metadata = addressedAgentMessage(message, childId, parentId)
    if (!metadata) continue
    if (metadata.kind === 'question' && typeof metadata.messageId === 'string' && !seen.has(metadata.messageId)) {
      seen.add(metadata.messageId); questions.push({ id: metadata.messageId, index }); open.set(metadata.messageId, { at, text: snippet(text(message)) })
    }
    if (metadata.kind === 'result' && terminal.includes(String(metadata.resultStatus ?? 'completed')) || metadata.kind === 'report' && metadata.reportKind === 'completed') open.clear()
  }
  const close = (replyTo?: string, call?: AnswerCall) => {
    const target = replyTo ?? (call ? questions.findLast(question => question.index <= call.index)?.id : questions.length === 1 ? questions[0]?.id : undefined)
    if (target) open.delete(target)
  }
  const inboxIds = new Set<string>(), inboxEffects = new Set<string>()
  const callsByEffect = new Map([...calls.values()].map(call => [`agent-message:${parentId}:${call.id}`, call]))
  for (const { message } of acceptedAgentMessages(childEvents)) {
    const source = object(message.source), legacy = object(source.message)
    const metadata = addressedAgentMessage(message, parentId, childId) ?? (source.senderSessionId === parentId && legacy.target === undefined && message.attributionV1 === undefined && source.attributionV1 === undefined ? legacy : undefined)
    if (metadata?.kind !== 'answer') continue
    const id = typeof metadata.messageId === 'string' ? metadata.messageId : typeof message.id === 'string' ? message.id : undefined
    const effect = typeof source.effectId === 'string' ? source.effectId : undefined
    if (id) inboxIds.add(id)
    if (effect) inboxEffects.add(effect)
    const call = (effect ? callsByEffect.get(effect) : undefined) ?? (id ? receipts.find(receipt => receipt.messageId === id)?.call : undefined)
    close(typeof metadata.replyTo === 'string' ? metadata.replyTo : call?.replyTo, call)
  }
  const receiptIds = new Set<string>()
  for (const receipt of receipts) {
    if (receipt.messageId && (inboxIds.has(receipt.messageId) || receiptIds.has(receipt.messageId)) || inboxEffects.has(`agent-message:${parentId}:${receipt.call.id}`)) continue
    if (receipt.messageId) receiptIds.add(receipt.messageId)
    close(receipt.call.replyTo, receipt.call)
  }
  return [...open.values()].at(-1)
}
/** A decision blocks only while its live foreground tool call is still executing. */
export function foregroundQuestionWait(sessionId: string, events: readonly ObservedEvent[], questions: readonly CollabQuestion[], running: boolean): boolean {
  if (!running) return false
  const pending = new Set<string>(), phases = new Map<string, 'open' | 'continued' | 'closed'>()
  for (const event of events) {
    const d = object(event.data)
    if (event.type === 'tool/call' && typeof d.callId === 'string') pending.add(d.callId)
    else if (event.type === 'tool/result') pending.delete(String(object(d.message).toolCallId))
    else if (event.type === 'turn/end') pending.clear()
    else if (event.type === 'user-question/batch' && typeof d.callId === 'string') {
      if (d.status === 'open' || d.status === 'continued') phases.set(d.callId, d.status)
      else if (d.status !== 'partial') phases.set(d.callId, 'closed')
    }
  }
  return questions.some(q => q.askerId === sessionId && (q.status === 'open' || q.status === 'partial')
    && pending.has(q.callId) && (phases.get(q.callId) ?? (q.status === 'open' ? 'open' : undefined)) === 'open')
}
export function mapQuestions(batches: readonly UserQuestionBatch[]): CollabQuestion[] {
  return batches.flatMap(batch => batch.questions.map(q => {
    const answer = batch.answers.find(a => a.id === q.id)
    const status = batch.deliveredAt !== undefined && answer ? (answer.selected.length === 0 && !answer.custom ? 'skipped' : 'answered')
      : batch.acceptedAt === undefined && batch.answers.length > 0 && ['open','continued','partial'].includes(batch.status) ? 'partial' : batch.status
    return { id: `${batch.sessionId}:${batch.callId}:${q.id}`, sessionId: batch.sessionId, callId: batch.callId, questionId: q.id,
      askerId: batch.asker, ...(q.header ? { header: q.header } : {}), text: q.question, ...(q.detail ? { context: q.detail } : {}),
      options: (q.options ?? []).map(o => ({ id: o.label, label: o.label, ...(o.description ? { hint: o.description } : {}) })),
      multiSelect: q.multiSelect === true, allowCustom: q.allowCustom !== false, createdAt: batch.createdAt, revision: batch.revision, status,
      ...(answer && batch.acceptedAt === undefined ? { staged: { selected: answer.selected, ...(answer.custom !== undefined ? { custom: answer.custom } : {}), ...(answer.selected.length === 0 && !answer.custom ? { skipped: true } : {}) } } : {}),
      ...(answer && batch.acceptedAt !== undefined ? { answer: { selected: answer.selected, ...(answer.custom !== undefined ? { custom: answer.custom } : {}), at: batch.acceptedAt } } : {}) }
  }))
}
