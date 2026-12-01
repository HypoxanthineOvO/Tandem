/** Exact decision previews and authorization derived from the branch's own durable input. */
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { browserPromptSourceOf } from '../input-attribution.ts'
import { stableJson, type ContinuityHumanConfirmation, type ContinuityPatch } from '@deepseek-ai/dsh-continuity'
import type { Session, SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import { type UserMessage } from '@deepseek-ai/dsh-llm'
import { userInputBody } from '../input-attribution.ts'
import type { ContinuityCommitInput } from '../continuity-types.ts'

interface FrozenDecision {
  readonly branchSessionId: SessionId
  readonly mainSessionId: SessionId
  readonly baseRev: number
  readonly patch: readonly ContinuityPatch[]
  readonly reason: string
  readonly proposal: boolean
}

/** Only this branch can display and authorize this pending decision. */
export interface DecisionPreview extends FrozenDecision {
  readonly previewId: string
  readonly digest: string
  readonly displayText: string
  readonly confirmationText: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Branch-local preview; never writes or delivers to the main ledger.
     * @param data - Frozen decision and its exact confirmation prompt.
     */
    'continuity/preview': DecisionPreview
  }
}

/** Check the Host-created browser Peer, not caller-declared interaction capabilities. */
export function isBrowserOwner(ctx: Context): boolean {
  return browserPromptSourceOf(ctx).viaBrowserPeer === true
}

export function freezeDecision(branchSessionId: SessionId, mainSessionId: SessionId, baseRev: number,
  input: Pick<ContinuityCommitInput, 'patch' | 'reason' | 'proposal'>): { decision: FrozenDecision; digest: string } {
  if (!Number.isSafeInteger(baseRev) || baseRev < 0 || input.patch.length === 0 || input.patch.length > 32
    || input.reason.length > 512 || input.reason.trim() === '' || /[\r\n]/u.test(input.reason)) {
    throw new Error('决议需要有效账本版本、1–32 个字段和一行非空原因（最多 512 字符）。')
  }
  const seen = new Set<string>()
  const patch = input.patch.map((item) => {
    const key = item.key.normalize('NFC').trim()
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.:/-]{0,127}$/u.test(key) || Object.hasOwn(Object.prototype, key) || seen.has(key)) {
      throw new Error('决议字段必须有效且不得重复。')
    }
    seen.add(key)
    return { key, before: item.before ?? null, after: item.after ?? null }
  }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const encoded = stableJson({ branchSessionId, mainSessionId, baseRev, patch, reason: input.reason, proposal: input.proposal === true })
  if (Buffer.byteLength(encoded) > 8192) throw new Error('决议预览超过 8192 字节，请缩小决议范围。')
  const decision = JSON.parse(encoded) as FrozenDecision
  return { decision, digest: createHash('sha256').update(encoded).digest('hex') }
}

export function makePreview(frozen: ReturnType<typeof freezeDecision>): DecisionPreview {
  const { decision, digest } = frozen
  const previewId = randomUUID()
  const confirmationText = `确认提交 ${previewId}`
  const literal = JSON.stringify(decision, null, 2).replace(/[\x60<>&\u202a-\u202e\u2066-\u2069]/gu,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
  const displayText = `拟提交的连续性决议：\n\n\`\`\`json\n${literal}\n\`\`\`\n\n确认提交吗？如确认，请回复：\n\n${confirmationText}`
  return { ...decision, previewId, digest, displayText, confirmationText }
}

export function latestPreview(events: readonly SessionEvent[]): DecisionPreview | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'continuity/preview') return event.data
  }
  return undefined
}

function hasExactText(message: UserMessage, text: string): boolean {
  const body = userInputBody(message)
  const part = body[0]
  return body.length === 1 && part?.type === 'text' && part.text === text
}

/**
 * Admit only the first exact browser reply to the last complete preview display on the current branch turn.
 * Compare both durable copies of the body without their Host sender blocks.
 */
export function confirmationOf(session: Session, preview: DecisionPreview): ContinuityHumanConfirmation | undefined {
  const events = session.snapshotEvents(session.inheritedEventCount)
  const start = events.findLastIndex(event => event.type === 'continuity/preview' && event.data.previewId === preview.previewId)
  if (start < 0) return undefined
  const own = events.slice(start + 1)
  const inserted = new Map<UserMessage['id'], UserMessage>()
  let displaySeq: number | undefined
  let confirmation: ContinuityHumanConfirmation | undefined
  let seenTurnStart = false
  for (const event of own) {
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) {
        if (inserted.has(message.id)) continue
        if (confirmation !== undefined) return undefined
        inserted.set(message.id, message)
      }
    } else if (event.type === 'assistant/message' && confirmation === undefined) {
      const content = event.data.message.content.filter(block => block.type !== 'reasoning')
      displaySeq = event.data.interrupted !== true && content.length === 1 && content[0]?.type === 'text'
        && content[0].text.trim() === preview.displayText ? event.seq : undefined
      // A reply queued before the complete display cannot authorize that display.
      inserted.clear()
      seenTurnStart = false
    } else if (event.type === 'turn/start') {
      if (confirmation !== undefined) return undefined
      seenTurnStart = true
    } else if (event.type === 'turn/end' && confirmation !== undefined) {
      return undefined
    } else if (event.type === 'user/message') {
      const original = inserted.get(event.data.id)
      if (original === undefined) continue
      const source = original.source
      const admitted = event.data.source
      if (confirmation !== undefined || !seenTurnStart || displaySeq === undefined || source.kind !== 'user'
        || !('viaBrowserPeer' in source) || source.viaBrowserPeer !== true
        || !('humanConfirmation' in source) || source.humanConfirmation !== true || !('rpcId' in source)
        || typeof source.rpcId !== 'string' || !source.rpcId || admitted.kind !== 'user' || !('rpcId' in admitted) || admitted.rpcId !== source.rpcId
        || !hasExactText(original, preview.confirmationText) || !hasExactText(event.data, preview.confirmationText)) return undefined
      confirmation = { previewId: preview.previewId, digest: preview.digest, branchSessionId: session.id,
        confirmationRpcId: source.rpcId, userMessageId: event.data.id, inputSeq: event.seq, displaySeq }
    }
  }
  return confirmation
}
