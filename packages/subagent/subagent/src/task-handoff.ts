/** Host-owned, recipient-local task card delivery and reconciliation. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { FrozenResultWorkload } from './result-workload.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { attributedInput, systemInput } from './input-attribution.ts'
import { pluginRecordOf, type SessionId } from '@deepseek-ai/dsh-session'

export interface HandoffCard {
  readonly revision: number
  readonly digest: string
  readonly fields: Readonly<Record<string, unknown>>
  /** Exact Markdown tail, including its leading newlines. */
  readonly markdown: string
}
export interface TaskHandoffInput {
  readonly rootId: SessionId
  readonly ownerId: SessionId
  readonly attemptId: string
  readonly trigger: 'manual' | 'task-completed'
  readonly card: HandoffCard
  /** Read only when accepting a new delivery; a durable outbox retry uses its original sample. */
  readonly freezeWorkload?: () => FrozenResultWorkload | undefined
  /** Called immediately before delivery, while the receiving queue is held. */
  readonly current?: () => Promise<boolean>
}
export interface TaskHandoffIO {
  flush(): Promise<boolean>
  /** Accepts the exact frozen message synchronously into the recipient inbox. */
  send(message: UserMessage): void
}
export interface TaskHandoffResult {
  readonly status: 'delivered' | 'duplicate' | 'unconfirmed' | 'conflict'
  readonly messageId: MessageId
}

interface TaskHandoffSource extends Partial<FrozenResultWorkload> {
  readonly kind: 'task-handoff'
  readonly effectId: string
  readonly rootId: SessionId
  readonly ownerId: SessionId
  readonly recipientId: SessionId
  readonly attemptId: string
  readonly trigger: TaskHandoffInput['trigger']
  readonly revision: number
  readonly digest: string
}
interface Ready { readonly message: Omit<UserMessage, 'source'> & { readonly source: TaskHandoffSource }; readonly card: HandoffCard }
interface Receipt { readonly effectId: string; readonly messageId: MessageId }

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'task-handoff': TaskHandoffSource }
}
declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Frozen handoff card and exact inbox message before delivery.
     * @param data - Card and message to deliver after the checkpoint.
     */
    'subagent/task-handoff-ready': Ready
    /**
     * Confirmation that the exact handoff message was admitted to the inbox.
     * @param data - Effect and message identities.
     */
    'subagent/task-handoff-received': Receipt
  }
}
declare module '@deepseek-ai/cordis' {
  interface Events {
    'subagent/task-handoff-deliver'(recipient: Agent, input: TaskHandoffInput): Promise<TaskHandoffResult> | undefined
    /**
     * Let the Host handle a native settlement instead of sending its ordinary notice.
     * @mode serial
     * @param input - settled child, activation and outcome. A true result confirms card admission to its authorized recipient.
     */
    'subagent/task-handoff-completed'(input: { childId: SessionId; activationId: string; outcome: string; singleBatch?: true }): Promise<boolean> | undefined
  }
}

type Changes = {
  fromRevision: number | null
  toRevision: number
  basisUnavailable?: true
  changed: string[]
  added: string[]
  removed: string[]
  replaced: string[]
  markdownChanged?: true
}

function keyed(value: unknown): Map<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined
  const result = new Map<string, unknown>()
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return undefined
    const key = 'id' in item && typeof item.id === 'string' ? item.id
      : 'label' in item && typeof item.label === 'string' ? item.label : undefined
    if (key === undefined || result.has(key)) return undefined
    result.set(key, item)
  }
  return result
}

/** Diff against the last received card, not the last written revision. */
export function taskHandoffChanges(card: HandoffCard, previous?: HandoffCard, unknownBasis = false): Changes {
  const changes: Changes = {
    fromRevision: previous?.revision ?? null, toRevision: card.revision, changed: [], added: [], removed: [], replaced: [],
  }
  if (!previous) return { ...changes, ...(unknownBasis ? { basisUnavailable: true } : {}) }
  for (const field of new Set([...Object.keys(card.fields), ...Object.keys(previous.fields)])) {
    if (field === 'revision' || field === 'rootSessionId' || field === 'sessionId' || isDeepStrictEqual(card.fields[field], previous.fields[field])) continue
    changes.changed.push(field)
    const old = previous.fields[field], value = card.fields[field]
    const before = old === undefined && Array.isArray(value) ? new Map<string, unknown>() : keyed(old)
    const after = value === undefined && Array.isArray(old) ? new Map<string, unknown>() : keyed(value)
    if (before && after) {
      for (const [key, value] of after) {
        if (!before.has(key)) changes.added.push(`${field}:${key}`)
        else if (!isDeepStrictEqual(before.get(key), value)) changes.replaced.push(`${field}:${key}`)
      }
      for (const key of before.keys()) if (!after.has(key)) changes.removed.push(`${field}:${key}`)
    }
  }
  if (card.markdown !== previous.markdown) changes.markdownChanged = true
  return changes
}

