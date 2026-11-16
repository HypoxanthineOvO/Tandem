import { expect, it } from 'vitest'
import { latestFallback, readAgentRuntime, runtimeModel, runtimeProvider, sameRuntimeRoute, normalizeRuntime, type AgentRouteEvent } from '../src/client/agent-runtime.ts'
const event: AgentRouteEvent = { sessionId: 'child', at: 1, reasonCode: 'QUOTA_EXHAUSTED', previous: { provider: 'openai-codex', model: 'gpt-6-astra' }, actual: { provider: 'kimi-coding', model: 'k3.1-pro' } }
it('does not attribute mirrored child fallback to parent or policy selection to failure', () => {
  expect(latestFallback({ sessionId: 'parent', history: [event] })).toBeUndefined()
  expect(latestFallback({ sessionId: 'child', history: [event] })).toEqual(event)
  expect(latestFallback({ sessionId: 'child', history: [{ ...event, reasonCode: 'CPA_ACCOUNT_SELECTED' }] })).toBeUndefined()
})
it('reads all levels in bounded batches, discards foreign rows, marks omissions unavailable', async () => {
  const batches: string[][] = []
  const ids = Array.from({ length: 130 }, (_, i) => `agent-${i}`)
  const rows = await readAgentRuntime({ call: async (_channel, method, payload) => {
    if (method === 'agentTeams.runtime.read') return { ok: false }
    const { sessionIds } = payload as { sessionIds: string[] }; batches.push(sessionIds)
    return { ok: true, value: { sessions: [...sessionIds.slice(1).map(sessionId => ({ sessionId, history: [], assigned: event.previous, actual: event.actual })), { sessionId: 'foreign', history: [] }] } }
  } }, [...ids, ids[0]!])
  expect(batches.map(batch => batch.length)).toEqual([64, 64, 2])
  expect(rows['agent-129']?.actual).toEqual(event.actual)
  expect(rows['agent-129']?.assigned).toEqual(event.previous)
  expect(rows['agent-0']?.unavailable).toBe(true)
  expect(rows.foreign).toBeUndefined()
})
it('returns unavailable without retaining actual model after transport failures', async () => {
  const rows = await readAgentRuntime({ call: async () => { throw Error('disconnected') } }, ['child'])
  expect(rows.child).toEqual({ sessionId: 'child', history: [], unavailable: true })
})
it('shows an explicit account without substituting another account or provider', () => {
  expect(runtimeProvider({ provider: 'anthropic', model: 'claude-opus-5-5', account: 'pool-b', reasoningEffort: 'high' })).toBe('anthropic · pool-b · high')
})

it.each([
  ['anthropic', 'claude-opus-5-5'], ['deepseek-official', 'deepseek-flash'],
  ['custom', 'unknown_Model.v2'], ['custom', 'account-prefix/custom-model'],
])('preserves exact unknown or unannotated ids %s/%s', (provider, model) => {
  expect(runtimeModel({ provider, model })).toBe(model)
  expect(runtimeProvider({ provider, model })).toBe(provider)
})
it('keeps explicit account receipts and distinguishes source/model changes from account selection', () => {
  expect(runtimeProvider({ provider: 'anthropic', model: 'claude-opus-5-5', account: 'pool-c', reasoningEffort: 'medium' })).toBe('anthropic · pool-c · medium')
  expect(sameRuntimeRoute({ provider: 'anthropic', model: 'claude-opus-5-5' }, { provider: 'anthropic', model: 'claude-opus-5-5', account: 'pool-b' })).toBe(true)
  expect(sameRuntimeRoute({ provider: 'anthropic', model: 'claude-opus-5-5' }, { provider: 'anthropic', model: 'claude-sonnet-5-5' })).toBe(false)
  expect(sameRuntimeRoute({ provider: 'openai-codex', model: 'gpt-6.1-sol' }, { provider: 'kimi-coding', model: 'k3.1-pro' })).toBe(false)
  expect(sameRuntimeRoute({ provider: 'custom-source', model: 'gemini-4-argon-low' }, { provider: 'custom-source', model: 'gemini-4-argon-high' })).toBe(false)
})

