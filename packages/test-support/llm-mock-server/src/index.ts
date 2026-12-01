/**
 * Scripted HTTP/SSE provider for keyless model transport and scenario tests.
 * @module @deepseek-ai/dsh-llm-mock-server
 */

import { createServer } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { isMockLlmBehavior, MAX_MOCK_LLM_TIMER_DELAY_MS } from './behaviors.ts'
import type { ConcreteMockLlmBehavior, MockLlmBehavior } from './behaviors.ts'
import { handleMockControl } from './control.ts'
import { endpointOf, matchesRequest, messagesOf } from './ledger.ts'
import { sendMockReply } from './render.ts'
import type { MockReplyOptions } from './render.ts'
import { fieldsOf, validateScript } from './script.ts'
import type { MockLlmBarrier, MockLlmBarrierPhase, MockLlmBarrierRecord, MockLlmProtocol, MockLlmQueue, MockLlmScript, MockLlmStep, MockLlmUsage } from './types.ts'

export { MAX_MOCK_LLM_TIMER_DELAY_MS, MOCK_LLM_BEHAVIORS } from './behaviors.ts'
export type { ConcreteMockLlmBehavior, MockLlmBehavior } from './behaviors.ts'
export { findDuplicateMockMessages, parseMockSenderHeader } from './ledger.ts'
export type { MockLlmBarrier, MockLlmBarrierPhase, MockLlmBarrierRecord, MockLlmDuplicate, MockLlmProtocol, MockLlmQueue, MockLlmRequestMatch, MockLlmScript, MockLlmStep, MockLlmUsage } from './types.ts'

/** Relative non-negative weights for random request behavior selection. */
export type MockLlmRandomWeights = Partial<Record<ConcreteMockLlmBehavior, number>>

/** Default stress weights, not a production incident distribution. */
export const DEFAULT_MOCK_LLM_RANDOM_WEIGHTS: Readonly<MockLlmRandomWeights> = Object.freeze({
  success: 48,
  slow_success: 10,
  max_tokens: 2,
  connection_reset: 5,
  stream_disconnect: 5,
  partial_disconnect: 10,
  empty: 5,
  stall: 2,
  rate_limit: 5,
  server_error: 4,
  service_unavailable: 2,
  partial_eof: 1,
  malformed_json: 1,
})

type ScriptedBehavior = MockLlmBehavior | 'http_error' | 'script_exhausted' | 'no_matching_queue'
type SelectedBehavior = Exclude<ScriptedBehavior, 'random'>

/** How one accepted request ended, or whether it is deliberately stalled. */
export type MockLlmRequestOutcome = 'completed' | 'reset' | 'stalled' | 'client_closed' | 'server_error'

/** Immutable telemetry emitted when the server accepts a request or records its outcome. */
export type MockLlmServerEvent =
  | {
    readonly type: 'request'
    readonly attempt: number
    readonly scriptBehavior: ScriptedBehavior
    readonly behavior: SelectedBehavior
    readonly path: string
  }
  | {
    readonly type: 'result'
    readonly attempt: number
    readonly scriptBehavior: ScriptedBehavior
    readonly behavior: SelectedBehavior
    readonly outcome: MockLlmRequestOutcome
    readonly chunksSent: number
  }

/** Captured request and mock-side result; no fields are inferred for the model's messages. */
export interface MockLlmRequestRecord {
  /** One-based request number in admission order, reset by the control API. */
  readonly attempt: number
  /** Script entry selected before random resolution, or the selection failure. */
  readonly scriptBehavior: ScriptedBehavior
  /** Concrete result of selection. */
  readonly behavior: SelectedBehavior
  /** Request pathname, including any gateway prefix. */
  readonly path: string
  /** Detached request headers, available only in-process. */
  readonly headers: Readonly<IncomingHttpHeaders>
  /** Complete parsed JSON request body, undefined for an empty body. */
  readonly body: unknown
  readonly protocol: MockLlmProtocol
  /** Exact wire `model`, or null if absent or not a string. */
  readonly model: string | null
  /** Path before `/v1/...`; empty on the root route. */
  readonly source: string
  /** Selected FIFO ID, or null when no queue matched. */
  readonly queue: string | null
  /** Exact wire `messages` or Responses `input` array. Non-array values remain in `body`. */
  readonly messages: readonly unknown[]
  /** Unix milliseconds when the listener received the HTTP request. */
  readonly receivedAt: number
  readonly streaming: boolean
  /** Number of SSE `data:` events passed to the HTTP writer. */
  chunksSent: number
  /** Text handed to the HTTP writer, including any partial output. */
  outputText: string
  outputReasoning?: string
  outputToolCall?: { id: string; name: string; arguments: string }
  /** Status sent to the client; null when headers have not been sent. */
  httpStatus: number | null
  /** Exact Retry-After response header, when emitted. */
  responseRetryAfter?: string
  /** Whether a response has emitted one terminal usage settlement (0 or 1). */
  usageEntries: number
  usage?: MockLlmUsage
  barrier?: MockLlmBarrierRecord
  /** Absent until the mock has an outcome. `stalled` retains its outcome after the client disconnects. */
  outcome?: MockLlmRequestOutcome
  /** Unix milliseconds when the response settled; absent while a stall remains open. */
  finishedAt?: number
}

