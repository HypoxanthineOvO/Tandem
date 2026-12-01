/** Scenario operations through the actual loopback model and control listeners. */

import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findDuplicateMockMessages, parseMockSenderHeader, startMockLlmServer } from '../src/index.ts'
import type { MockLlmLedger, MockLlmServer } from '../src/index.ts'

const running: MockLlmServer[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map(server => server.close()))
})

async function start(options: Parameters<typeof startMockLlmServer>[0]): Promise<MockLlmServer> {
  const server = await startMockLlmServer(options)
  running.push(server)
  return server
}

function control(server: MockLlmServer, path: string, init?: RequestInit): Promise<Response> {
  if (server.controlURL === undefined) throw new Error('Expected a control listener')
  return fetch(server.controlURL + path, { signal: AbortSignal.timeout(5_000), ...init })
}

async function ledger(server: MockLlmServer): Promise<MockLlmLedger> {
  const response = await control(server, '/ledger')
  expect(response.status).toBe(200)
  return await response.json() as MockLlmLedger
}

function load(server: MockLlmServer, script: unknown): Promise<Response> {
  return control(server, '/script', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(script) })
}

function model(server: MockLlmServer, endpoint: string, body: object, init?: Pick<RequestInit, 'signal' | 'headers'>): Promise<Response> {
  return fetch(server.baseURL + endpoint, {
    signal: AbortSignal.timeout(5_000), ...init, method: 'POST',
    headers: { 'content-type': 'application/json', ...init?.headers }, body: JSON.stringify(body),
  })
}

function whenWaiting(server: MockLlmServer, id: string, count = 1): Promise<void> {
  return vi.waitFor(async () => {
    const state = await ledger(server)
    expect(state.requests.filter(record => record.barrier?.id === id && record.barrier.state === 'waiting')).toHaveLength(count)
  }, { timeout: 3_000 })
}

const openaiEndpoints = [
  ['openai-chat-completions', '/v1/chat/completions'],
  ['openai-responses', '/v1/responses'],
] as const

