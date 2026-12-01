/** Historical reminder recognition and managed inbox effect lookup. */
import { isDeepStrictEqual } from 'node:util'
import { userInputBody } from './input-attribution.ts'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SubagentError } from './error.ts'

/** Recognize historical reminders without granting any report authorization. */
export function isLegacySummaryReminder(message: UserMessage): boolean {
  const source = message.source
  return source.kind === 'subagent-human-summary-reminder' || source.kind === 'agent-message' && source.summaryPermit !== undefined
}

/** Match the latest accepted browser input, including a steer after delegation input. */
export function lastAdmittedBrowserInput(events: readonly SessionEvent[], currentTurnOnly = true): UserMessage | undefined {
  const start = currentTurnOnly ? events.findLastIndex(event => event.type === 'turn/start') : -1
  const browser = (message: UserMessage) => message.source.kind === 'user' && 'viaBrowserPeer' in message.source && message.source.viaBrowserPeer === true
  const inserted = new Set<MessageId>()
  for (const event of events) if (event.type === 'agent/inbox/spliced') for (const message of event.data.inserted) if (browser(message)) inserted.add(message.id)
  for (let i = events.length - 1; i > start; i--) {
    const event = events[i]
    if (event?.type === 'user/message' && inserted.has(event.data.id) && browser(event.data)) return event.data
  }
  return undefined
}

/**
 * Find the one parent inbox receipt. A byte-identical replay is idempotent, not another report.
 * @param events - actual recipient's Session history.
 * @param effectId - permit-derived delivery effect.
 * @param proposed - newly proposed report, when comparing a summary replay.
 * @param accepts - optional check that a staged input reached the caller's admission point.
 * @returns original inbox message id, or undefined for an unused permit.
 * @throws {SubagentError} A used summary permit cannot submit different content.
 */
export function effectMessageId(
  events: readonly SessionEvent[], effectId: string, proposed?: UserMessage, accepts?: (id: MessageId) => boolean,
): MessageId | undefined {
  for (const event of events) {
    const messages = event.type === 'user/message' ? [event.data]
      : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
    for (const message of messages) {
      if (!('effectId' in message.source) || message.source.effectId !== effectId) continue
      if (accepts?.(message.id) === false) continue
      if (proposed !== undefined && !isDeepStrictEqual(userInputBody(proposed), userInputBody(message))) {
        throw new SubagentError('This human-summary reminder already delivered a different report.', 'INPUT_CLOSED')
      }
      return message.id
    }
  }
  return undefined
}
