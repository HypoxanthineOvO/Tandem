/** Execute one scripted response without retrying or interpreting client policy. */

import type { ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { MockLlmRequestOutcome, MockLlmRequestRecord } from './index.ts'
import type { MockLlmBarrierPhase } from './types.ts'
import { createMockEncoder } from './wire.ts'
import type { MockWireOutput, WriteFrame } from './wire.ts'

/** Text, timing, and HTTP fields after resolving a step's overrides. */
export interface MockReplyOptions {
  successText: string
  partialText: string
  reasoningText: string
  chunkSize: number
  chunkDelayMs: number
  disconnectDelayMs: number
  retryAfterMs: number
  requestId?: string
  toolName: string
  toolArguments: string
  toolCallId: string
  status: number
}

type Stop = 'reset' | 'client_closed'

interface Reply {
  record: MockLlmRequestRecord
  response: ServerResponse
  signal: AbortSignal
  checkpoint: (phase: MockLlmBarrierPhase) => Promise<Stop | undefined> | undefined
}

const HTTP_ERRORS = {
  script_exhausted: [500, 'mock script exhausted', 'MOCK_SCRIPT_EXHAUSTED'],
  no_matching_queue: [500, 'no mock script queue matched', 'MOCK_NO_MATCHING_QUEUE'],
  rate_limit: [429, 'mock rate limit', 'rate_limit'],
  server_error: [500, 'mock server error', 'server_error'],
  service_unavailable: [503, 'mock service unavailable', 'service_unavailable'],
  auth_error: [401, 'mock authentication failed', 'invalid_api_key'],
  invalid_request: [400, 'mock invalid request', 'invalid_request'],
  context_overflow: [400, 'mock input exceeds the model context window', 'context_length_exceeded', 'invalid_request_error'],
  quota_exceeded: [429, 'mock insufficient quota', 'insufficient_quota'],
} as const

function sendHttpError(options: MockReplyOptions, reply: Reply, status: number, body: object): 'completed' {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (reply.record.behavior === 'rate_limit' || (reply.record.behavior === 'http_error' && status === 429)) {
    const retryAfter = String(Math.ceil(options.retryAfterMs / 1_000))
    headers['retry-after'] = retryAfter
    reply.record.responseRetryAfter = retryAfter
  }
  if (options.requestId !== undefined) headers['x-request-id'] = options.requestId
  reply.record.httpStatus = status
  reply.response.writeHead(status, headers).end(JSON.stringify(body))
  return 'completed'
}

function credentialPoolCooldown(options: MockReplyOptions, reply: Reply): 'completed' {
  const { model, protocol } = reply.record
  if (protocol !== 'anthropic-messages' || model === null || !/^provider-[a-z]+\/[^\s]+$/.test(model)) {
    return sendHttpError(options, reply, 500, {
      error: { code: 'MOCK_POOL_MODEL_REQUIRED', message: 'credential_pool_cooldown requires Anthropic Messages with a provider-qualified model' },
    })
  }
  return sendHttpError(options, reply, 429, {
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message: `All credentials for model ${model} are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.)`,
    },
  })
}

function splitText(text: string, size: number): string[] {
  const points = Array.from(text)
  const chunks: string[] = []
  for (let index = 0; index < points.length; index += size) chunks.push(points.slice(index, index + size).join(''))
  return chunks
}

async function wait(milliseconds: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  if (milliseconds === 0) return true
  try {
    await delay(milliseconds, undefined, { signal })
    return true
  } catch (error) {
    if (!signal.aborted) throw error
    return false
  }
}

function open(reply: Reply, contentType: string): void {
  reply.record.httpStatus = 200
  reply.response.writeHead(200, {
    'content-type': contentType, 'cache-control': 'no-cache', connection: 'keep-alive',
  }).flushHeaders()
}

function complete(reply: Reply, usage?: MockWireOutput['usage']): 'completed' {
  reply.response.end()
  if (usage !== undefined) {
    reply.record.usage = usage
    reply.record.usageEntries += 1
  }
  return 'completed'
}

