import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { probeLinuxNative } from '@deepseek-ai/dsh-subprocess-local/src/linux-scope.ts'
import { probeWindowsJob } from '@deepseek-ai/dsh-subprocess-local/src/windows-job.ts'
import { spawnSubprocess } from '@deepseek-ai/dsh-subprocess-local/src/spawn.ts'
import { AcpConfiguration, routingOptions } from '../src/configuration.ts'
import { startAcpRun, type AcpRunSpec } from '../src/run.ts'

const mock = fileURLToPath(new URL('./configuration-agent.mjs', import.meta.url))
const requested = { model: 'route-argon', effort: 'low' }
function fixture(mode = 'ok', overrides: Partial<AcpRunSpec> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-config-'))
  const capture = join(dir, 'capture.json')
  let child: SubprocessHandle | undefined
  const spec: AcpRunSpec = {
    command: process.execPath, args: [mock], cwd: process.cwd(), env: { CONFIG_MODE: mode, CONFIG_CAPTURE: capture }, permission: 'read-only',
    initializeTimeoutMs: 5_000, newSessionTimeoutMs: 5_000, promptTimeoutMs: 5_000,
    disposeEofGraceMs: 50, disposeGraceMs: 100, disposeExitTimeoutMs: 5_000,
    spawn: input => (child = spawnSubprocess(input)), ...overrides,
  }
  const request = { externalModel: requested, prompt: [{ type: 'text' as const, text: 'fixture task' }], signal: new AbortController().signal, parent: {} as Agent }
  return { dir, spec, request, capture: () => JSON.parse(readFileSync(capture, 'utf8')) as { promptCount: number; calls: { method: string; params: Record<string, unknown> }[] }, exited: async () => { expect(child).toBeDefined(); expect(await child!.waitForExit()).toBe(true) } }
}

