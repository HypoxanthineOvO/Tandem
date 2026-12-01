/** Response encoders for the native Anthropic, OpenAI Chat, and OpenAI Responses clients. */

import type { MockLlmProtocol, MockLlmUsage } from './types.ts'

type Fields = Record<string, unknown>
type Finish = 'stop' | 'tool' | 'length'

/** Tokens and fully assembled output of a completed synthetic response. */
export interface MockWireOutput {
  readonly text: string
  readonly reasoning: string
  readonly tool?: { readonly id: string; readonly name: string; readonly arguments: string }
  readonly finish: Finish
  readonly usage: MockLlmUsage
}

/** Write a raw SSE data field or a JSON field with an optional protocol event name. */
export type WriteFrame = (value: string | Fields, event?: string) => void

interface EncoderOptions {
  protocol: MockLlmProtocol
  attempt: number
  model: string | null
  createdAt: number
  initialInputTokens: number
}

interface Encoder {
  open(): void
  textStart(index: number): void
  textDelta(index: number, text: string): void
  textEnd(index: number, text: string): void
  reasoning(deltas: readonly string[], text: string): void
  toolStart(tool: NonNullable<MockWireOutput['tool']>): void
  toolDelta(tool: NonNullable<MockWireOutput['tool']>, delta: string): void
  toolEnd(tool: NonNullable<MockWireOutput['tool']>): void
  malformed(): void
  doneOnly(): void
  finish(output: MockWireOutput): void
  json(output: MockWireOutput): { body: Fields; usage: Fields }
}

const CHAT_FINISH: Record<Finish, string> = { stop: 'stop', tool: 'tool_calls', length: 'length' }
const MESSAGES_FINISH: Record<Finish, string> = { stop: 'end_turn', tool: 'tool_use', length: 'max_tokens' }

function anthropic(options: EncoderOptions, write: WriteFrame): Encoder {
  const send = (type: string, fields: Fields = {}): void => write({ type, ...fields }, type)
  const blockStart = (index: number, content_block: Fields | null): void => send('content_block_start', { index, content_block })
  const blockDelta = (index: number, delta: Fields): void => send('content_block_delta', { index, delta })
  const blockStop = (index: number): void => send('content_block_stop', { index })
  const message = { id: 'mock-message', type: 'message', role: 'assistant', model: 'mock-model' }
  const toolBlock = (tool: NonNullable<MockWireOutput['tool']>, input: unknown): Fields => ({
    type: 'tool_use', id: tool.id, name: tool.name, input,
  })
  return {
    open: () => send('message_start', {
      message: { ...message, content: [], usage: { input_tokens: options.initialInputTokens, output_tokens: 0 } },
    }),
    textStart: index => blockStart(index, { type: 'text', text: '' }),
    textDelta: (index, text) => blockDelta(index, { type: 'text_delta', text }),
    textEnd: blockStop,
    reasoning(deltas) {
      blockStart(0, { type: 'thinking', thinking: '' })
      for (const thinking of deltas) blockDelta(0, { type: 'thinking_delta', thinking })
      blockStop(0)
    },
    toolStart: tool => blockStart(0, toolBlock(tool, {})),
    toolDelta: (_tool, partial_json) => blockDelta(0, { type: 'input_json_delta', partial_json }),
    toolEnd: () => blockStop(0),
    malformed: () => blockStart(0, null),
    doneOnly: () => send('message_stop'),
    finish(output) {
      send('message_delta', {
        delta: { stop_reason: MESSAGES_FINISH[output.finish], stop_sequence: null },
        usage: { output_tokens: output.usage.outputTokens },
      })
      send('message_stop')
    },
    json(output) {
      const content = [
        ...output.reasoning === '' ? [] : [{ type: 'thinking', thinking: output.reasoning }],
        ...output.text === '' ? [] : [{ type: 'text', text: output.text }],
        ...output.tool === undefined ? [] : [toolBlock(output.tool, JSON.parse(output.tool.arguments))],
      ]
      return {
        body: { ...message, content, stop_reason: MESSAGES_FINISH[output.finish], stop_sequence: null },
        usage: { input_tokens: output.usage.inputTokens, output_tokens: output.usage.outputTokens },
      }
    },
  }
}

function chat(options: EncoderOptions, write: WriteFrame): Encoder {
  const completion = {
    id: `chatcmpl_mock_${options.attempt}`, created: Math.floor(options.createdAt / 1_000),
    model: options.model ?? 'mock-model',
  }
  const envelope = { ...completion, object: 'chat.completion.chunk' }
  const send = (delta: Fields, finish_reason: string | null = null): void => {
    write({ ...envelope, choices: [{ index: 0, delta, finish_reason }] })
  }
  const usage = (value: MockLlmUsage): Fields => ({
    prompt_tokens: value.inputTokens, completion_tokens: value.outputTokens,
    total_tokens: value.inputTokens + value.outputTokens,
  })
  const call = (tool: NonNullable<MockWireOutput['tool']>, args: string): Fields => ({
    id: tool.id, type: 'function', function: { name: tool.name, arguments: args },
  })
  return {
    open: () => send({ role: 'assistant', content: '' }),
    textStart() {},
    textDelta: (_index, content) => send({ content }),
    textEnd() {},
    reasoning: (deltas) => { for (const reasoning_content of deltas) send({ reasoning_content }) },
    toolStart: tool => send({ tool_calls: [{ index: 0, ...call(tool, '') }] }),
    toolDelta: (_tool, args) => send({ tool_calls: [{ index: 0, function: { arguments: args } }] }),
    toolEnd() {},
    malformed: () => write({ ...envelope, choices: [null] }),
    doneOnly: () => write('[DONE]'),
    finish(output) {
      send({}, CHAT_FINISH[output.finish])
      write({ ...envelope, choices: [], usage: usage(output.usage) })
      write('[DONE]')
    },
    json(output) {
      const message = {
        role: 'assistant', content: output.tool === undefined ? output.text : null,
        ...output.reasoning === '' ? {} : { reasoning_content: output.reasoning },
        ...output.tool === undefined ? {} : { tool_calls: [call(output.tool, output.tool.arguments)] },
      }
      return {
        body: { ...completion, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: CHAT_FINISH[output.finish] }] },
        usage: usage(output.usage),
      }
    },
  }
}

