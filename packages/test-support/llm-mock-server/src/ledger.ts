/** Wire history extraction and assertion helpers; message objects are never rewritten. */

import type { IncomingHttpHeaders } from 'node:http'
import { fieldsOf } from './script.ts'
import type { MockLlmDuplicate, MockLlmProtocol, MockLlmRequestMatch } from './types.ts'

const ENDPOINTS = [
  ['/v1/messages', 'anthropic-messages'],
  ['/v1/chat/completions', 'openai-chat-completions'],
  ['/v1/responses', 'openai-responses'],
] as const

/**
 * Identify the protocol and the gateway path prefix.
 * @param path - Request pathname, without query parameters.
 * @returns The protocol and source prefix; undefined outside the supported endpoints.
 */
export function endpointOf(path: string): { protocol: MockLlmProtocol; source: string } | undefined {
  for (const [suffix, protocol] of ENDPOINTS) {
    if (path.endsWith(suffix)) return { protocol, source: path.slice(0, -suffix.length) }
  }
  return undefined
}

/**
 * Recover the wire message array without editing any message or content fields.
 * @param protocol - Endpoint accepting the request.
 * @param body - Decoded wire request.
 * @returns The complete messages/input array, or an empty array for non-array input.
 */
export function messagesOf(protocol: MockLlmProtocol, body: unknown): readonly unknown[] {
  const value = fieldsOf(body)?.[protocol === 'openai-responses' ? 'input' : 'messages']
  return Array.isArray(value) ? value : []
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => contentText(fieldsOf(part)?.['text'])).join('')
  return ''
}

/**
 * Test a queue's routing criteria against the original wire request.
 * @param match - Criteria, or undefined for a catch-all queue.
 * @param input - Protocol, source prefix, raw JSON, raw message list, and incoming headers.
 * @returns Whether all supplied criteria matched.
 */
export function matchesRequest(match: MockLlmRequestMatch | undefined, input: {
  protocol: MockLlmProtocol
  source: string
  body: unknown
  messages: readonly unknown[]
  headers: IncomingHttpHeaders
}): boolean {
  if (match === undefined) return true
  if (match.protocol !== undefined && match.protocol !== input.protocol) return false
  if (match.sourcePrefix !== undefined && input.source !== match.sourcePrefix
    && (match.sourcePrefix === '' || !input.source.startsWith(`${match.sourcePrefix}/`))) return false
  const body = fieldsOf(input.body)
  if (match.model !== undefined && match.model !== body?.['model']) return false
  const sessionMarker = match.sessionMarker
  if (sessionMarker !== undefined) {
    const metadata = fieldsOf(body?.['metadata'])
    const values = [
      input.headers['x-session-id'], input.headers['session_id'], input.headers['x-opencode-session'],
      body?.['session_id'], body?.['sessionId'], body?.['prompt_cache_key'],
      metadata?.['session_id'], metadata?.['sessionId'], metadata?.['user_id'],
    ]
    if (!values.flat().some(value => typeof value === 'string' && value.includes(sessionMarker))) return false
  }
  const systemMarker = match.systemMarker
  if (systemMarker !== undefined) {
    const values = [body?.['system'], body?.['instructions']]
    for (const wire of input.messages) {
      const message = fieldsOf(wire)
      if (message?.['role'] === 'system' || message?.['role'] === 'developer') values.push(message['content'])
    }
    if (!values.some(value => contentText(value).includes(systemMarker))) return false
  }
  const userMarker = match.userMarker
  if (userMarker !== undefined && !input.messages.some((wire) => {
    const message = fieldsOf(wire)
    if (message?.['role'] !== 'user') return false
    const content = message['content']
    return contentText(Array.isArray(content) ? content.filter(part => fieldsOf(part)?.['type'] !== 'tool_result') : content).includes(userMarker)
  })) return false
  return true
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  const object = fieldsOf(value)
  if (object === undefined) return value
  return Object.fromEntries(Object.keys(object).sort().map(key => [key, canonical(object[key])]))
}

/**
 * Flag duplicate candidates within one wire history, not legitimate replay across requests.
 * Identical user content and attribution may be intentional. Tools compare by call ID when present.
 * @param messages - Wire entries from a request's ledger record.
 * @returns Duplicates in wire order, using zero-based message indices.
 */
export function findDuplicateMockMessages(messages: readonly unknown[]): MockLlmDuplicate[] {
  const seen = new Map<string, number>()
  const duplicates: MockLlmDuplicate[] = []
  const add = (kind: 'user' | 'tool', key: string, index: number, toolCallId?: string): void => {
    const signature = JSON.stringify([kind, key])
    const firstIndex = seen.get(signature)
    if (firstIndex === undefined) seen.set(signature, index)
    else duplicates.push({ kind, firstIndex, duplicateIndex: index, ...toolCallId === undefined ? {} : { toolCallId } })
  }
  const addTool = (id: unknown, fallback: unknown, index: number): void => {
    if (typeof id === 'string' && id.length > 0) add('tool', JSON.stringify(['call', id]), index, id)
    else add('tool', JSON.stringify(['message', canonical(fallback)]), index)
  }
  for (const [index, value] of messages.entries()) {
    const message = fieldsOf(value)
    if (message === undefined) continue
    const { role, type, content } = message
    if (type === 'function_call_output' || role === 'tool') {
      addTool(type === 'function_call_output' ? message['call_id'] : message['tool_call_id'], message, index)
    } else if (role === 'user') {
      let userContent: unknown = content
      if (Array.isArray(content)) {
        userContent = content.filter((value) => {
          const block = fieldsOf(value)
          if (block?.['type'] !== 'tool_result') return true
          addTool(block['tool_use_id'], block, index)
          return false
        })
        if (content.length > 0 && Array.isArray(userContent) && userContent.length === 0) continue
      }
      const attribution = Object.fromEntries(Object.entries(message).filter(([key]) =>
        key === 'name' || key === 'source' || key.startsWith('sender') || key === 'message_source'))
      add('user', JSON.stringify(canonical([userContent, attribution])), index)
    }
  }
  return duplicates
}

/**
 * Split a delimited sender header from the first line without validating its labels or changing the input.
 * @param text - Original user text from the model request.
 * A two-column header (`〔用户｜直接消息〕`) names a sender equal to its relation.
 * @returns The header columns, or undefined if the first line has no delimited header.
 */
export function parseMockSenderHeader(text: string): { relation: string; sender: string; category: string } | undefined {
  const end = text.indexOf('\n')
  const first = (end === -1 ? text : text.slice(0, end)).replace(/\r$/, '')
  if (!first.startsWith('〔') || !first.endsWith('〕')) return undefined
  const columns = first.slice(1, -1).split('｜')
  if (columns.length === 2) {
    const [relation, category] = columns as [string, string]
    return { relation, sender: relation, category }
  }
  const [relation, sender, category] = columns
  if (columns.length !== 3 || relation === undefined || sender === undefined || category === undefined) return undefined
  return { relation, sender, category }
}