function outputOf(reply: Reply, options: MockReplyOptions): MockWireOutput {
  const { behavior } = reply.record
  const finish = behavior === 'max_tokens' ? 'length' : behavior === 'tool_call_success' ? 'tool' : 'stop'
  const text = behavior === 'empty' || finish === 'tool' ? ''
    : behavior === 'partial_disconnect' || behavior === 'partial_eof' ? options.partialText : options.successText
  return {
    text, reasoning: behavior === 'reasoning_success' ? options.reasoningText : '', finish,
    ...finish === 'tool' ? { tool: { id: options.toolCallId, name: options.toolName, arguments: options.toolArguments } } : {},
    usage: { inputTokens: 3, outputTokens: finish === 'tool' ? 2 : Array.from(text).length },
  }
}

async function sendDeltas<T>(
  chunks: readonly T[], send: (chunk: T) => void, reply: Reply, delayMs: number,
  phase?: MockLlmBarrierPhase,
): Promise<Stop | undefined> {
  for (const [index, chunk] of chunks.entries()) {
    if (reply.signal.aborted) return 'client_closed'
    send(chunk)
    if (index === 0 && phase !== undefined) {
      const checkpoint = reply.checkpoint(phase)
      const stop = checkpoint === undefined ? undefined : await checkpoint
      if (stop !== undefined) return stop
    }
    if (!await wait(delayMs, reply.signal)) return 'client_closed'
  }
  return undefined
}

function encoderOf(reply: Reply, write: WriteFrame) {
  return createMockEncoder({
    protocol: reply.record.protocol, attempt: reply.record.attempt,
    model: reply.record.model, createdAt: reply.record.receivedAt, initialInputTokens: 3,
  }, write)
}