/**
 * Freeze, admit and checkpoint one card. The caller serializes delivery per recipient.
 * @param recipient - exact live Agent whose own history supplies the basis and delivery receipts.
 * @param input - coordinates, card and trigger derived by a trusted Host caller.
 * @param io - recipient flush and admitted inbox writer. A failed flush is not a receipt.
 * @returns The stable message id and whether it was delivered, already admitted, or needs reconciliation.
 */
export async function deliverTaskHandoff(recipient: Agent, input: TaskHandoffInput, io: TaskHandoffIO): Promise<TaskHandoffResult> {
  const { rootId, ownerId, attemptId, trigger, card } = input
  const recipientId = recipient.id
  const effectId = `task-handoff:${createHash('sha256').update(JSON.stringify([rootId, ownerId, attemptId, recipientId, card.revision, card.digest])).digest('hex')}`
  const events = recipient.session.snapshotEvents(recipient.session.inheritedEventCount)
  const ready = new Map<string, Ready>(), received = new Map<string, { source: TaskHandoffSource; id: MessageId }>()
  const acked = new Map<string, MessageId>()
  const observe = (message: UserMessage): void => {
    if (message.source.kind === 'task-handoff' && message.source.recipientId === recipientId) received.set(message.source.effectId, { source: message.source, id: message.id })
  }
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (event.type === 'subagent/task-handoff-ready') {
      ready.set(event.data.message.source.effectId, event.data)
    } else if (event.type === 'subagent/task-handoff-received') {
      acked.set(event.data.effectId, event.data.messageId)
    } else if (record?.type === 'plugin:hypo-collab/handoff-ready' && record.data && typeof record.data === 'object') {
      const value = record.data as Partial<Ready>
      if (value.message?.source?.kind === 'task-handoff' && value.message.source.recipientId === recipientId && value.card) ready.set(value.message.source.effectId, { message: value.message, card: value.card })
    } else if (record?.type === 'plugin:hypo-collab/handoff-received' && record.data && typeof record.data === 'object') {
      const value = record.data as Partial<Receipt>
      if (typeof value.effectId === 'string' && typeof value.messageId === 'string') acked.set(value.effectId, value.messageId)
    } else if (event.type === 'user/message') observe(event.data)
    else if (event.type === 'agent/inbox/spliced') for (const message of event.data.inserted) observe(message)
  }
  const previousReceipt = received.get(effectId)?.id ?? acked.get(effectId)
  if (previousReceipt !== undefined) {
    try { return { status: await io.flush() ? 'duplicate' : 'unconfirmed', messageId: previousReceipt } }
    catch (_error) { return { status: 'unconfirmed', messageId: previousReceipt } }
  }
  const earlier = Array.from(received.values()).findLast(({ source }) => source.ownerId === ownerId && source.rootId === rootId)?.source
  let pending = ready.get(effectId)
  if (pending === undefined) {
    const base = earlier === undefined ? undefined : ready.get(earlier.effectId)?.card
    const changes = taskHandoffChanges(card, base, earlier !== undefined && base === undefined)
    const data = JSON.stringify({
      card: { owner: ownerId, revision: card.revision, digest: card.digest, fields: card.fields, markdown: card.markdown }, changes,
    })
    const sample = input.freezeWorkload?.()
    const source: TaskHandoffSource = { ...sample, kind: 'task-handoff', effectId, rootId, ownerId, recipientId, attemptId, trigger, revision: card.revision, digest: card.digest }
    const message = createUserMessage({ ...attributedInput([{ type: 'text', text: data },
      ...(sample === undefined ? [] : [{ type: 'text' as const, text: sample.workloadText.zh }])], systemInput(recipientId, '任务卡交接')), source })
    pending = { message, card }
    recipient.session.append('subagent/task-handoff-ready', pending)
  }
  const messageId = pending.message.id
  try {
    if (!await io.flush()) return { status: 'unconfirmed', messageId }
    if (input.current && !await input.current()) return { status: 'conflict', messageId }
    io.send(pending.message)
    if (!await io.flush()) return { status: 'unconfirmed', messageId }
    recipient.session.append('subagent/task-handoff-received', { effectId, messageId })
    if (!await io.flush()) return { status: 'unconfirmed', messageId }
    return { status: 'delivered', messageId }
  } catch (_error) {
    // A later call must reconcile the durable inbox before attempting send again.
    return { status: 'unconfirmed', messageId }
  }
}
