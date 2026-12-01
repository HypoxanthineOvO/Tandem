import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { spawnSubprocess } from '@deepseek-ai/dsh-subprocess-local/src/spawn.ts'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { startAcpRun, type AcpRunSpec, type PermissionPolicy } from '../src/run.ts'
import { AcpTurnOutput } from '../src/updates.ts'

const mock = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
function fixture(env: Record<string, string>, overrides: Partial<AcpRunSpec> = {}) {
  let child: SubprocessHandle | undefined
  const spec: AcpRunSpec = {
    command: process.execPath, args: [mock], cwd: process.cwd(), env, permission: 'reject',
    initializeTimeoutMs: 5_000, newSessionTimeoutMs: 5_000, promptTimeoutMs: 5_000,
    disposeEofGraceMs: 100, disposeGraceMs: 100,
    spawn: input => (child = spawnSubprocess(input)), ...overrides,
  }
  const request = { prompt: [{ type: 'text' as const, text: 'read fixture' }], signal: new AbortController().signal, parent: {} as Agent }
  return { spec, request, exited: async () => { expect(child).toBeDefined(); expect(await child!.waitForExit()).toBe(true) } }
}

const chunk = (text: string, messageId?: string) => ({ sessionUpdate: 'agent_message_chunk' as const, content: { type: 'text' as const, text }, ...(messageId === undefined ? {} : { messageId }) })