for (const [protocol, endpoint] of openaiEndpoints) describe(protocol, () => {
  it(`[REQ-012][C1] ${protocol} streams native text, tool arguments, and terminal usage`, async () => {
    const server = await start({
      sequence: ['success', 'tool_call_success', 'reasoning_success', 'max_tokens'],
      controlPort: 0, successText: '火🍵', chunkSize: 1, reasoningText: 'think', toolName: 'lookup', toolArguments: '{"key":7}',
    })
    const frames: string[] = []
    for (let index = 0; index < 4; index += 1) {
      const response = await model(server, endpoint, { model: 'wire-model', stream: true })
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      frames.push(await response.text())
    }
    if (protocol === 'openai-chat-completions') {
      expect(frames[0]).toContain('"content":"火"')
      expect(frames[0]).toContain('"content":"🍵"')
      expect(frames[0]).toContain('data: [DONE]')
      expect(frames[1]).toContain('"name":"lookup"')
      expect(frames[1]).toContain('"finish_reason":"tool_calls"')
      expect(frames[2]).toContain('"reasoning_content":"t"')
      expect(frames[3]).toContain('"finish_reason":"length"')
    } else {
      expect(frames[0]).toContain('event: response.output_text.delta')
      expect(frames[0]).toContain('"delta":"火"')
      expect(frames[0]).toContain('"delta":"🍵"')
      expect(frames[0]).toContain('event: response.completed')
      expect(frames[1]).toContain('event: response.function_call_arguments.delta')
      expect(frames[1]).toContain('"arguments":"{\\"key\\":7}"')
      expect(frames[2]).toContain('event: response.reasoning_summary_text.delta')
      expect(frames[3]).toContain('event: response.incomplete')
      expect(frames[3]).toContain('"reason":"max_output_tokens"')
    }
    const recorded = await ledger(server)
    expect(recorded.usageEntries).toBe(4)
    expect(recorded.requests).toMatchObject([
      { protocol, outputText: '火🍵', usage: { inputTokens: 3, outputTokens: 2 }, usageEntries: 1 },
      { protocol, outputToolCall: { id: 'call_mock_2', name: 'lookup', arguments: '{"key":7}' }, usageEntries: 1 },
      { protocol, outputReasoning: 'think', usageEntries: 1 },
      { protocol, outputText: '火🍵', usageEntries: 1 },
    ])
  })

  it(`[REQ-012][C1] ${protocol} serves native non-streaming text and tool replies with bearer auth`, async () => {
    const server = await start({ controlPort: 0, apiKey: 'synthetic', script: { queues: [{ id: 'only', sequence: [
      { behavior: 'success', text: 'answer' },
      { behavior: 'tool_call_success', toolName: 'lookup', toolArguments: '{"key":7}', toolCallId: 'call-custom' },
    ] }] } })
    const wrongAuth = await model(server, endpoint, { model: 'wire-model' }, { headers: { 'x-api-key': 'synthetic' } })
    expect(wrongAuth.status).toBe(401)
    expect(await wrongAuth.json()).toMatchObject({ error: { code: 'invalid_api_key' } })
    const headers = { authorization: 'Bearer synthetic' }
    const text = await model(server, endpoint, { model: 'wire-model', stream: false }, { headers })
    const tool = await model(server, endpoint, { model: 'wire-model' }, { headers })
    expect(text.headers.get('content-type')).toBe('application/json')
    if (protocol === 'openai-chat-completions') {
      expect(await text.json()).toMatchObject({ object: 'chat.completion', model: 'wire-model', choices: [{
        message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop',
      }], usage: { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 } })
      expect(await tool.json()).toMatchObject({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
        id: 'call-custom', type: 'function', function: { name: 'lookup', arguments: '{"key":7}' },
      }] }, finish_reason: 'tool_calls' }] })
    } else {
      expect(await text.json()).toMatchObject({ object: 'response', model: 'wire-model', status: 'completed', output: [{
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }],
      }], usage: { input_tokens: 3, output_tokens: 6, total_tokens: 9 } })
      expect(await tool.json()).toMatchObject({ output: [{ type: 'function_call', call_id: 'call-custom', name: 'lookup', arguments: '{"key":7}' }] })
    }
    const state = await ledger(server)
    expect(state.usageEntries).toBe(2)
    expect(state.requests).toMatchObject([{ streaming: false, httpStatus: 200 }, { streaming: false }])
    expect(state.requests.every(record => !Object.hasOwn(record, 'headers'))).toBe(true)
  })

  for (const stream of [true, false]) {
    it(`[N-02][C3b] ${protocol} ${stream ? 'SSE' : 'JSON'} emits partial output before a clean EOF or a socket reset`, async () => {
      const server = await start({ controlPort: 0, script: { queues: [{ id: 'faults', sequence: [
        { behavior: 'partial_eof', partialText: 'clean-half' },
        { behavior: 'partial_disconnect', partialText: 'reset-half', barrier: { id: 'half', phase: 'partial' } },
      ] }] } })
      const eof = await model(server, endpoint, { model: 'wire-model', stream })
      const truncated = await eof.text()
      expect(truncated).toContain('clean-half'.slice(0, stream ? 8 : undefined))
      if (stream) expect(truncated).not.toMatch(/\[DONE\]|response\.completed/)
      else expect(() => JSON.parse(truncated)).toThrow()
      const reset = await model(server, endpoint, { model: 'wire-model', stream })
      const body = reset.body?.getReader()
      if (body === undefined) throw new Error('Expected a body reader')
      let received = ''
      while (!received.includes('reset-ha')) {
        const chunk = await body.read()
        if (chunk.done) throw new Error('Mock ended before sending the partial output')
        received += Buffer.from(chunk.value).toString('utf8')
      }
      await whenWaiting(server, 'half')
      const dropping = body.read()
      const rejected = expect(dropping).rejects.toThrow()
      const disconnected = await control(server, '/barriers/half/disconnect', { method: 'POST' })
      expect(await disconnected.json()).toEqual({ attempts: [2] })
      await rejected
      const state = await ledger(server)
      expect(state.usageEntries).toBe(0)
      expect(state.requests.map(record => record.outcome)).toEqual(['completed', 'reset'])
      expect(state.requests[1]?.barrier?.state).toBe('disconnected')
    })

    it(`[REQ-013][C2] ${protocol} ${stream ? 'SSE' : 'JSON'} stall stays in flight until the caller aborts`, async () => {
      const server = await start({ controlPort: 0, sequence: ['stall'] })
      const abort = new AbortController()
      const response = await model(server, endpoint, { model: 'wire-model', stream }, { signal: abort.signal })
      expect(response.status).toBe(200)
      expect(await ledger(server)).toMatchObject({ activeRequests: 1, requests: [{ outcome: 'stalled', usageEntries: 0 }] })
      const body = expect(response.text()).rejects.toThrow()
      abort.abort()
      await body
      await vi.waitFor(async () => {
        const state = await ledger(server)
        expect(state.activeRequests).toBe(0)
        expect(state.requests[0]?.finishedAt).toBeGreaterThanOrEqual(state.requests[0]?.receivedAt ?? Infinity)
      })
    })
  }
})

