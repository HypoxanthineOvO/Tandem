import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { spawnSubprocess } from '@deepseek-ai/dsh-subprocess-local/src/spawn.ts'
import { startAcpRun, type AcpRunSpec } from '../src/run.ts'
import { continuationPolicy, restoreContinuationPolicy } from '../src/continuation-policy.ts'
const mock = fileURLToPath(new URL('./continuation-agent.mjs', import.meta.url))
function fixture(mode = 'resume') {
  const dir = mkdtempSync(join(tmpdir(), 'acp-continuation-'))
  const capture = join(dir, 'calls.jsonl')
  const spec: AcpRunSpec = { command: process.execPath, args: [mock], cwd: dir, permission: 'read-only', readonlyRoles: 'trust-instructions',
    env: { CONT_MODE: mode, CONT_CAPTURE: capture, CONT_MEMORY: join(dir, 'remote-memory.txt') },
    initializeTimeoutMs: 5000, newSessionTimeoutMs: 5000, promptTimeoutMs: 5000, promptIdleTimeoutMs: 1000,
    disposeEofGraceMs: 50, disposeGraceMs: 100, disposeExitTimeoutMs: 5000, spawn: spawnSubprocess }
  const request = { externalReadonlyTask: true, parent: {} as Agent, signal: new AbortController().signal, prompt: [{ type: 'text' as const, text: 'memory-marker-4281' }], externalModel: { model: 'original', effort: 'medium' } }
  const calls = () => readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string })
  return { spec, request, calls }
}
it.each(['resume', 'load'])('reattaches via advertised session/%s in a new process and preserves memory, route, instruction-only receipt', async mode => {
  const f = fixture(mode)
  const first = await startAcpRun(f.request, f.spec)
  const receipt = (await first.result).modelReceipt!
  await first.dispose()
  expect(receipt.continuation?.state).toBeDefined()
  const second = await startAcpRun({ ...f.request, prompt: [{ type: 'text', text: 'recall' }], continuation: { childId: first.id, remoteSessionId: receipt.remoteSessionId!, state: receipt.continuation!.state! } }, { ...f.spec, permission: 'allow', promptTimeoutMs: 100 })
  try {
    const result = await second.result
    expect(second.id).toBe(first.id)
    expect(result.output).toEqual([{ type: 'text', text: 'memory-marker-4281' }])
    expect(result.modelReceipt).toMatchObject({ remoteSessionId: 'remote-memory', readonly: 'instruction-only', configured: { model: 'original', effort: 'medium' } })
    expect(result.modelReceipt?.evidence?.[0]?.source).toBe(`session/${mode}`)
    expect(result.modelReceipt?.actual).toBeUndefined()
  } finally { await second.dispose() }
  expect(f.calls().filter(c => c.method === 'session/new')).toHaveLength(1)
  expect(f.calls().filter(c => c.method === `session/${mode}`)).toHaveLength(1)
})
it.each(['unsupported', 'expired'])('rejects %s remote continuation without session/new or prompt fallback', async mode => {
  const f = fixture(mode)
  await expect(startAcpRun({ ...f.request, continuation: { childId: SessionId('retained'), remoteSessionId: 'remote-memory', state: continuationPolicy(f.spec) } }, f.spec)).rejects.toThrow()
  expect(f.calls().some(c => ['session/new', 'session/prompt'].includes(c.method))).toBe(false)
})
it('retains original permissions, timeout bounds and cleanup graces without persisting env or auth', () => {
  const f = fixture()
  const state = continuationPolicy({ ...f.spec, env: { SECRET: 'never-persist' }, authMethodId: 'not-persisted' })
  expect(state).not.toContain('never-persist'); expect(state).not.toContain('not-persisted')
  expect(restoreContinuationPolicy({ ...f.spec, permission: 'allow', promptTimeoutMs: 1 }, state)).toMatchObject({ permission: 'read-only', promptTimeoutMs: 1, promptIdleTimeoutMs: 1000, disposeGraceMs: 100 })
})

it.each(['reject', 'read-only', 'allow'] as const)('never raises current permission %s from a historical snapshot', permission => {
  const f = fixture()
  const restored = restoreContinuationPolicy({ ...f.spec, readonlyRoles: 'reject', permission }, continuationPolicy({ ...f.spec, readonlyTask: false, readonlyRoles: 'reject', permission: 'allow' }))
  expect(restored.permission).toBe(permission)
})
it('rejects a historical readonly task after readonlyRoles is revoked, before spawning', async () => {
  const f = fixture()
  const state = continuationPolicy({ ...f.spec, readonlyTask: true })
  const spawn = () => { throw new Error('must not spawn') }
  await expect(startAcpRun({ ...f.request, continuation: { childId: SessionId('readonly'), remoteSessionId: 'remote', state } }, { ...f.spec, readonlyRoles: 'reject', spawn })).rejects.toThrow(/current readonlyRoles/)
})
it('intersects all current timeout and cleanup bounds, including disabled watchdogs', () => {
  const f = fixture()
  const state = continuationPolicy({ ...f.spec, promptTimeoutMs: 0, promptIdleTimeoutMs: 0, disposeEofGraceMs: 1000, disposeGraceMs: 1000, disposeExitTimeoutMs: 8000 })
  expect(restoreContinuationPolicy({ ...f.spec, initializeTimeoutMs: 40, newSessionTimeoutMs: 50 }, state)).toMatchObject({ initializeTimeoutMs: 40, newSessionTimeoutMs: 50, promptTimeoutMs: 5000, promptIdleTimeoutMs: 1000, disposeEofGraceMs: 50, disposeGraceMs: 100, disposeExitTimeoutMs: 5000 })
})

