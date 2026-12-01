/** Validate isolated model requests after SDK serialization and before HTTP dispatch. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'

/** Stop when an SDK stream reports a different model or explicit fallback.
 * @param event - SDK-normalized provider event before any content emission.
 * @param model - exact requested wire model ID.
 */
export function checkLiteralResponse(event: unknown, model: string): void {
  const row = record(event)
  const observed = row?.model ?? record(row?.message)?.model ?? record(row?.response)?.model
  if (typeof observed === 'string' && observed !== model) {
    throw new LlmError(`Clean evaluation refused a different reported response model (requested ${model}, received ${observed}).`, 'LITERAL_RESPONSE_MODEL_MISMATCH')
  }
  if (record(row?.content_block)?.type === 'fallback') {
    throw new LlmError('Clean evaluation refused a provider model fallback.', 'LITERAL_RESPONSE_MODEL_MISMATCH')
  }
}

const MESSAGE_FIELDS = { 'anthropic-messages': 'messages', 'openai-completions': 'messages', 'openai-responses': 'input' } as const

function record(input: unknown): Record<string, unknown> | undefined {
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : undefined
}

/** Reject transports without a verified literal HTTP serialization path.
 * @param api - selected SDK API.
 * @returns the conversation field of its final JSON body.
 */
export function literalWireField(api: string): 'messages' | 'input' {
  switch (api) {
    case 'anthropic-messages':
    case 'openai-completions':
    case 'openai-responses': return MESSAGE_FIELDS[api]
    case 'openai-codex-responses':
      throw new LlmError('Native Codex Responses requires instructions and cannot run a clean evaluation. Select an OpenAI Responses route.', 'LITERAL_WIRE_UNSUPPORTED')
    default:
      throw new LlmError(`The ${api} transport has no verified clean evaluation serialization.`, 'LITERAL_WIRE_UNSUPPORTED')
  }
}

/** Verify the actual HTTP body, not an intermediate SDK request object.
 * @param input - Fetch URL or Request.
 * @param init - Fetch initialization provided by the SDK.
 * @param field - conversation field of the already-admitted transport.
 * @param model - exact model ID selected for the request.
 * @param tools - selected tool schemas, absent for a tool-free request.
 * @param messages - admitted durable conversation.
 */
export async function checkLiteralWire(input: Parameters<typeof fetch>[0], init: RequestInit | undefined,
  field: 'messages' | 'input', model: string, tools: readonly ToolSchema[] | undefined, messages: readonly RequestMessage[]): Promise<void> {
  const fail = (why: string): never => { throw new LlmError(`Clean evaluation was not sent: ${why}.`, 'LITERAL_WIRE_VIOLATION') }
  const serialized = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  let json: unknown
  try {
    if (typeof serialized !== 'string' && !Buffer.isBuffer(serialized)) return fail('unsupported serialized request body')
    json = JSON.parse(typeof serialized === 'string' ? serialized : serialized.toString('utf8'))
  } catch (error: unknown) {
    if (error instanceof LlmError) throw error
    return fail('request body is not JSON')
  }
  const body = record(json)
  if (body === undefined || body.model !== model) return fail('unexpected model or request body')
  if (['system', 'instructions', 'systemInstruction', 'system_instruction', 'prompt', 'previous_response_id', 'conversation', 'fallbacks', 'prompt_cache_key']
    .some(key => Object.hasOwn(body, key))) return fail('the provider serializer added instructions or external history')
  const history = body[field]
  if (!Array.isArray(history) || history.some((item) => {
    const row = record(item)
    return row === undefined || row.role === 'system' || row.role === 'developer'
  })) return fail('unexpected protocol conversation')
  const expectedUsers = messages.filter(message => message.role === 'user').flatMap(message => message.content.map((block) => {
    if (block.type !== 'text') return fail('non-text evaluation input')
    return block.text
  }))
  const actualUsers = history.flatMap((item: unknown) => {
    const row = record(item)
    if (row?.role !== 'user') return []
    if (typeof row.content === 'string') return [row.content]
    if (!Array.isArray(row.content)) return fail('unexpected serialized user content')
    return row.content.flatMap((entry: unknown) => {
      const block = record(entry)
      if (block?.type === 'tool_result') return []
      if ((block?.type === 'text' || block?.type === 'input_text') && typeof block.text === 'string') return [block.text]
      return fail('unexpected serialized user block')
    })
  })
  if (actualUsers.length !== expectedUsers.length || actualUsers.some((text, index) => text !== expectedUsers[index])) {
    return fail('the provider serializer changed literal user input')
  }
  const expected = tools?.map(tool => tool.name).sort() ?? []
  if (expected.length === 0) {
    if (Object.hasOwn(body, 'tools')) return fail('the provider serializer added a tool list')
  } else {
    const actual = Array.isArray(body.tools) ? body.tools.map((entry: unknown) => {
      const tool = record(entry)
      return tool?.name ?? record(tool?.function)?.name
    }) : []
    if (actual.some(name => typeof name !== 'string') || actual.length !== expected.length || actual.sort().some((name, index) => name !== expected[index])) {
      return fail('the provider serializer changed the selected tool set')
    }
  }
}