it('[TST-006][C2] routes by user text without matching assistant, system, or tool content', async () => {
  const server = await start({ controlPort: 0, sequence: ['success'] })
  expect((await load(server, { queues: [
    { id: 'session-a', match: { userMarker: 'c2-owned' }, sequence: ['success'] },
    { id: 'other', sequence: ['success'] },
  ] })).status).toBe(200)
  const text = 'c2-owned'
  const misleadingMessages = [
    { role: 'system', content: text }, { role: 'assistant', content: text },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'synthetic', content: [{ type: 'text', text }] }] },
  ]
  for (const messages of [misleadingMessages, [...misleadingMessages, { role: 'user', content: [{ type: 'text', text }] }]]) {
    const response = await model(server, '/v1/messages', { model: 'fixture', stream: false, messages })
    expect(response.status).toBe(200)
    await response.json()
  }
  expect((await ledger(server)).requests.map(record => record.queue)).toEqual(['other', 'session-a'])
})

it('[REQ-030][REQ-031][C3] sends credential-pool and ordinary 429 envelopes and scripted HTTP status', async () => {
  const server = await start({ controlPort: 0, script: { queues: [
    { id: 'claude', match: { model: 'provider-d/claude-opus-5-5', protocol: 'anthropic-messages' }, sequence: ['credential_pool_cooldown', { behavior: 'rate_limit', retryAfterMs: 1_001 }] },
    { id: 'openai', sequence: [{ behavior: 'http_error', status: 502 }, 'credential_pool_cooldown'] },
  ] } })
  const poolInput = { model: 'provider-d/claude-opus-5-5', stream: true }
  const exact = await model(server, '/claude/v1/messages', poolInput)
  expect(exact.status).toBe(429)
  expect(exact.headers.get('retry-after')).toBeNull()
  expect(await exact.text()).toBe('{"type":"error","error":{"type":"rate_limit_error","message":"All credentials for model provider-d/claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account\'s rate limit. Please try again later.)"}}')
  const ordinary = await model(server, '/claude/v1/messages', poolInput)
  expect(ordinary.status).toBe(429)
  expect(ordinary.headers.get('retry-after')).toBe('2')
  expect(await ordinary.json()).toEqual({ error: { message: 'mock rate limit', type: 'mock_error', code: 'rate_limit' } })
  const custom = await model(server, '/fixture-responses/v1/responses', { model: 'model', stream: true })
  expect(custom.status).toBe(502)
  expect(await custom.json()).toMatchObject({ error: { code: 'MOCK_HTTP_ERROR' } })
  const unsupported = await model(server, '/fixture-responses/v1/responses', { model: 'provider-d/claude-opus-5-5', stream: true })
  expect(unsupported.status).toBe(500)
  expect(await unsupported.json()).toMatchObject({ error: { code: 'MOCK_POOL_MODEL_REQUIRED' } })
  expect((await ledger(server)).usageEntries).toBe(0)
})