describe('ACP v1 single-task acceptance', () => {
  it('session updates reset prompt inactivity and report only timestamps/type counts', async () => {
    const f = fixture({ MOCK_TEXT: 'final', MOCK_UPDATES: JSON.stringify([chunk('a'), chunk('b'), { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } }]), MOCK_UPDATE_INTERVAL_MS: '100' }, { promptIdleTimeoutMs: 200, promptTimeoutMs: 0 })
    const activity: object[] = []
    const run = await startAcpRun({ ...f.request, onActivity: (value) => { activity.push(value) } }, f.spec)
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(activity.length).toBe(4)
      const lastActivityAt: unknown = expect.any(Number)
      expect(activity.at(-1)).toMatchObject({ lastActivityAt, updateCounts: { agent_message_chunk: 3, agent_thought_chunk: 1 } })
      expect(JSON.stringify(activity)).not.toContain('private thought')
      expect(Object.keys(activity[0]!)).toEqual(['lastActivityAt', 'updateCounts'])
    } finally { await run.dispose() }
    await f.exited()
  })
  it('reports the latest context occupancy from usage updates and drops invalid values', async () => {
    const f = fixture({ MOCK_TEXT: 'final', MOCK_UPDATES: JSON.stringify([
      { sessionUpdate: 'usage_update', used: 12_000, size: 1_000_000 },
      chunk('a'),
      { sessionUpdate: 'usage_update', used: 41_000, size: 1_000_000 },
      { sessionUpdate: 'usage_update', used: -1, size: 1_000_000 },
    ]) })
    const activity: { usage?: object }[] = []
    const run = await startAcpRun({ ...f.request, onActivity: (value) => { activity.push(value) } }, f.spec)
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(activity[0]?.usage).toEqual({ usedTokens: 12_000, windowTokens: 1_000_000 })
      expect(activity[2]?.usage).toEqual({ usedTokens: 41_000, windowTokens: 1_000_000 })
      expect(activity.at(-1)?.usage).toEqual({ usedTokens: 41_000, windowTokens: 1_000_000 })
    } finally { await run.dispose() }
    await f.exited()
  })
  it('reports the prompt token totals once the prompt returns', async () => {
    const usage = { inputTokens: 11375, outputTokens: 29, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 27, totalTokens: 11404 }
    const f = fixture({ MOCK_TEXT: 'final', MOCK_UPDATES: JSON.stringify([{ sessionUpdate: 'usage_update', used: 11404, size: 1048576 }]), MOCK_PROMPT_USAGE: JSON.stringify(usage) })
    const activity: { tokens?: object; usage?: object }[] = []
    const run = await startAcpRun({ ...f.request, onActivity: (value) => { activity.push(value) } }, f.spec)
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(activity.at(-1)).toMatchObject({
        usage: { usedTokens: 11404, windowTokens: 1048576 },
        tokens: { input: 11375, output: 29, total: 11404, cacheRead: 0, cacheWrite: 0, thought: 27 },
      })
    } finally { await run.dispose() }
    await f.exited()
  })
  it.each(['idle', 'deadline'] as const)('retains partial text with an explicit %s timeout', async (kind) => {
    const f = fixture({ MOCK_HANG: '1', MOCK_IGNORE_CANCEL: '1', MOCK_TEXT: 'partial' }, { promptIdleTimeoutMs: kind === 'idle' ? 100 : 5000, promptTimeoutMs: kind === 'deadline' ? 100 : 0 })
    const run = await startAcpRun(f.request, f.spec)
    try {
      expect(await run.result).toMatchObject({ stopReason: 'error', output: [{ type: 'text', text: 'partial' }], diagnostic: `Subagent failure (provider: ACP; stage: prompt; category: timeout; timeout: ${kind})` })
    } finally { await run.dispose() }
    await f.exited()
  })
  it('groups optional message IDs and routes thoughts and tools outside assistant output over stdio', async () => {
    const channels: string[] = []
    const f = fixture({ MOCK_TEXT: '', MOCK_UPDATES: JSON.stringify([
      chunk('no '), chunk('id'), chunk('A', 'a'), chunk('B', 'b'), chunk('2', 'a'),
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } },
      { sessionUpdate: 'tool_call', toolCallId: 't', title: 'tool text', status: 'completed' },
      chunk('tail'),
    ]) }, { onTrace: (channel) => { channels.push(channel) } })
    const run = await startAcpRun(f.request, f.spec)
    try {
      const result = await run.result
      expect(result).toEqual({ modelReceipt: { remoteSessionId: expect.any(String), sandbox: 'not-guaranteed' }, output: [
        { type: 'text', text: 'no id' }, { type: 'text', text: 'A2' },
        { type: 'text', text: 'B' }, { type: 'text', text: 'tail' },
      ], stopReason: 'completed' })
      expect(channels).toEqual(['thought', 'tool'])
    } finally { await run.dispose() }
    await f.exited()
  })

  it.each(['initialize', 'new-session', 'prompt'] as const)('reaps a hanging %s operation at its configured deadline', async (stage) => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-deadline-'))
    const cancel = join(dir, 'cancel')
    const f = fixture({
      ...(stage === 'initialize' ? { MOCK_HANG_INITIALIZE: '1' }
        : stage === 'new-session' ? { MOCK_HANG_NEW: '1' }
          : { MOCK_HANG: '1', MOCK_IGNORE_CANCEL: '1', MOCK_TEXT: 'partial answer' }),
      MOCK_CANCEL_FILE: cancel,
    }, { initializeTimeoutMs: stage === 'initialize' ? 500 : 5_000,
      newSessionTimeoutMs: stage === 'new-session' ? 100 : 5_000,
      promptTimeoutMs: stage === 'prompt' ? 100 : 5_000 })
    try {
      if (stage === 'prompt') {
        const run = await startAcpRun(f.request, f.spec)
        const result = await run.result
        expect(result).toMatchObject({ stopReason: 'error', output: [{ type: 'text', text: 'partial answer' }],
          diagnostic: 'Subagent failure (provider: ACP; stage: prompt; category: timeout; timeout: deadline)' })
        // Timeout itself owns disposal, before any consumer calls dispose.
        await f.exited()
        expect(existsSync(cancel)).toBe(true)
        await run.dispose()
      } else {
        await expect(startAcpRun(f.request, f.spec)).rejects.toThrow(`stage: ${stage}; category: timeout`)
      }
      await f.exited()
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('announces the real client and no fs or terminal capabilities', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-initialize-'))
    const capture = join(dir, 'initialize.json')
    const f = fixture({ MOCK_INITIALIZE_CAPTURE: capture })
    try {
      const run = await startAcpRun(f.request, f.spec)
      await run.result; await run.dispose()
      expect(JSON.parse(readFileSync(capture, 'utf8'))).toMatchObject({ protocolVersion: 1,
        clientInfo: { name: 'deepseek-harness' }, clientCapabilities: {} })
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('rejects v2 before new-session', async () => {
    const f = fixture({ MOCK_PROTOCOL_VERSION: '2', MOCK_REQUIRE_AUTH: '1' })
    await expect(startAcpRun(f.request, f.spec)).rejects.toThrow('stage: initialize; category: protocol')
    await f.exited()
  })

  it('uses only an explicitly configured advertised agent auth method', async () => {
    const f = fixture({ MOCK_AUTH_METHOD: 'mock-key', MOCK_REQUIRE_AUTH: '1' }, { authMethodId: 'mock-key' })
    const run = await startAcpRun(f.request, f.spec)
    expect((await run.result).stopReason).toBe('completed')
    await run.dispose(); await f.exited()
  })

  it.each(['missing', 'terminal', 'not-selected'])('classifies %s authentication without starting a login flow', async (mode) => {
    const f = fixture({ MOCK_AUTH_METHOD: 'mock-key', MOCK_REQUIRE_AUTH: '1',
      ...(mode === 'terminal' ? { MOCK_AUTH_TERMINAL: '1' } : {}) },
    mode === 'not-selected' ? {} : { authMethodId: mode === 'missing' ? 'absent' : 'mock-key' })
    await expect(startAcpRun(f.request, f.spec)).rejects.toThrow('category: auth-required')
    await f.exited()
  })

  it('classifies authentication expiry during a prompt without retrying', async () => {
    const f = fixture({ MOCK_PROMPT_AUTH_REQUIRED: '1' })
    const run = await startAcpRun(f.request, f.spec)
    expect(await run.result).toMatchObject({ stopReason: 'error', diagnostic: 'Subagent failure (provider: ACP; stage: prompt; category: auth-required)' })
    await run.dispose(); await f.exited()
  })

  it('includes authentication inside the initialize deadline', async () => {
    const f = fixture({ MOCK_AUTH_METHOD: 'mock-key', MOCK_HANG_AUTH: '1' }, { authMethodId: 'mock-key', initializeTimeoutMs: 500 })
    await expect(startAcpRun(f.request, f.spec)).rejects.toThrow('stage: initialize; category: timeout')
    await f.exited()
  })

  it.each([
    ['reject', 'read', false, false], ['read-only', 'read', false, true],
    ['read-only', 'search', false, true], ['read-only', 'execute', false, false],
    ['read-only', 'edit', false, false], ['read-only', 'other', false, false],
    ['read-only', 'delete', false, false], ['read-only', 'move', false, false],
    ['read-only', 'fetch', false, false], ['read-only', 'think', false, false], ['read-only', 'switch_mode', false, false],
    ['allow', 'edit', false, true], ['allow', 'execute', false, true],
    ['allow', 'edit', true, false], ['read-only', 'read', true, false],
  ] as const)('permission %s for %s (only-always=%s) grants once=%s', async (policy, kind, always, allowed) => {
    const f = fixture({ MOCK_PERMISSION: '1', MOCK_TOOL_KIND: kind, ...(always ? { MOCK_ONLY_ALWAYS: '1' } : {}) }, { permission: policy as PermissionPolicy })
    const run = await startAcpRun(f.request, f.spec)
    expect((await run.result).stopReason).toBe(allowed ? 'completed' : 'aborted')
    await run.dispose(); await f.exited()
  })

  it('rejects unsupported prompt input before spawning', async () => {
    const f = fixture({})
    await expect(startAcpRun({ ...f.request, prompt: [{ type: 'reasoning', text: 'unsupported' }] }, f.spec)).rejects.toThrow('unsupported-input')
  })

  it('keeps collected snapshots stable as later chunks arrive', () => {
    const fold = new AcpTurnOutput()
    fold.push(chunk('a', 'id'))
    const first = fold.collect()
    fold.push(chunk('b', 'id'))
    expect(first).toEqual([{ type: 'text', text: 'a' }])
    expect(fold.collect()).toEqual([{ type: 'text', text: 'ab' }])
  })
})


describe('ACP credential echo redaction', () => {
  const secret = 'fixture-secret-that-must-not-escape'
  it('redacts assistant text, thought/tool payloads and split assistant chunks', async () => {
    const traces: unknown[] = []
    const f = fixture({ ACP_RUN_TEST_KEY: secret, MOCK_ECHO_ENV: 'ACP_RUN_TEST_KEY', MOCK_THOUGHT: '1', MOCK_ECHO_TRACE: '1',
      MOCK_UPDATES: JSON.stringify([chunk(secret.slice(0, 12), 'split'), chunk(secret.slice(12), 'split')]) },
    { redactionValues: [secret], onTrace: (_channel, update) => { traces.push(update) } })
    const run = await startAcpRun(f.request, f.spec)
    const result = await run.result
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(result.output).toEqual([{ type: 'text', text: '[redacted]' }, { type: 'text', text: '[redacted]' }])
    expect(JSON.stringify(traces)).not.toContain(secret)
    expect(JSON.stringify(traces)).toContain('[redacted]')
    await run.dispose(); await f.exited()
  })

  it('redacts Host error context and result diagnostics when the agent throws the credential', async () => {
    const errors: Error[] = []
    const f = fixture({ ACP_RUN_TEST_KEY: secret, MOCK_ECHO_ENV: 'ACP_RUN_TEST_KEY', MOCK_THROW_SECRET: '1' },
      { redactionValues: [secret], onError: (error) => { errors.push(error) } })
    const run = await startAcpRun(f.request, f.spec)
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(errors).toHaveLength(1)
    expect(errors[0]!.message + errors[0]!.stack + JSON.stringify(errors[0]!.cause)).not.toContain(secret)
    expect(JSON.stringify(result)).not.toContain(secret)
    await run.dispose(); await f.exited()
  })
})