function responses(options: EncoderOptions, write: WriteFrame): Encoder {
  const root = {
    id: `resp_mock_${options.attempt}`, object: 'response', created_at: Math.floor(options.createdAt / 1_000),
    model: options.model ?? 'mock-model',
  }
  let sequence_number = 0
  const send = (type: string, fields: Fields): void => write({ type, sequence_number: sequence_number++, ...fields }, type)
  const textId = `msg_mock_${options.attempt}`
  const reasonId = `rs_mock_${options.attempt}`
  const toolId = `fc_mock_${options.attempt}`
  const textPart = (text: string): Fields => ({ type: 'output_text', text, annotations: [], logprobs: [] })
  const message = (status: string, content: readonly Fields[]): Fields => ({ type: 'message', id: textId, role: 'assistant', status, content })
  const reasoningItem = (summary: readonly Fields[]): Fields => ({ type: 'reasoning', id: reasonId, summary })
  const summaryPart = (text: string): Fields => ({ type: 'summary_text', text })
  const toolItem = (tool: NonNullable<MockWireOutput['tool']>, status: string, args: string): Fields => ({
    type: 'function_call', id: toolId, call_id: tool.id, name: tool.name, arguments: args, status,
  })
  const itemAdded = (output_index: number, item: Fields | null): void => send('response.output_item.added', { output_index, item })
  const itemDone = (output_index: number, item: Fields): void => send('response.output_item.done', { output_index, item })
  const textFields = (output_index: number): Fields => ({ output_index, item_id: textId, content_index: 0 })
  const toolFields = { output_index: 0, item_id: toolId }
  const json = (output: MockWireOutput): { body: Fields; usage: Fields } => {
    const status = output.finish === 'length' ? 'incomplete' : 'completed'
    return {
      body: {
        ...root, status, error: null,
        incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
        output: [
          ...output.reasoning === '' ? [] : [reasoningItem([summaryPart(output.reasoning)])],
          ...output.text === '' ? [] : [message(status, [textPart(output.text)])],
          ...output.tool === undefined ? [] : [toolItem(output.tool, status, output.tool.arguments)],
        ],
      },
      usage: {
        input_tokens: output.usage.inputTokens, input_tokens_details: { cached_tokens: 0 },
        output_tokens: output.usage.outputTokens, output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: output.usage.inputTokens + output.usage.outputTokens,
      },
    }
  }
  return {
    open: () => send('response.created', { response: { ...root, status: 'in_progress', output: [], usage: null } }),
    textStart(index) {
      itemAdded(index, message('in_progress', []))
      send('response.content_part.added', { ...textFields(index), part: textPart('') })
    },
    textDelta: (index, delta) => send('response.output_text.delta', { ...textFields(index), delta, logprobs: [] }),
    textEnd(index, text) {
      send('response.output_text.done', { ...textFields(index), text, logprobs: [] })
      send('response.content_part.done', { ...textFields(index), part: textPart(text) })
      itemDone(index, message('completed', [textPart(text)]))
    },
    reasoning(deltas, text) {
      itemAdded(0, reasoningItem([]))
      const fields = { output_index: 0, item_id: reasonId, summary_index: 0 }
      send('response.reasoning_summary_part.added', { ...fields, part: summaryPart('') })
      for (const delta of deltas) send('response.reasoning_summary_text.delta', { ...fields, delta })
      send('response.reasoning_summary_text.done', { ...fields, text })
      send('response.reasoning_summary_part.done', { ...fields, part: summaryPart(text) })
      itemDone(0, reasoningItem([summaryPart(text)]))
    },
    toolStart: tool => itemAdded(0, toolItem(tool, 'in_progress', '')),
    toolDelta: (_tool, delta) => send('response.function_call_arguments.delta', { ...toolFields, delta }),
    toolEnd(tool) {
      send('response.function_call_arguments.done', { ...toolFields, arguments: tool.arguments })
      itemDone(0, toolItem(tool, 'completed', tool.arguments))
    },
    malformed: () => itemAdded(0, null),
    doneOnly: () => write('[DONE]'),
    finish(output) {
      const { body, usage } = json(output)
      send(output.finish === 'length' ? 'response.incomplete' : 'response.completed', { response: { ...body, usage } })
    },
    json,
  }
}

/**
 * Bind protocol-specific framing to one response.
 * @param options - Request identity and protocol, used in response envelopes.
 * @param write - The response's SSE writer; not called for JSON responses.
 * @returns Encoders for either the streaming or non-streaming response.
 */
export function createMockEncoder(options: EncoderOptions, write: WriteFrame): Encoder {
  switch (options.protocol) {
    case 'anthropic-messages': return anthropic(options, write)
    case 'openai-chat-completions': return chat(options, write)
    case 'openai-responses': return responses(options, write)
  }
}