it('[REQ-012][REQ-013][C1][C2] routes concurrent sessions independently and releases only the reached requests', async () => {
  const server = await start({ controlPort: 0, chunkSize: 3 })
  const script = await readFile(new URL('../examples/scenario.yaml', import.meta.url), 'utf8')
  const loaded = await control(server, '/script', { method: 'PUT', headers: { 'content-type': 'application/yaml' }, body: script })
  expect(loaded.status).toBe(200)
  expect(await loaded.json()).toMatchObject({ queues: [{ id: 'main', pending: 2 }, { id: 'worker', pending: 1 }] })
  const tooEarly = await control(server, '/barriers/main-stream/release', { method: 'POST' })
  expect(tooEarly.status).toBe(409)
  await tooEarly.json()
  const mainPrompt = [{ role: 'developer', content: [{ type: 'input_text', text: 'synthetic MAIN_ROUTE prompt' }] }]
  const main = model(server, '/codex/v1/responses', {
    model: 'mock-main', prompt_cache_key: 'scoped-session-main-1', input: mainPrompt, stream: true,
  }).then(response => response.text())
  await whenWaiting(server, 'main-stream')
  const deniedLoad = await load(server, { queues: [{ id: 'busy', sequence: ['success'] }] })
  expect(deniedLoad.status).toBe(409)
  expect(await deniedLoad.json()).toMatchObject({ error: { code: 'MOCK_CONTROL_BUSY' } })
  const worker = await model(server, '/anthropic/v1/messages', { model: 'mock-worker', system: 'WORKER_ROUTE', stream: true })
  expect(await worker.text()).toContain('message_stop')
  const wrongSource = await model(server, '/codex-other/v1/responses', { model: 'mock-main', prompt_cache_key: 'session-main', input: mainPrompt })
  expect(wrongSource.status).toBe(500)
  expect(await wrongSource.json()).toMatchObject({ error: { code: 'MOCK_NO_MATCHING_QUEUE' } })
  await vi.waitFor(async () => { expect((await ledger(server)).activeRequests).toBe(1) })
  const during = await ledger(server)
  expect(during).toMatchObject({ activeRequests: 1, usageEntries: 1, requests: [
    { queue: 'main', source: '/codex', model: 'mock-main', outputText: 'mai', usageEntries: 0, messages: mainPrompt, barrier: { id: 'main-stream', state: 'waiting' } },
    { queue: 'worker', source: '/anthropic', model: 'mock-worker', outputText: 'worker answered', usageEntries: 1 },
    { queue: null, source: '/codex-other', outcome: 'completed', httpStatus: 500 },
  ] })
  const release = await control(server, '/barriers/main-stream/release', { method: 'POST' })
  expect(await release.json()).toEqual({ attempts: [1] })
  expect(await main).toContain('response.completed')
  const state = await ledger(server)
  expect(state.usageEntries).toBe(2)
  expect(state.requests[0]).toMatchObject({ outputText: 'main continued', barrier: { state: 'released' }, outcome: 'completed' })
})

it('[REQ-014][C2] reset closes pending tools and rewinds the current script without stale waiters', async () => {
  const server = await start({ controlPort: 0, script: { queues: [{ id: 'tools', sequence: [
    { behavior: 'tool_call_success', barrier: { id: 'tool work', phase: 'tool-start' } },
  ] }] } })
  const openTool = async (): Promise<Response> => model(server, '/v1/chat/completions', { model: 'mock', stream: true })
  const first = await openTool()
  const dropped = expect(first.text()).rejects.toThrow()
  await whenWaiting(server, 'tool work')
  expect((await ledger(server)).requests[0]?.outputToolCall).toMatchObject({ arguments: '' })
  const reset = await control(server, '/reset', { method: 'POST' })
  expect(await reset.json()).toEqual({ ok: true })
  await dropped
  expect(await ledger(server)).toEqual({ activeRequests: 0, requests: [], usageEntries: 0, queues: [{ id: 'tools', pending: 1, repeatLast: false }] })
  const early = await control(server, '/barriers/tool%20work/release', { method: 'POST' })
  expect(early.status).toBe(409)
  await early.json()
  const second = await openTool()
  await whenWaiting(server, 'tool work')
  const release = await control(server, '/barriers/tool%20work/release', { method: 'POST' })
  expect(await release.json()).toEqual({ attempts: [1] })
  expect(await second.text()).toContain('[DONE]')
  expect((await ledger(server)).requests[0]?.outputToolCall).toMatchObject({ arguments: '{"value":"mock"}' })
})

