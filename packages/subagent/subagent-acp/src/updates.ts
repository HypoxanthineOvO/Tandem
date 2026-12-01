/** ACP v1 message grouping and trace routing for one prompt turn.
 * @module @deepseek-ai/dsh-subagent-acp/updates
 */
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Trace channels remain separate from assistant output; no trace is persisted here. */
export type AcpTraceSink = (channel: 'thought' | 'tool' | 'other', update: SessionUpdate) => void

/** Collect assistant chunks by optional message id, preserving first-seen message order. */
export class AcpTurnOutput {
  private readonly messages: { text: string }[] = []
  private readonly byId = new Map<string, { text: string }>()
  private anonymous: { text: string } | undefined

  /** Route an update; trace callback failures are owned by the caller.
   * @param update - a validated ACP v1 session update.
   * @param trace - optional trace consumer; absent means traces are discarded.
   */
  push(update: SessionUpdate, trace?: AcpTraceSink): void {
    if (update.sessionUpdate !== 'agent_message_chunk') {
      const channel = update.sessionUpdate === 'agent_thought_chunk' ? 'thought'
        : update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update' ? 'tool' : 'other'
      trace?.(channel, update)
      return
    }
    if (update.content.type !== 'text' || update.content.text.length === 0) return
    const id = update.messageId
    let message: { text: string } | undefined
    if (id === undefined || id === null) {
      message = this.anonymous
      if (message === undefined) {
        message = { text: '' }
        this.messages.push(message)
        this.anonymous = message
      }
    } else {
      this.anonymous = undefined
      message = this.byId.get(id)
      if (message === undefined) {
        message = { text: '' }
        this.byId.set(id, message)
        this.messages.push(message)
      }
    }
    message.text += update.content.text
  }

  /** Return a stable snapshot of assistant text only, including partial messages.
   * @returns ordered text blocks; empty when no assistant text was received.
   */
  collect(): readonly ContentBlock[] {
    return this.messages.map(message => ({ type: 'text' as const, text: message.text }))
  }
}