/** Snapshot returned by `GET /ledger`. Request headers are not included. */
export interface MockLlmLedger {
  readonly requests: readonly Omit<MockLlmRequestRecord, 'headers'>[]
  /** Number of model requests that the server is still handling, including stalls. */
  readonly activeRequests: number
  /** Sum of per-request terminal usage settlements. */
  readonly usageEntries: number
  readonly queues: readonly { readonly id: string; readonly pending: number; readonly repeatLast: boolean }[]
}

interface ListenerAndDefaults {
  /** Model listener host; defaults to IPv4 loopback. */
  readonly host?: string
  /** Model listener port; zero requests an OS-assigned port (default). */
  readonly port?: number
  /** Exact x-api-key (Messages) or bearer token (OpenAI); omission skips auth. */
  readonly apiKey?: string
  /** Opt in to a separate IPv4 loopback control listener; zero selects an OS-assigned port. */
  readonly controlPort?: number
  /** Unsigned 32-bit seed, or a generated one when omitted. */
  readonly randomSeed?: number
  /** Relative weights used for `random`; omission uses the default stress weights. */
  readonly randomWeights?: Readonly<MockLlmRandomWeights>
  /** Complete text returned by success behaviors. */
  readonly successText?: string
  /** Text emitted before partial EOF/reset behaviors terminate. */
  readonly partialText?: string
  /** Reasoning text emitted by `reasoning_success`. */
  readonly reasoningText?: string
  /** Unicode code-point count per text or reasoning SSE delta; defaults to eight. */
  readonly chunkSize?: number
  /** Inter-chunk delay in milliseconds; defaults to 25. */
  readonly chunkDelayMs?: number
  /** Delay after headers/deltas before a forced disconnect; defaults to 10 ms. */
  readonly disconnectDelayMs?: number
  /** Retry delay for ordinary 429s; defaults to 1,000 ms and rounds up on the wire. */
  readonly retryAfterMs?: number
  /** Optional provider request ID returned on HTTP failures. */
  readonly requestId?: string
  /** Tool name emitted by `tool_call_success`; defaults to `mock_tool`. */
  readonly toolName?: string
  /** JSON argument text emitted by `tool_call_success`. */
  readonly toolArguments?: string
  /** Optional CLI observer. Observer errors do not change wire behavior. */
  readonly onEvent?: (event: MockLlmServerEvent) => void
}

/** Configure the existing single FIFO; optionally enable the control listener. */
export interface MockLlmServerOptions extends ListenerAndDefaults {
  /** Ordered request behaviors; empty sequences are rejected. */
  readonly sequence: readonly MockLlmBehavior[]
  /** Reuse the final behavior after the sequence is consumed; defaults to false. */
  readonly repeatLast?: boolean
}

/** Configure named queues directly or start empty pending a control API script load. */
export type MockLlmScenarioOptions = ListenerAndDefaults & (
  { readonly script: MockLlmScript } | { readonly script?: never; readonly controlPort: number }
) & { readonly sequence?: never; readonly repeatLast?: never }

/** Running listeners and live, in-process request records. */
export interface MockLlmServer {
  /** Base model URL without `/v1`. */
  readonly baseURL: string
  /** Actual bound model port. */
  readonly port: number
  /** Control base URL, only when `controlPort` was provided. */
  readonly controlURL?: string
  /** Seed used for random behavior selection, including the generated default. */
  readonly randomSeed: number
  /** Live request records in admission order; reset empties the same array. */
  readonly requests: readonly MockLlmRequestRecord[]
  /** Stop both listeners and force-close stalled/streaming connections; idempotent. */
  close(): Promise<void>
}