it('[REQ-045][C3] disconnects at a scripted deadline before writing headers', async () => {
  const server = await start({ controlPort: 0, script: { queues: [{ id: 'deadline', sequence: [
    { behavior: 'success', barrier: { id: 'cut', phase: 'request-start', disconnectAfterMs: 1 } },
  ] }] } })
  await expect(model(server, '/v1/responses', { model: 'mock', stream: true })).rejects.toThrow()
  expect((await ledger(server)).requests).toMatchObject([{
    barrier: { id: 'cut', state: 'disconnected' }, outcome: 'reset', httpStatus: null, chunksSent: 0, usageEntries: 0,
  }])
})

it('[REQ-013][C2] one release wakes all current waiters on its ID, but not a future request', async () => {
  const server = await start({ controlPort: 0, script: { queues: [{ id: 'group', repeatLast: true, sequence: [
    { behavior: 'success', barrier: { id: 'join', phase: 'request-start' } },
  ] }] } })
  const a = model(server, '/v1/messages', { model: 'a', stream: true })
  await whenWaiting(server, 'join')
  const b = model(server, '/v1/responses', { model: 'b', stream: false })
  await whenWaiting(server, 'join', 2)
  const release = await control(server, '/barriers/join/release', { method: 'POST' })
  expect(await release.json()).toEqual({ attempts: [1, 2] })
  expect(await (await a).text()).toContain('message_stop')
  expect(await (await b).json()).toMatchObject({ object: 'response' })
  const abort = new AbortController()
  const c = model(server, '/v1/responses', { model: 'c' }, { signal: abort.signal })
  await whenWaiting(server, 'join')
  const stopped = expect(c).rejects.toThrow()
  abort.abort()
  await stopped
  await vi.waitFor(async () => {
    expect((await ledger(server)).requests[2]).toMatchObject({ outcome: 'client_closed', barrier: { state: 'client_closed' }, usageEntries: 0 })
  })
})

it('[REQ-072][C5] retains exact roles, names, sender fields, opaque items, and the sender line', async () => {
  const server = await start({ controlPort: 0, sequence: ['success'] })
  const text = '〔上级｜后端统筹（Manager）｜委派〕\n原始消息'
  const input = [
    { role: 'user', name: 'relay', content: [{ type: 'input_text', text }], sender: { id: 'parent' }, source: { original: 'synthetic' }, arbitrary: true },
    { type: 'reasoning', id: 'rs_old', summary: [] },
    { type: 'function_call_output', call_id: 'call_1', output: 'answer' },
  ]
  await (await model(server, '/route/v1/responses', { model: 'mock', input })).json()
  const record = (await ledger(server)).requests[0]
  expect(record).toMatchObject({ protocol: 'openai-responses', source: '/route', queue: 'default', messages: input, body: { input } })
  expect(record?.messages).toEqual(input)
  expect(parseMockSenderHeader(text)).toEqual({ relation: '上级', sender: '后端统筹（Manager）', category: '委派' })
  expect(parseMockSenderHeader('plain text\n' + text)).toBeUndefined()
  expect(parseMockSenderHeader('〔用户｜直接消息〕\nhi')).toEqual({ relation: '用户', sender: '用户', category: '直接消息' })
})

