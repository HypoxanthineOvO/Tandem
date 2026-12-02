/** Cold summaries retain only event coordinates required to join collaboration facts. */
import { object, snippet, text, type ObservedEvent } from './util.ts'

export function factEvents(events: readonly ObservedEvent[]): ObservedEvent[] {
  const rows: ObservedEvent[] = []
  for (const event of events) {
    const d = object(event.data)
    switch (event.type) {
      case 'agent/inbox/spliced': case 'user/message': {
        const values = event.type === 'user/message' ? [d] : Array.isArray(d.inserted) ? d.inserted : []
        const messages = values.flatMap(value => {
          const message = object(value), source = object(message.source)
          if (source.kind !== 'agent-message' && source.kind !== 'subagent-delegation') return []
          const metadata = object(source.message)
          return [{ source, id: message.id, attributionV1: message.attributionV1,
            ...(metadata.kind === 'question' ? { text: snippet(text(message)) } : {}) }]
        })
        if (messages.length) rows.push({ ...event, data: event.type === 'user/message' ? messages[0] : { inserted: messages } })
        break
      }
      case 'tool/call': {
        let args: Record<string, unknown> = {}
        if (d.name === 'send_message') {
          try { args = object(JSON.parse(String(d.arguments))) } catch (_error) { /* No accepted message metadata in malformed arguments. */ }
        }
        rows.push({ ...event, data: { name: d.name, callId: d.callId,
          ...(args.kind === 'answer' ? { arguments: JSON.stringify({ kind: 'answer', to: args.to, agent_id: args.agent_id, reply_to: args.reply_to }) } : {}) } })
        break
      }
      case 'tool/result': {
        const message = object(d.message), meta = object(d.meta), value = text(message)
        rows.push({ ...event, data: { message: { toolCallId: message.toolCallId, isError: message.isError, ...(value.startsWith('{"messageId":') && value.length <= 1024 ? { text: value } : {}) }, meta: { messageId: meta.messageId } } })
        break
      }
      case 'turn/start': case 'turn/end': case 'subagent/descriptor': case 'lifecycle/checkpoint': case 'lifecycle/revoked':
      case 'request/context': case 'request/header': case 'llm/retry': case 'llm/retry-started': case 'assistant/message':
      case 'plugin:hypo-collab/task-snapshot': case 'plugin:hypo-collab/result': case 'user-question/batch': {
        const { turn, reason, mode, label, cursor, checkpointSeq, requestId, revision, nodeId, status, at, callId } = d
        rows.push({ ...event, data: { turn, reason: { kind: object(reason).kind }, mode, label, cursor, checkpointSeq, requestId, revision, nodeId, status, at, callId } })
        break
      }
    }
  }
  return rows
}