describe('ACP configOptions model selection over raw stdio', () => {
  it.each(['ok', 'grouped', 'response-only', 'foreign-update'])('confirms exact model/effort with %s receipts, never stale models.currentModelId', async mode => {
    const f = fixture(mode)
    const run = await startAcpRun(f.request, f.spec)
    try {
      const result = await run.result
      expect(result.stopReason).toBe('completed')
      expect(result.modelReceipt).toMatchObject({ requested, remoteSessionId: 'remote-fixture', configured: { ...requested, source: 'acp-config-options' } })
      expect(result.modelReceipt?.actual).toBeUndefined()
      const receipts = result.modelReceipt!.evidence!
      expect(receipts.map(receipt => receipt.source)).toEqual(mode === 'response-only'
        ? ['session/new', 'session/set_config_option', 'session/set_config_option']
        : ['session/new', 'config_option_update', 'session/set_config_option', 'config_option_update', 'session/set_config_option'])
      expect(receipts.at(-1)?.configOptions).toEqual([{ id: 'model', currentValue: 'route-argon' }, { id: 'thought_level', currentValue: 'low' }])
      expect(f.capture().calls.filter(call => call.method === 'session/set_config_option').map(call => call.params)).toEqual([
        { sessionId: 'remote-fixture', configId: 'model', value: 'route-argon' },
        { sessionId: 'remote-fixture', configId: 'thought_level', value: 'low' },
      ])
      expect(f.capture().promptCount).toBe(1)
    } finally { await run.dispose() }
    await f.exited()
  })

  it.each(['missing', 'duplicate', 'bad-current', 'bad-unrelated', 'mismatch', 'malformed-update', 'no-set-options'])('rejects %s options before a prompt and reaps the process', async mode => {
    const f = fixture(mode)
    await expect(startAcpRun(f.request, f.spec)).rejects.toThrow('category: protocol')
    expect(f.capture().promptCount).toBe(0)
    await f.exited()
  })

  it.each([{ model: 'unknown-model', effort: 'low' }, { model: 'route-argon', effort: 'ultra' }])('rejects unsupported exact values %s without prompting', async selection => {
    const f = fixture()
    await expect(startAcpRun({ ...f.request, externalModel: selection }, f.spec)).rejects.toThrow('category: protocol')
    expect(f.capture().promptCount).toBe(0)
    await f.exited()
  })

  it('bounds a hanging set-config operation and never sends a prompt', async () => {
    const f = fixture('hang-set', { newSessionTimeoutMs: 300 })
    await expect(startAcpRun(f.request, f.spec)).rejects.toThrow('category: timeout')
    expect(f.capture().promptCount).toBe(0)
    await f.exited()
  })

  it('rejects model drift during the prompt and keeps actual unverified', async () => {
    const f = fixture('drift')
    const run = await startAcpRun(f.request, f.spec)
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.diagnostic).toContain('category: protocol')
      expect(result.modelReceipt?.actual).toBeUndefined()
      expect(result.modelReceipt?.configured?.model).toBe('initial-carbon')
    } finally { await run.dispose() }
    await f.exited()
  })

  it('passes configured stdio HTTP and SSE MCP servers unchanged to session/new', async () => {
    const mcpServers = [
      { name: 'stdio-fixture', command: '/fixture/mcp', args: ['--fixture'], env: [{ name: 'FIXTURE', value: 'yes' }] },
      { type: 'http' as const, name: 'http-fixture', url: 'https://fixture.invalid/mcp', headers: [{ name: 'X-Fixture', value: 'yes' }] },
      { type: 'sse' as const, name: 'sse-fixture', url: 'https://fixture.invalid/sse', headers: [] },
    ]
    const f = fixture('ok', { mcpServers })
    const run = await startAcpRun(f.request, f.spec)
    try {
      await run.result
      expect(f.capture().calls.find(call => call.method === 'session/new')?.params.mcpServers).toEqual(mcpServers)
    } finally { await run.dispose() }
    await f.exited()
  })

  it('keeps receipt snapshots detached and marks configuration, not actual execution', () => {
    const configuration = new AcpConfiguration(requested)
    const options = [{ id: 'model', name: 'Model', type: 'select', currentValue: 'route-argon', options: [{ value: 'route-argon', name: 'Argon' }] },
      { id: 'thought_level', name: 'Thought', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] }]
    configuration.accept(options, 'session/new')
    const receipt = configuration.receipt('remote')!
    expect({ ...receipt, configured: { ...receipt.configured, confirmedAt: '<timestamp>' }, evidence: receipt.evidence!.map(entry => ({ ...entry, observedAt: '<timestamp>' })) }).toMatchInlineSnapshot(`
      {
        "configured": {
          "confirmedAt": "<timestamp>",
          "effort": "low",
          "model": "route-argon",
          "source": "acp-config-options",
        },
        "evidence": [
          {
            "configOptions": [
              {
                "currentValue": "route-argon",
                "id": "model",
              },
              {
                "currentValue": "low",
                "id": "thought_level",
              },
            ],
            "observedAt": "<timestamp>",
            "source": "session/new",
          },
        ],
        "remoteSessionId": "remote",
        "requested": {
          "effort": "low",
          "model": "route-argon",
        },
      }
    `)
    configuration.accept(options, 'session/set_config_option')
    expect(receipt.evidence).toHaveLength(1)
    expect(configuration.receipt('remote')?.evidence).toHaveLength(2)
  })

  it('rejects duplicate values, missing labels, mixed groups and boolean routing selectors', () => {
    for (const option of [
      { id: 'model', name: 'M', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'a', name: 'A' }] },
      { id: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }] },
      { id: 'model', name: 'M', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { group: 'g', name: 'G', options: [{ value: 'b', name: 'B' }] }] },
      { id: 'model', name: 'M', type: 'boolean', currentValue: true },
    ]) expect(() => routingOptions([option])).toThrow('not confirmed')
  })

  it.each(['tree', 'tree-native'])('reaps a TERM-trapping descendant through %s containment after EOF/TERM refusal', async mode => {
    const ctx = new Context()
    const f = fixture(mode)
    if (mode === 'tree-native') {
      await ctx.plugin(LocalSubprocessRuntime)
      f.spec.spawn = input => ctx.subprocess.spawn(input)
      f.spec.disposeExitTimeoutMs = 20_000
      const native = process.platform === 'linux' ? probeLinuxNative() !== undefined
        : process.platform === 'win32' && probeWindowsJob()
      // An escaped POSIX group requires native containment. On fallback hosts
      // the same fixture exercises an in-group TERM trap through the provider.
      f.spec.env.DETACH_FIXTURE_DESCENDANT = native ? '1' : '0'
    }
    const pidFile = join(f.dir, 'nested.pid')
    f.spec.env.TREE_PID_FILE = pidFile
    const run = await startAcpRun(f.request, f.spec)
    try {
      await run.result
      const pid = Number(readFileSync(pidFile, 'utf8'))
      const started = performance.now()
      await run.dispose()
      const elapsedMs = Math.round(performance.now() - started)
      console.info('ACP_TREE_TEARDOWN', JSON.stringify({ mode, elapsedMs, eofGraceMs: f.spec.disposeEofGraceMs, termGraceMs: f.spec.disposeGraceMs, exitObservationBoundMs: f.spec.disposeExitTimeoutMs }))
      if (mode === 'tree') await f.exited()
      if (process.platform !== 'linux') {
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      } else {
        // A terminated orphan may retain its PID until the namespace's init reaps it.
        let state: string | undefined
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
          state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        expect([undefined, 'Z', 'X']).toContain(state)
      }
    } finally { await run.dispose(); await ctx.fiber.dispose() }
  }, 30_000)
})

it('retains instruction-only markers in ACP receipt with requested configuration evidence', async () => {
  const f = fixture('ok', { readonlyRoles: 'trust-instructions', readonlyTask: true })
  const run = await startAcpRun(f.request, f.spec)
  try { expect((await run.result).modelReceipt).toMatchObject({ sandbox: 'not-guaranteed', readonly: 'instruction-only', requested }) }
  finally { await run.dispose() }
  await f.exited()
})