it('[REQ-045][C3] detects repeated history entries without treating neighboring call results as user messages', () => {
  expect(findDuplicateMockMessages([
    { role: 'user', content: 'same', source: { id: 'a', relation: 'parent' } },
    { role: 'user', content: 'same', source: { id: 'b', relation: 'parent' } },
    { role: 'user', content: 'same', source: { relation: 'parent', id: 'a' } },
    { role: 'tool', content: 'x', tool_call_id: 'call-chat' },
    { role: 'tool', content: 'changed', tool_call_id: 'call-chat' },
    { type: 'function_call_output', call_id: 'call-responses', output: 'x' },
    { type: 'function_call_output', call_id: 'call-responses', output: 'y' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-messages', content: 'x' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-messages', content: 'y' }] },
  ])).toEqual([
    { kind: 'user', firstIndex: 0, duplicateIndex: 2 },
    { kind: 'tool', firstIndex: 3, duplicateIndex: 4, toolCallId: 'call-chat' },
    { kind: 'tool', firstIndex: 5, duplicateIndex: 6, toolCallId: 'call-responses' },
    { kind: 'tool', firstIndex: 7, duplicateIndex: 8, toolCallId: 'call-messages' },
  ])
})

it('[REQ-012][C1] rejects invalid scripts without replacing the active configuration', async () => {
  const server = await start({ controlPort: 0, sequence: ['success'] })
  const rejected = await load(server, { queues: [{
    id: 'bad', sequence: [{ behavior: 'http_error', status: 302 }],
  }] })
  expect(rejected.status).toBe(400)
  expect(await rejected.json()).toMatchObject({ error: { code: 'MOCK_CONTROL_INVALID_SCRIPT', message: expect.stringContaining('sequence[0].status') } })
  const wrongFormat = await control(server, '/script', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: '{}' })
  expect(wrongFormat.status).toBe(415)
  await wrongFormat.json()
  const browser = await control(server, '/reset', { method: 'POST', headers: { origin: 'https://foreign.invalid' } })
  expect(browser.status).toBe(403)
  await browser.json()
  const usage = await model(server, '/v1/messages', { stream: false })
  expect(await usage.json()).toMatchObject({ type: 'message', usage: { input_tokens: 3 } })
  await vi.waitFor(async () => { expect((await ledger(server)).activeRequests).toBe(0) })
  const accepted = await load(server, { queues: [{ id: 'new-script', sequence: ['success'] }] })
  expect(accepted.status).toBe(200)
  await accepted.json()
  expect(await ledger(server)).toMatchObject({ usageEntries: 1, requests: [{ queue: 'default' }], queues: [{ id: 'new-script', pending: 1 }] })
})

it('[REQ-027][C7] echoes precisely one successful Anthropic tool result without changing its text bytes', async () => {
  const server = await start({ controlPort: 0, chunkDelayMs: 0 })
  const echo = { behavior: 'success', echoToolResultId: 'preview-exact' }
  expect((await load(server, { queues: [{ id: 'echo', sequence: [{ ...echo, text: 'Not permitted' }] }] })).status).toBe(400)
  expect((await load(server, { queues: [{ id: 'echo', sequence: [echo], repeatLast: true }] })).status).toBe(200)
  const text = '  保留两个空格 🫖\n\n```json\n{"preview":"exact"}\n```\n确认行\r\n'
  const result = { type: 'tool_result', tool_use_id: 'preview-exact', content: [{ type: 'text', text }] }
  const body = (blocks: object[]) => ({ model: 'mock-preview', stream: false, messages: [{ role: 'user', content: blocks }] })
  const response = await model(server, '/v1/messages', body([{ ...result, tool_use_id: 'unrelated' }, result]))
  expect(response.status).toBe(200)
  const reply = await response.json() as { content: Array<{ type: string; text: string }> }
  expect(reply.content).toEqual([{ type: 'text', text }])
  expect(Buffer.from(reply.content[0]!.text)).toEqual(Buffer.from(text))
  const duplicate = await model(server, '/v1/messages', body([result, result]))
  expect(duplicate.status).toBe(500)
  await duplicate.json()
  expect((await ledger(server)).requests.map(row => row.outputText)).toEqual([text, ''])
})