it('drops trailing resume history and denies permissions until the new prompt is active', async () => {
  const f = fixture('gate')
  const first = await startAcpRun(f.request, f.spec)
  const receipt = (await first.result).modelReceipt!
  await first.dispose()
  const second = await startAcpRun({ ...f.request, externalModel: { model: 'other', effort: 'high' }, continuation: { childId: first.id, remoteSessionId: receipt.remoteSessionId!, state: receipt.continuation!.state! } }, f.spec)
  try { expect((await second.result).output).toEqual([{ type: 'text', text: 'memory-marker-4281' }]) } finally { await second.dispose() }
  const lines = readFileSync(f.spec.env!.CONT_CAPTURE!, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(lines.filter(line => line.permissionResponse?.id === 'early-permission').map(line => line.permissionResponse.result.outcome)).toEqual([{ outcome: 'cancelled' }, { outcome: 'cancelled' }])
})

it.each([
  { current: 'allow', historical: 'read-only', expected: 'read-only' },
  { current: 'read-only', historical: 'allow', expected: 'read-only' },
  { current: 'reject', historical: 'allow', expected: 'reject' },
  { current: 'allow', historical: 'reject', expected: 'reject' },
] as const)('intersects write-task policy $current with historical $historical', ({ current, historical, expected }) => {
  const f = fixture()
  const state = continuationPolicy({ ...f.spec, readonlyTask: false, permission: historical, writePermission: historical })
  expect(restoreContinuationPolicy({ ...f.spec, permission: 'read-only', writePermission: current }, state)).toMatchObject({ readonlyTask: false, permission: expected, writePermission: expected })
})

it.each([
  { current: 'allow', historical: 'read-only', expected: 'read-only' },
  { current: 'read-only', historical: 'allow', expected: 'read-only' },
  { current: 'allow', historical: 'allow', expected: 'allow' },
] as const)('reattached write task enforces $current / $historical over stdio', async ({ current, historical, expected }) => {
  const f = fixture()
  const request = { ...f.request, externalReadonlyTask: false }
  const spec = { ...f.spec, env: { ...f.spec.env, CONT_PERMISSION: 'execute' }, writePermission: historical }
  const first = await startAcpRun(request, spec)
  const receipt = (await first.result).modelReceipt!
  await first.dispose()
  const second = await startAcpRun({ ...request, continuation: { childId: first.id, remoteSessionId: receipt.remoteSessionId!, state: receipt.continuation!.state! } }, { ...spec, writePermission: current })
  try {
    const result = await second.result
    expect(result.stopReason).toBe('completed')
    expect(result.modelReceipt?.readonly).toBeUndefined()
    expect(result.modelReceipt?.permissionDenied).toEqual(expected === 'allow' ? undefined : { count: 1, kinds: ['execute'], policy: expected })
  } finally { await second.dispose() }
  const responses = readFileSync(f.spec.env.CONT_CAPTURE!, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.permissionResponse?.id === 'turn-permission')
  expect(responses.at(-1).permissionResponse.result.outcome).toEqual(expected === 'allow' ? { outcome: 'selected', optionId: 'once' } : { outcome: 'cancelled' })
})

it('uses task-level writer evidence rather than the provider-wide marker in old policy, and stays conservative without evidence', () => {
  const f = fixture()
  const old = continuationPolicy(f.spec)
  expect(restoreContinuationPolicy({ ...f.spec, readonlyTask: false, writePermission: 'allow' }, old)).toMatchObject({ readonlyTask: false, permission: 'read-only' })
  expect(restoreContinuationPolicy(f.spec, old)).toMatchObject({ readonlyTask: true, permission: 'read-only' })
  const knownReadonly = continuationPolicy({ ...f.spec, readonlyTask: true })
  expect(restoreContinuationPolicy({ ...f.spec, readonlyTask: false }, knownReadonly)).toMatchObject({ readonlyTask: true })
})

it('never ignores a stricter saved writePermission when restoring a writable task', () => {
  const f = fixture()
  const state = continuationPolicy({ ...f.spec, readonlyTask: false, permission: 'allow', writePermission: 'read-only' })
  expect(restoreContinuationPolicy({ ...f.spec, writePermission: 'allow' }, state).permission).toBe('read-only')
})