interface ResolvedOptions {
  host: string
  port: number
  apiKey?: string
  controlPort?: number
  queues: readonly MockLlmQueue[]
  randomSeed: number
  randomWeights: readonly (readonly [ConcreteMockLlmBehavior, number])[]
  reply: Omit<MockReplyOptions, 'toolCallId' | 'status'>
  onEvent?: (event: MockLlmServerEvent) => void
}

function boundedInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`llm-mock-server: ${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

function resolveOptions(options: MockLlmServerOptions | MockLlmScenarioOptions): ResolvedOptions {
  const host = options.host ?? '127.0.0.1'
  const port = boundedInteger('port', options.port ?? 0, 0, 65_535)
  const controlPort = options.controlPort === undefined ? undefined : boundedInteger('controlPort', options.controlPort, 0, 65_535)
  if (host === '') throw new Error('llm-mock-server: host must not be empty')
  if (options.apiKey === '') throw new Error('llm-mock-server: apiKey must not be empty')
  if (options.requestId === '') throw new Error('llm-mock-server: requestId must not be empty')

  const script = 'script' in options ? options.script : undefined
  const sequence = options.sequence
  if (sequence !== undefined && script !== undefined) throw new Error('llm-mock-server: choose sequence or script, not both')
  if (sequence !== undefined && sequence.length === 0) throw new Error('llm-mock-server: sequence must not be empty')
  const queues = script !== undefined ? validateScript(script).queues
    : sequence === undefined ? [] : [{ id: 'default', sequence: [...sequence], repeatLast: options.repeatLast ?? false }]
  if (controlPort === undefined && (queues.length === 0 || queues.some(queue => queue.sequence.some(step =>
    typeof step !== 'string' && step.barrier !== undefined && step.barrier.disconnectAfterMs === undefined)))) {
    throw new Error('llm-mock-server: provide controlPort for an empty script or a manually released barrier')
  }

  const successText = options.successText ?? 'mock response recovered'
  const partialText = options.partialText ?? 'discarded partial response'
  const reasoningText = options.reasoningText ?? 'mock reasoning'
  const toolName = options.toolName ?? 'mock_tool'
  const toolArguments = options.toolArguments ?? '{"value":"mock"}'
  if (successText === '') throw new Error('llm-mock-server: successText must not be empty')
  if (partialText === '') throw new Error('llm-mock-server: partialText must not be empty')
  if (reasoningText === '') throw new Error('llm-mock-server: reasoningText must not be empty')
  if (toolName === '') throw new Error('llm-mock-server: toolName must not be empty')
  try {
    JSON.parse(toolArguments)
  } catch (error) {
    throw new Error('llm-mock-server: toolArguments must be valid JSON', { cause: error })
  }

  const randomWeights: Array<readonly [ConcreteMockLlmBehavior, number]> = []
  for (const [behavior, weight] of Object.entries(options.randomWeights ?? DEFAULT_MOCK_LLM_RANDOM_WEIGHTS)) {
    if (!isMockLlmBehavior(behavior) || behavior === 'random') {
      throw new Error(`llm-mock-server: randomWeights contains unknown concrete behavior ${JSON.stringify(behavior)}`)
    }
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error(`llm-mock-server: random weight for ${behavior} must be a non-negative finite number`)
    }
    if (weight > 0) randomWeights.push([behavior, weight])
  }
  if (randomWeights.length === 0) throw new Error('llm-mock-server: randomWeights must contain at least one positive weight')

  return {
    host, port, queues, randomWeights,
    randomSeed: boundedInteger('randomSeed', options.randomSeed ?? randomBytes(4).readUInt32LE(0), 0, 0xffff_ffff),
    ...controlPort === undefined ? {} : { controlPort },
    ...options.apiKey === undefined ? {} : { apiKey: options.apiKey },
    ...options.onEvent === undefined ? {} : { onEvent: options.onEvent },
    reply: {
      successText, partialText, reasoningText, toolName, toolArguments,
      chunkSize: boundedInteger('chunkSize', options.chunkSize ?? 8, 1, Number.MAX_SAFE_INTEGER),
      chunkDelayMs: boundedInteger('chunkDelayMs', options.chunkDelayMs ?? 25, 0, MAX_MOCK_LLM_TIMER_DELAY_MS),
      disconnectDelayMs: boundedInteger('disconnectDelayMs', options.disconnectDelayMs ?? 10, 0, MAX_MOCK_LLM_TIMER_DELAY_MS),
      retryAfterMs: boundedInteger('retryAfterMs', options.retryAfterMs ?? 1_000, 1, MAX_MOCK_LLM_TIMER_DELAY_MS),
      ...options.requestId === undefined ? {} : { requestId: options.requestId },
    },
  }
}

function emit(options: ResolvedOptions, event: MockLlmServerEvent): void {
  try {
    options.onEvent?.(Object.freeze(event))
  } catch (_telemetryObserverFailure) {
    // A test observer cannot change provider wire behavior.
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
  const body = Buffer.concat(chunks).toString('utf8')
  return body === '' ? undefined : JSON.parse(body)
}

function seededRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ mixed >>> 15, mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ mixed >>> 7, mixed | 61)
    return ((mixed ^ mixed >>> 14) >>> 0) / 0x1_0000_0000
  }
}

function chooseRandomBehavior(
  weights: ResolvedOptions['randomWeights'], random: () => number,
): ConcreteMockLlmBehavior {
  const total = weights.reduce((sum, entry) => sum + entry[1], 0)
  let draw = random() * total
  for (const [behavior, weight] of weights) {
    if (draw < weight) return behavior
    draw -= weight
  }
  // Floating-point rounding can leave a positive residue near the upper limit.
  const last = weights.at(-1)
  if (last === undefined) throw new Error('No positive mock random weights')
  return last[0]
}

function exactToolResultText(record: MockLlmRequestRecord, callId: string): string {
  if (record.protocol !== 'anthropic-messages') throw new Error('Tool-result echo requires Anthropic Messages')
  const matches = record.messages.flatMap((message) => {
    const fields = fieldsOf(message)
    const content = fields?.['content']
    return fields?.['role'] === 'user' && Array.isArray(content) ? content.flatMap((item) => {
      const block = fieldsOf(item)
      return block?.['type'] === 'tool_result' && block['tool_use_id'] === callId ? [block] : []
    }) : []
  })
  const [match] = matches
  if (matches.length !== 1 || match === undefined || match['is_error'] === true) throw new Error('Expected one successful tool result to echo')
  const content = match['content']
  const block = Array.isArray(content) && content.length === 1 ? fieldsOf(content[0]) : undefined
  const text = typeof content === 'string' ? content : block?.['type'] === 'text' ? block['text'] : undefined
  if (typeof text !== 'string') throw new Error('Expected exactly one tool-result text value to echo')
  return text
}

function optionOverrides(defaults: ResolvedOptions['reply'], record: MockLlmRequestRecord, step: MockLlmStep | undefined): MockReplyOptions {
  const override = typeof step === 'string' ? undefined : step
  return {
    ...defaults,
    successText: override?.echoToolResultId === undefined
      ? override?.text ?? defaults.successText : exactToolResultText(record, override.echoToolResultId),
    partialText: override?.partialText ?? defaults.partialText,
    reasoningText: override?.reasoningText ?? defaults.reasoningText,
    toolName: override?.toolName ?? defaults.toolName,
    toolArguments: override?.toolArguments ?? defaults.toolArguments,
    toolCallId: override?.toolCallId ?? (record.protocol === 'anthropic-messages' ? 'mock-call-1' : `call_mock_${record.attempt}`),
    chunkDelayMs: override?.chunkDelayMs ?? defaults.chunkDelayMs,
    disconnectDelayMs: override?.disconnectDelayMs ?? defaults.disconnectDelayMs,
    retryAfterMs: override?.retryAfterMs ?? defaults.retryAfterMs,
    status: override?.behavior === 'http_error' ? override.status : 500,
  }
}

interface QueueState { definition: MockLlmQueue; cursor: number }
type BarrierSettlement = Exclude<MockLlmBarrierRecord['state'], 'waiting'>
type BarrierWaiters = Map<string, Map<number, (settlement: BarrierSettlement) => void>>

function waitAtBarrier(waiting: BarrierWaiters, barrier: MockLlmBarrier, record: MockLlmRequestRecord, signal: AbortSignal) {
  const promise = Promise.withResolvers<'reset' | 'client_closed' | undefined>()
  const status: MockLlmBarrierRecord = { id: barrier.id, phase: barrier.phase, reachedAt: Date.now(), state: 'waiting' }
  const waiters = waiting.get(barrier.id) ?? new Map()
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = (state: BarrierSettlement): void => {
    status.state = state
    status.settledAt = Date.now()
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    waiters.delete(record.attempt)
    if (waiters.size === 0) waiting.delete(barrier.id)
    promise.resolve(state === 'released' ? undefined : state === 'disconnected' ? 'reset' : 'client_closed')
  }
  const abort = (): void => { settle('client_closed') }
  waiters.set(record.attempt, settle)
  waiting.set(barrier.id, waiters)
  record.barrier = status
  if (signal.aborted) abort()
  else {
    signal.addEventListener('abort', abort, { once: true })
    if (barrier.disconnectAfterMs !== undefined) timer = setTimeout(() => { settle('disconnected') }, barrier.disconnectAfterMs)
  }
  return promise.promise
}

async function bind(server: Server, host: string, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Mock listener has no TCP port')
  return address.port
}

function closeListener(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  })
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message, code } }))
}

function failResponse(response: ServerResponse): void {
  if (response.destroyed) return
  if (response.headersSent) response.destroy()
  else sendError(response, 500, 'MOCK_HANDLER_FAILED', 'mock server handler failed')
}

/**
 * Start a scripted model listener on Anthropic Messages, OpenAI Chat, and OpenAI Responses.
 * Wrong methods, paths, keys, or malformed JSON do not consume a queue entry. When configured,
 * a separate IPv4 loopback listener exposes script load, barrier, ledger, and reset operations.
 * Closing the handle stops both listeners and waits for in-flight model handlers to settle.
 * @param options - Listener options and defaults, plus a legacy FIFO, named script, or control port.
 * @returns The listening handle after both requested ports are bound; rejects invalid options or a failed bind.
 */
export async function startMockLlmServer(options: MockLlmServerOptions | MockLlmScenarioOptions): Promise<MockLlmServer> {
  const resolved = resolveOptions(options)
  const requests: MockLlmRequestRecord[] = []
  const active = new Map<ServerResponse, Promise<void>>()
  const waiting: BarrierWaiters = new Map()
  let resetting = false
  let definitions = resolved.queues
  let queues: QueueState[] = definitions.map(definition => ({ definition, cursor: 0 }))
  let random = seededRandom(resolved.randomSeed)
  const rewind = (): void => {
    queues = definitions.map(definition => ({ definition, cursor: 0 }))
    random = seededRandom(resolved.randomSeed)
  }

  const handle = async (request: IncomingMessage, response: ServerResponse, signal: AbortSignal, receivedAt: number): Promise<void> => {
    const path = new URL(request.url ?? '/', 'http://mock.invalid').pathname
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' }).end()
      return
    }
    const endpoint = endpointOf(path)
    if (endpoint === undefined) {
      response.writeHead(404).end()
      return
    }
    const { protocol, source } = endpoint
    if (resolved.apiKey !== undefined) {
      const authorized = protocol === 'anthropic-messages'
        ? request.headers['x-api-key'] === resolved.apiKey : request.headers.authorization === `Bearer ${resolved.apiKey}`
      if (!authorized) {
        sendError(response, 401, 'invalid_api_key', 'invalid mock API key')
        return
      }
    }

    let body: unknown
    try {
      body = await readJsonBody(request)
    } catch (_invalidJson) {
      if (!signal.aborted) sendError(response, 400, 'invalid_json', 'request body must be valid JSON')
      return
    }
    if (signal.aborted) return
    const messages = messagesOf(protocol, body)
    const headers = { ...request.headers }
    const queue = queues.find(({ definition }) => matchesRequest(definition.match, { protocol, source, body, messages, headers }))
    const next = queue?.definition.sequence[queue.cursor]
    if (next !== undefined && queue !== undefined) queue.cursor += 1
    const step = next ?? (queue?.definition.repeatLast === true ? queue.definition.sequence.at(-1) : undefined)
    const scriptBehavior = (typeof step === 'string' ? step : step?.behavior) ?? (queue === undefined ? 'no_matching_queue' : 'script_exhausted')
    const behavior = scriptBehavior === 'random' ? chooseRandomBehavior(resolved.randomWeights, random) : scriptBehavior
    const fields = fieldsOf(body)
    const model = fields?.['model']
    const record: MockLlmRequestRecord = {
      attempt: requests.length + 1, scriptBehavior, behavior, path, headers, body, protocol, source,
      model: typeof model === 'string' ? model : null,
      queue: queue?.definition.id ?? null,
      streaming: protocol === 'anthropic-messages' ? fields?.['stream'] !== false : fields?.['stream'] === true,
      messages, receivedAt, outputText: '', httpStatus: null, chunksSent: 0, usageEntries: 0,
    }
    requests.push(record)
    emit(resolved, { type: 'request', attempt: record.attempt, scriptBehavior, behavior, path })
    const barrier = typeof step === 'string' ? undefined : step?.barrier
    let outcome: MockLlmRequestOutcome
    try {
      outcome = await sendMockReply(optionOverrides(resolved.reply, record, step), {
        record, response, signal,
        checkpoint: (phase: MockLlmBarrierPhase) => barrier?.phase === phase ? waitAtBarrier(waiting, barrier, record, signal) : undefined,
      })
    } catch (_handlerFailure) {
      outcome = 'server_error'
      if (!response.headersSent && !response.destroyed) record.httpStatus = 500
      failResponse(response)
    }
    record.outcome = outcome
    if (outcome === 'stalled' && !signal.aborted) {
      signal.addEventListener('abort', () => { record.finishedAt = Date.now() }, { once: true })
    } else record.finishedAt = Date.now()
    emit(resolved, { type: 'result', attempt: record.attempt, scriptBehavior, behavior, outcome, chunksSent: record.chunksSent })
    if (outcome === 'reset') response.destroy()
  }

  const modelServer = createServer((request, response) => {
    if (resetting) {
      sendError(response, 503, 'MOCK_CONTROL_BUSY', 'mock state is resetting')
      return
    }
    const lifetime = new AbortController()
    const closed = new Promise<void>((resolve) => {
      response.once('close', () => { lifetime.abort(); resolve() })
    })
    const handled = handle(request, response, lifetime.signal, Date.now()).catch((_handlerFailure) => { failResponse(response) })
    const task = Promise.all([handled, closed]).then(() => { active.delete(response) })
    active.set(response, task)
  })
  const ledger = (): MockLlmLedger => ({
    requests: requests.map(({ headers: _headers, ...record }) => record),
    activeRequests: active.size,
    usageEntries: requests.reduce((sum, record) => sum + record.usageEntries, 0),
    queues: queues.map(({ definition, cursor }) => ({
      id: definition.id, pending: definition.sequence.length - cursor, repeatLast: definition.repeatLast ?? false,
    })),
  })
  const control = resolved.controlPort === undefined ? undefined : createServer((request, response) => {
    void handleMockControl(request, response, {
      ledger,
      load(script) {
        if (resetting || active.size > 0) return false
        definitions = script.queues
        rewind()
        return true
      },
      settle(id, action) {
        const waiters = waiting.get(id)
        if (waiters === undefined || resetting) return []
        const attempts = [...waiters.keys()]
        for (const settle of waiters.values()) settle(action === 'release' ? 'released' : 'disconnected')
        return attempts
      },
      async reset() {
        if (resetting) return false
        resetting = true
        try {
          const pending = [...active.values()]
          for (const response of active.keys()) response.destroy()
          await Promise.all(pending)
          requests.length = 0
          rewind()
          return true
        } finally {
          resetting = false
        }
      },
    }).catch((_handlerFailure) => { failResponse(response) })
  })

  const port = await bind(modelServer, resolved.host, resolved.port)
  let controlURL: string | undefined
  if (control !== undefined && resolved.controlPort !== undefined) {
    try {
      controlURL = `http://127.0.0.1:${await bind(control, '127.0.0.1', resolved.controlPort)}`
    } catch (error) {
      await closeListener(modelServer)
      await Promise.all(active.values())
      throw error
    }
  }
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => (closing ??= (async () => {
    await Promise.all([closeListener(modelServer), ...control === undefined ? [] : [closeListener(control)]])
    await Promise.all(active.values())
  })())
  const advertisedHost = isIP(resolved.host) === 6 ? `[${resolved.host}]` : resolved.host
  return {
    baseURL: `http://${advertisedHost}:${port}`, port, requests, randomSeed: resolved.randomSeed, close,
    ...controlURL === undefined ? {} : { controlURL },
  }
}
