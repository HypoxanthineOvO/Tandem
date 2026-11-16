/** One row per durable user-question identity; no guessed escalation origin. */
import type { UserQuestionBatch } from '@deepseek-ai/dsh-user-questions'
import type { CollabQuestion } from './collab-snapshot.ts'
import { object, snippet, text, type ObservedEvent } from './util.ts'
/** Inbox acceptance and later model admission are the same native message, not two replies. */
export function acceptedAgentMessages(events: readonly ObservedEvent[]): { at: number; message: Record<string, unknown> }[] {
  const seen = new Set<string>(), accepted: { at: number; message: Record<string, unknown> }[] = []
  for (const event of events) {
    const d = object(event.data), values = event.type === 'user/message' ? [d] : event.type === 'agent/inbox/spliced' && Array.isArray(d.inserted) ? d.inserted : []
    for (const value of values) {
      const message = object(value), source = object(message.source), metadata = object(source.message)
      if (source.kind !== 'agent-message') continue
      const id = typeof metadata.messageId === 'string' ? metadata.messageId : typeof message.id === 'string' ? message.id : undefined
      const key = id === undefined ? undefined : JSON.stringify([source.senderSessionId, id])
      if (key && seen.has(key)) continue
      if (key) seen.add(key)
      accepted.push({ at: event.time, message })
    }
  }
  return accepted
}
/** Preserve the acceptance time: consuming an old result must not settle a later turn. */
export function taskOutcomeFromLogs(events: readonly ObservedEvent[], nodeId: string): { status: string; at: number } | undefined {
  let result: { status: string; at: number } | undefined
  const accept = (status: string, at: number) => { if (!result || at >= result.at) result = { status, at } }
  for (const event of events) {
    const d = object(event.data)
    if (event.type === 'plugin:agent-teams/result' && d.nodeId === nodeId && typeof d.status === 'string' && typeof d.at === 'number') accept(d.status, d.at)
  }
  for (const { at, message } of acceptedAgentMessages(events)) {
    const source = object(message.source), metadata = object(source.message)
    if (source.senderSessionId === nodeId && (metadata.kind === 'result' || metadata.kind === 'report' && metadata.reportKind === 'completed')) accept(typeof metadata.resultStatus === 'string' ? metadata.resultStatus : 'completed', at)
  }
  return result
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
  type AnswerCall = { id: string; at: number; replyTo?: string }
  const operations: { kind: 'question' | 'answer' | 'settle'; at: number; id?: string; text?: string; replyTo?: string; targetAt?: number }[] = []
  const calls = new Map<string, AnswerCall>(), receipts: { call: AnswerCall; at: number; messageId?: string }[] = [], receivedCalls = new Set<string>()
  for (const event of parentEvents) {
    const d = object(event.data)
    if (event.type === 'tool/call' && d.name === 'send_message') {
      let args: Record<string, unknown> = {}
      try { args = object(JSON.parse(String(d.arguments))) } catch (_error) { /* Invalid arguments are not an accepted reply. */ }
      if (args.kind === 'answer' && (args.agent_id === childId || args.to === childId)) {
        const id = String(d.callId)
        if (!calls.has(id)) calls.set(id, { id, at: event.time, ...(typeof args.reply_to === 'string' ? { replyTo: args.reply_to } : {}) })
      }
    } else if (event.type === 'tool/result') {
      const message = object(d.message), callId = String(message.toolCallId), call = calls.get(callId)
      if (call && message.isError !== true && !receivedCalls.has(callId)) {
        receivedCalls.add(callId); receipts.push({ call, at: event.time, messageId: answerReceiptMessageId(d) })
      }
    }
  }
  for (const { at, message } of acceptedAgentMessages(parentEvents)) {
    const source = object(message.source), metadata = object(source.message)
    if (source.senderSessionId !== childId || metadata.target !== parentId) continue
    if (metadata.kind === 'question' && typeof metadata.messageId === 'string') operations.push({ kind: 'question', at, id: metadata.messageId, text: snippet(text(message)) })
    if (metadata.kind === 'result' || metadata.kind === 'report' && metadata.reportKind === 'completed') operations.push({ kind: 'settle', at })
  }
  const inboxIds = new Set<string>(), inboxEffects = new Set<string>()
  const callsByEffect = new Map([...calls.values()].map(call => [`agent-message:${parentId}:${call.id}`, call]))
  for (const { at, message } of acceptedAgentMessages(childEvents)) {
    const source = object(message.source), metadata = object(source.message)
    if (source.senderSessionId !== parentId || metadata.kind !== 'answer' || metadata.target !== undefined && metadata.target !== childId) continue
    const id = typeof metadata.messageId === 'string' ? metadata.messageId : typeof message.id === 'string' ? message.id : undefined
    const effect = typeof source.effectId === 'string' ? source.effectId : undefined
    if (id) inboxIds.add(id)
    if (effect) inboxEffects.add(effect)
    const call = (effect ? callsByEffect.get(effect) : undefined) ?? (id ? receipts.find(receipt => receipt.messageId === id)?.call : undefined)
    const replyTo = typeof metadata.replyTo === 'string' ? metadata.replyTo : call?.replyTo
    operations.push({ kind: 'answer', at, targetAt: call?.at ?? at, ...(replyTo ? { replyTo } : {}) })
  }
  const receiptIds = new Set<string>()
  for (const receipt of receipts) {
    if (receipt.messageId && (inboxIds.has(receipt.messageId) || receiptIds.has(receipt.messageId)) || inboxEffects.has(`agent-message:${parentId}:${receipt.call.id}`)) continue
    if (receipt.messageId) receiptIds.add(receipt.messageId)
    operations.push({ kind: 'answer', at: receipt.at, targetAt: receipt.call.at, ...(receipt.call.replyTo ? { replyTo: receipt.call.replyTo } : {}) })
  }
  const questions = operations.filter(operation => operation.kind === 'question').sort((a, b) => a.at - b.at)
  const open = new Map<string, { text: string; at: number }>(), seen = new Set<string>()
  for (const operation of operations.sort((a, b) => a.at - b.at)) {
    if (operation.kind === 'question' && operation.id && !seen.has(operation.id)) { seen.add(operation.id); open.set(operation.id, { text: operation.text ?? '', at: operation.at }) }
    else if (operation.kind === 'answer') {
      const target = operation.replyTo ?? questions.findLast(question => question.at <= (operation.targetAt ?? operation.at))?.id
      if (target) open.delete(target)
    } else if (operation.kind === 'settle') open.clear()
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
      ...(answer ? { answer: { selected: answer.selected, ...(answer.custom !== undefined ? { custom: answer.custom } : {}), at: batch.acceptedAt ?? batch.createdAt } } : {}) }
  }))
}
