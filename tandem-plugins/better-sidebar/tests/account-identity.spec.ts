// Account membership comes from structured receipts, never from a numeric CPA pattern; display names drop namespaces either way.
import { expect, it } from 'vitest'
import { accountIdentity, isCpaRoute } from '../src/client/account-identity.ts'
import { readAgentRuntime, runtimeModel, runtimeProvider, sameRuntimeRoute, type AgentRoute, type AgentRuntime } from '../src/client/agent-runtime.ts'

it.each([1, 5, 9, 12])('formats every account in a %i-account runtime inventory', async count => {
  const sessions: AgentRuntime[] = Array.from({ length: count }, (_, i) => {
    const account = `cpa${i + 1}`
    return { sessionId: `agent-${i}`, history: [],
      assigned: { provider: 'claude-cpa', model: `${account}/claude-opus-5-5` },
      actual: { provider: 'anthropic', model: `${account}/claude-opus-5-5`, account },
      configured: { provider: 'anthropic', model: 'claude-opus-5-5' } }
  })
  const original = structuredClone(sessions)
  const rows = await readAgentRuntime({ call: async () => ({ ok: true, value: { sessions } }) }, sessions.map(row => row.sessionId))
  for (const source of sessions) {
    const row = rows[source.sessionId]!
    const account = source.actual!.account!
    expect(runtimeModel(row.actual!)).toBe('Claude Opus 5.5')
    expect(runtimeModel(row.assigned!)).toBe('Claude Opus 5.5')
    expect(runtimeProvider(row.actual!)).toBe(`CPA · Claude · ${account.toUpperCase()}`)
    expect(runtimeProvider(row.assigned!)).toBe(`CPA · Claude · ${account.toUpperCase()}`)
    expect(sameRuntimeRoute(row.configured!, row.actual!)).toBe(true)
    expect(sameRuntimeRoute(row.actual!, { provider: 'anthropic', model: 'claude-sonnet-5-5' })).toBe(false)
    expect(row.configured!.account).toBeUndefined()
  }
  expect(sessions).toEqual(original)
})

it.each(['cpa6', 'cpa7', 'cpa12', 'team-pro.eu+west'])('uses the explicit opaque account %s without a naming convention', account => {
  for (const provider of ['anthropic', 'claude-cpa', 'cpa-claude', 'cpa-claude-max', 'cpa-max']) {
    const expectedPrefix = provider === 'cpa-claude-max' || provider === 'cpa-max' ? 'CPA · Claude Max' : 'CPA · Claude'
    const route = { provider, model: `${account.toUpperCase()}/future-model.v2`, account, reasoningEffort: 'high' }
    expect(isCpaRoute(route)).toBe(true)
    expect(runtimeModel(route)).toBe('Future Model.v2')
    expect(runtimeProvider(route)).toBe(`${expectedPrefix} · ${account.toUpperCase()} · high`)
    expect(sameRuntimeRoute(route, { provider, model: 'future-model.v2' })).toBe(true)
  }
})

it('recognizes only complete account names observed in this read and keeps explicit receipts authoritative', () => {
  const accounts = ['cpa1', 'team.pro+west']
  expect(accountIdentity.parseRoute({ provider: 'anthropic', model: 'CPA1/model' }, accounts)).toEqual({ model: 'model', account: 'cpa1' })
  expect(accountIdentity.parseRoute({ provider: 'cpa-claude', model: 'CPA1/model' }, accounts)).toEqual({ model: 'model', account: 'cpa1' })
  expect(accountIdentity.parseRoute({ provider: 'cpa-claude-max', model: 'team.pro+west/model' }, accounts)).toEqual({ model: 'model', account: 'team.pro+west' })
  expect(accountIdentity.parseRoute({ provider: 'anthropic', model: 'team.pro+west/model' }, accounts).model).toBe('model')
  for (const model of ['cpa12/model', 'teamXpro+west/model', 'cpa1/']) {
    expect(accountIdentity.parseRoute({ provider: 'anthropic', model }, accounts)).toEqual({ model, account: undefined })
  }
  const conflict = { provider: 'anthropic', model: 'cpa12/model', account: 'cpa7' }
  expect(runtimeProvider(conflict)).toBe('CPA · Claude · CPA7')
  expect(runtimeModel(conflict)).toBe('Model')
})

it('uses own routing history account receipts but ignores foreign sessions and stale polls', async () => {
  const actual = { provider: 'anthropic', model: 'cpa12/future-model' }
  const history = [{ sessionId: 'child', at: 1, reasonCode: 'CPA_ACCOUNT_SELECTED', previous: actual,
    actual: { ...actual, account: 'cpa12' } }]
  const read = (sessions: AgentRuntime[]) => readAgentRuntime({ call: async () => ({ ok: true, value: { sessions } }) }, ['child'])
  const rows = await read([{ sessionId: 'child', actual, history }])
  expect(runtimeModel(rows.child!.actual!)).toBe('Future Model')
  expect(rows.child!.history[0]!.previous.account).toBe('cpa12')
  const foreign = await read([{ sessionId: 'child', actual, history: history.map(event => ({ ...event, sessionId: 'foreign' })) },
    { sessionId: 'foreign', actual: { ...actual, account: 'cpa12' }, history: [] }])
  expect(foreign.child!.actual!.account).toBeUndefined()
  expect(runtimeModel(foreign.child!.actual!)).toBe('Future Model')
  const next = await read([{ sessionId: 'child', actual, history: [] }])
  expect(next.child!.actual!.account).toBeUndefined()
})

it('formats ordinary provider labels without interpreting unobserved CPA-looking namespaces', async () => {
  const ordinary: AgentRoute = { provider: 'custom', model: 'cpa12/future-model' }
  const rows = await readAgentRuntime({ call: async () => ({ ok: true, value: { sessions: [{ sessionId: 'child', actual: ordinary, history: [] }] } }) }, ['child'])
  expect(runtimeProvider(rows.child!.actual!)).toBe('Custom')
  expect(runtimeModel(ordinary)).toBe('Future Model')
  expect(sameRuntimeRoute(ordinary, { ...ordinary, model: 'future-model' })).toBe(false)
  expect(accountIdentity.parseRoute({ ...ordinary, account: 'cpa12' }, ['cpa12']).model).toBe(ordinary.model)
  const unknown = { provider: 'anthropic', model: 'cpa12/future-model' }
  expect(runtimeModel(unknown)).toBe('Future Model')
  expect(runtimeProvider(unknown)).toBe('CPA · Claude')
  expect(sameRuntimeRoute(unknown, { ...unknown, model: 'future-model' })).toBe(false)
})