import { countRunningDescendants, type TasksAgentNode } from '../src/client/tasks-model.ts'
it('counts working descendants without treating a completed parent turn as team completion', () => {
  const agent = (id: string, parentId: string | undefined, state: TasksAgentNode['state']): TasksAgentNode => ({ id, parentId, state, kind: 'agent', label: id, current: false, depth: 0, activity: state === 'running' ? 'running' : 'inactive' })
  const counts = countRunningDescendants([agent('root', undefined, 'done'), agent('parent', 'root', 'done'), agent('child', 'parent', 'running'), agent('sibling', 'root', 'running')])
  expect(counts.get('root')).toBe(2); expect(counts.get('parent')).toBe(1); expect(counts.has('child')).toBe(false)
})

const wire = { sessionId: 'child', actualState: 'observed', history: [], historyCount: 5, historyTruncated: true,
  assigned: { provider: 'a', model: 'assigned', effort: 'high' },
  actual: { logical: { provider: 'a', model: 'logical' }, dispatch: { provider: 'b', model: 'physical', effort: 'low' },
    display: { providerName: 'Source metadata', modelName: 'Model metadata', accountLabel: 'Account metadata' } } }
it('U01 prefers unified runtime and preserves metadata without manufacturing quota health', async () => {
  const methods: string[] = []
  const rows = await readAgentRuntime({ call: async (_, method) => {
    methods.push(method)
    return { ok: true, value: { version: 1, sessions: [wire], offset: 0, truncated: false, revision: '1' } }
  } }, ['child'])
  expect(methods).toEqual(['agentTeams.runtime.read'])
  expect(runtimeModel(rows.child!.actual!)).toBe('Model metadata')
  expect(runtimeProvider(rows.child!.actual!)).toBe('Source metadata · Account metadata · low')
  expect(rows.child!.historyCount).toBe(5)
  expect(rows.child!.assigned!.reasoningEffort).toBe('high')
})
it('U01 falls back when the new RPC throws and clears values when both disappear', async () => {
  const methods: string[] = []
  const rows = await readAgentRuntime({ call: async (_, method) => {
    methods.push(method)
    if (method === 'agentTeams.runtime.read') throw Error('unknown method')
    return { ok: true, value: { sessions: [{ sessionId: 'child', history: [], actual: event.actual }] } }
  } }, ['child'])
  expect(methods).toEqual(['agentTeams.runtime.read', 'vsp-providers.routeVisibility'])
  expect(rows.child!.actual).toEqual(event.actual)
  expect((await readAgentRuntime(undefined, ['child'])).child!.actual).toBeUndefined()
})
it('U02 normalizes host and native wire rows identically; not-requested never shows configured as actual', () => {
  expect(normalizeRuntime(wire)?.actual?.model).toBe('physical')
  const noRequest = normalizeRuntime({ ...wire, actualState: 'not-requested', configured: wire.assigned })!
  expect(noRequest.actual).toBeUndefined()
  expect(noRequest.configured?.model).toBe('assigned')
  const missing = normalizeRuntime({ ...wire, actualState: 'unavailable' })!
  expect(missing.unavailable).toBe(true)
  expect(missing.actual).toBeUndefined()
})
it('account-switch and admitted history never become model fallback evidence', () => {
  const row = normalizeRuntime({ ...wire, history: [
    { sessionId: 'child', kind: 'account-switch', phase: 'dispatched', at: 1,
      previous: { logical: event.previous }, logical: event.actual },
    { sessionId: 'child', kind: 'model-fallback', phase: 'admitted', at: 2,
      previous: { logical: event.previous }, logical: event.actual },
  ] })!
  expect(row.history).toHaveLength(1)
  expect(latestFallback(row)).toBeUndefined()
})

it('host projection is idempotent and compares logical identity rather than physical account aliases', () => {
  const original = normalizeRuntime(wire)!
  expect(normalizeRuntime(original)).toEqual(original)
  expect(sameRuntimeRoute({ provider: 'a', model: 'logical' }, original.actual!)).toBe(true)
})