async function sendStream(options: MockReplyOptions, reply: Reply): Promise<MockLlmRequestOutcome> {
  const { behavior } = reply.record
  open(reply, behavior === 'wrong_content_type' ? 'application/json' : 'text/event-stream; charset=utf-8')
  const encode = encoderOf(reply, (payload, event) => {
    reply.response.write(`${event === undefined ? '' : `event: ${event}\n`}data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
    reply.record.chunksSent += 1
  })
  if (behavior === 'stall') return 'stalled'
  if (behavior === 'stream_disconnect') return await wait(options.disconnectDelayMs, reply.signal) ? 'reset' : 'client_closed'
  if (behavior === 'empty_body') return complete(reply)
  if (behavior === 'malformed_json' || behavior === 'malformed_event') {
    if (behavior === 'malformed_event') encode.malformed()
    else {
      reply.response.write('data: {not-json\n\n')
      reply.record.chunksSent += 1
    }
    encode.doneOnly()
    return complete(reply)
  }
  encode.open()
  if (behavior === 'stream_eof') return complete(reply)

  const output = outputOf(reply, options)
  if (output.reasoning !== '') {
    encode.reasoning(splitText(output.reasoning, options.chunkSize), output.reasoning)
    reply.record.outputReasoning = output.reasoning
  }
  const tool = output.tool
  if (tool !== undefined) {
    encode.toolStart(tool)
    const recorded = { id: tool.id, name: tool.name, arguments: '' }
    reply.record.outputToolCall = recorded
    const checkpoint = reply.checkpoint('tool-start')
    const stop = checkpoint === undefined ? undefined : await checkpoint
    if (stop !== undefined) return stop
    const points = Array.from(tool.arguments)
    const midpoint = Math.max(1, Math.floor(points.length / 2))
    for (const chunk of [points.slice(0, midpoint).join(''), points.slice(midpoint).join('')]) {
      encode.toolDelta(tool, chunk)
      recorded.arguments += chunk
    }
    encode.toolEnd(tool)
  }
  if (output.text !== '') {
    const index = output.reasoning === '' ? 0 : 1
    encode.textStart(index)
    const stop = await sendDeltas(splitText(output.text, options.chunkSize), (chunk) => {
      encode.textDelta(index, chunk)
      reply.record.outputText += chunk
    }, reply, behavior === 'slow_success' || behavior === 'partial_disconnect' ? options.chunkDelayMs : 0, 'partial')
    if (stop !== undefined) return stop
    if (behavior === 'partial_eof') return complete(reply)
    if (behavior === 'partial_disconnect') return await wait(options.disconnectDelayMs, reply.signal) ? 'reset' : 'client_closed'
    encode.textEnd(index, output.text)
  }
  encode.finish(output)
  return complete(reply, output.usage)
}

async function sendJson(options: MockReplyOptions, reply: Reply): Promise<MockLlmRequestOutcome> {
  const { behavior } = reply.record
  open(reply, 'application/json')
  if (behavior === 'stall') return 'stalled'
  if (behavior === 'stream_disconnect') return await wait(options.disconnectDelayMs, reply.signal) ? 'reset' : 'client_closed'
  if (behavior === 'empty_body') return complete(reply)
  if (behavior === 'stream_eof' || behavior === 'malformed_json' || behavior === 'malformed_event') {
    reply.response.write(behavior === 'stream_eof' ? '{' : behavior === 'malformed_json' ? '{not-json' : 'null')
    return complete(reply)
  }
  const output = outputOf(reply, options)
  const encode = encoderOf(reply, () => { throw new Error('JSON response cannot emit an SSE frame') })
  const { body, usage } = encode.json(output)
  if (output.tool !== undefined) {
    const checkpoint = reply.checkpoint('tool-start')
    const stop = checkpoint === undefined ? undefined : await checkpoint
    if (stop !== undefined) return stop
    reply.record.outputToolCall = { ...output.tool }
  }
  // Keep the JSON object unfinished until the terminal usage field is sent.
  reply.response.write(JSON.stringify(body).slice(0, -1))
  reply.record.outputText = output.text
  if (output.reasoning !== '') reply.record.outputReasoning = output.reasoning
  if (output.text !== '') {
    const checkpoint = reply.checkpoint('partial')
    const stop = checkpoint === undefined ? undefined : await checkpoint
    if (stop !== undefined) return stop
  }
  if (behavior === 'partial_eof') return complete(reply)
  if (behavior === 'partial_disconnect') return await wait(options.disconnectDelayMs, reply.signal) ? 'reset' : 'client_closed'
  if (behavior === 'slow_success' && !await wait(options.chunkDelayMs, reply.signal)) return 'client_closed'
  reply.response.write(`,"usage":${JSON.stringify(usage)}}`)
  return complete(reply, output.usage)
}

/**
 * Emit the selected HTTP or stream behavior at one accepted request.
 * @param options - Resolved timing and response fields for this step.
 * @param reply - Response, record, cancellation, and barrier registration for this request only.
 * @returns The mock-side result. The caller closes the transport on a reset, or keeps a stall open.
 */
export async function sendMockReply(options: MockReplyOptions, reply: Reply): Promise<MockLlmRequestOutcome> {
  const { behavior } = reply.record
  const checkpoint = reply.checkpoint('request-start')
  const stop = checkpoint === undefined ? undefined : await checkpoint
  if (stop !== undefined) return stop
  switch (behavior) {
    case 'connection_reset': return 'reset'
    case 'credential_pool_cooldown': return credentialPoolCooldown(options, reply)
    case 'http_error': return sendHttpError(options, reply, options.status, {
      error: { message: `mock HTTP ${options.status}`, type: 'mock_error', code: 'MOCK_HTTP_ERROR' },
    })
    case 'script_exhausted':
    case 'no_matching_queue':
    case 'rate_limit':
    case 'server_error':
    case 'service_unavailable':
    case 'auth_error':
    case 'invalid_request':
    case 'context_overflow':
    case 'quota_exceeded': {
      const [status, message, code, type = 'mock_error'] = HTTP_ERRORS[behavior]
      return sendHttpError(options, reply, status, { error: { message, type, code } })
    }
    case 'stream_disconnect':
    case 'empty':
    case 'empty_body':
    case 'stream_eof':
    case 'partial_eof':
    case 'partial_disconnect':
    case 'stall':
    case 'malformed_json':
    case 'malformed_event':
    case 'wrong_content_type':
    case 'success':
    case 'reasoning_success':
    case 'tool_call_success':
    case 'max_tokens':
    case 'slow_success':
      return reply.record.streaming || behavior === 'wrong_content_type' ? sendStream(options, reply) : sendJson(options, reply)
  }
}
