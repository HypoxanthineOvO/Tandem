/** Reconstruct neutral model-facing tool outcomes without changing the durable transcript. */
import type { IsolatedModelInput } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Message, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

/** Project the evaluation view of a committed history.
 * @param session - owning log, including error and recovery facts.
 * @param history - derived conversation messages in original order.
 * @param isolation - fixed input and tool policy.
 * @returns history with factual error receipts and no Harness tool guidance.
 */
export function isolatedHistory(session: Session, history: Message[], isolation: IsolatedModelInput): Message[] {
  const results = new Map<MessageId, SessionEvent<'tool/result'>['data']>()
  const calls = new Map<ToolCallId, string>()
  for (const message of history) {
    if (message.role === 'system' || message.role === 'developer'
      || message.role === 'user' && ('attributionV1' in message || !isolation.admits(message))) {
      throw new HarnessError('The isolated session contains nonliteral history; start a fresh session.', 'ISOLATED_HISTORY_CONFLICT')
    }
    if (message.role === 'assistant') {
      for (const block of message.content) if (block.type === 'tool-call') calls.set(block.id, block.name)
    }
  }
  if (history.some(message => message.role === 'tool' && message.isError)) {
    for (const event of session.ownEvents()) if (event.type === 'tool/result') results.set(event.data.message.id, event.data)
  }
  return history.map((message) => {
    if (message.role !== 'tool') return message
    const tool = calls.get(message.toolCallId)
    if (!message.isError) {
      if (tool === undefined || !isolation.toolNames.includes(tool)) {
        throw new HarnessError('The isolated session contains a result outside its selected tool set.', 'ISOLATED_HISTORY_CONFLICT')
      }
      isolation.validateToolResult?.(tool, message)
      return message
    }
    const fact = results.get(message.id)
    if (fact === undefined) throw new HarnessError('The isolated session lacks a durable tool receipt.', 'ISOLATED_HISTORY_CONFLICT')
    const { recovery, error } = fact
    return { ...message, content: [{ type: 'text', text: JSON.stringify({ kind: 'tool_outcome',
      ...(tool === undefined ? {} : { tool }), outcome: recovery?.outcome ?? 'error',
      ...(recovery === undefined ? {} : { cause: recovery.cause }), ...(error === undefined ? {} : { code: error.code }),
    }) }] }
  })
}
