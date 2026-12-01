/** Host-authored sender attribution shared by native and external user-role inputs. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { MessageId } from './brand.ts'
import type { UserMessage } from './message.ts'
import type { ContentBlock } from './types.ts'

type SessionId = Branded<'SessionId'>

/** Wire labels for the sender's position relative to the recipient at admission. */
export const attributionRelations = {
  user: '用户', superior: '上级', subordinate: '下级', peer: '同级', self: '自己', system: '系统', unknown: '来源未确认',
} as const

/** Wire labels for the Host-selected purpose of the input. */
export const attributionCategories = {
  'direct-input': '直接消息', delegation: '委派', message: '消息（Agent 转述）', question: '提问', answer: '答复',
  report: '报告', result: '结果', 'human-summary': '真人对话简报', 'human-summary-reminder': '真人对话简报提醒',
  'user-question-reply': '问答回复', settlement: '结算', notice: '通知', reminder: '提醒',
} as const

/** Durable sender identity and purpose, not an authorization or a claim in the message body. */
export interface AttributionV1 {
  readonly senderKind: 'human' | 'agent' | 'system'
  readonly senderSessionId?: SessionId
  readonly roleId?: string
  readonly displayName: string
  readonly relation: keyof typeof attributionRelations
  readonly category: keyof typeof attributionCategories
  readonly recipientSessionId: SessionId
  readonly relatedMessageId?: MessageId
}

function singleLine(label: string): string {
  return label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}〔〕｜（）]/gu, ' ').replace(/\s+/gu, ' ').trim()
}

/**
 * Prefix the exact body with one signed text block. Only Host producers supply identity.
 * The heading is `〔relation｜sender（role）｜category〕`; when the sender has no role and its name
 * equals the relation label, the sender column is omitted (`〔用户｜直接消息〕`).
 * @param content - unchanged original blocks, including attachments.
 * @param origin - identity and category resolved by the producer.
 * @param roleLabel - verified display label for the role; defaults to the role ID.
 * @returns The blocks and metadata to store together on the same input record.
 */
export function attributedInput(content: readonly ContentBlock[], origin: AttributionV1, roleLabel?: string) {
  const displayName = singleLine(origin.displayName) || '来源未确认'
  const role = singleLine(roleLabel ?? origin.roleId ?? '')
  const attributionV1: AttributionV1 = { ...origin, displayName }
  const relation = attributionRelations[origin.relation]
  // A sender named exactly like its relation (the human "用户") would repeat the column; it is written once.
  const sender = !role && displayName === relation ? '' : `｜${displayName}${role ? `（${role}）` : ''}`
  const heading = `〔${relation}${sender}｜${attributionCategories[origin.category]}〕\n`
  return { attributionV1, content: [{ type: 'text' as const, text: heading }, ...content] }
}

/**
 * Get the body used by Host commands, without treating a body-supplied header as attribution.
 * @param message - one durable native input.
 * @returns Its original body blocks; historical inputs remain unchanged.
 */
export function userInputBody(message: Pick<UserMessage, 'content' | 'attributionV1'>): readonly ContentBlock[] {
  return message.attributionV1 === undefined ? message.content : message.content.slice(1)
}

/**
 * Describe human input accepted by a trusted human endpoint; never infer it from user wire role.
 * @param recipientSessionId - session accepting the input.
 * @param category - distinguishes a direct message from a question-card response.
 * @returns Attribution for an anonymous human in the addressed session.
 */
export function humanInput(recipientSessionId: SessionId, category: 'direct-input' | 'user-question-reply' = 'direct-input'): AttributionV1 {
  return { senderKind: 'human', displayName: '用户', relation: 'user', category, recipientSessionId }
}

/**
 * Describe an input produced by a named Host subsystem.
 * @param recipientSessionId - session receiving the input.
 * @param displayName - name of the producing subsystem, not its relay Agent.
 * @param category - subtype of the Host input.
 * @param relatedMessageId - optional original input correlated by the Host.
 * @returns System attribution to store with the signed content.
 */
export function systemInput(recipientSessionId: SessionId, displayName: string, category: 'notice' | 'settlement' | 'reminder' | 'human-summary-reminder' = 'notice', relatedMessageId?: MessageId): AttributionV1 {
  return { senderKind: 'system', displayName, relation: 'system', category, recipientSessionId,
    ...(relatedMessageId === undefined ? {} : { relatedMessageId }) }
}
