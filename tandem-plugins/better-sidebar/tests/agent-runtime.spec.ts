import { afterEach, describe, expect, it } from 'vitest'
import { attachLocale } from '../src/client/locales.ts'
import { fallbackTookOver, latestFallback, readAgentRuntime, runtimeModel, runtimeProvider, sameRuntimeRoute, type AgentRouteEvent } from '../src/client/agent-runtime.ts'

afterEach(() => { attachLocale(undefined) })
const event: AgentRouteEvent = { sessionId: 'child', at: 1, reasonCode: 'QUOTA_EXHAUSTED', previous: { provider: 'openai-codex', model: 'gpt-6-astra' }, actual: { provider: 'kimi-coding', model: 'k3.1-pro' } }
it('does not attribute mirrored child fallback to parent or policy selection to failure', () => {
  expect(latestFallback({ sessionId: 'parent', history: [event] })).toBeUndefined()
  expect(latestFallback({ sessionId: 'child', history: [event] })).toEqual(event)
  expect(latestFallback({ sessionId: 'child', history: [{ ...event, reasonCode: 'CPA_ACCOUNT_SELECTED' }] })).toBeUndefined()
})
it('reads all levels in bounded batches, discards foreign rows, marks omissions unavailable', async () => {
  const batches: string[][] = []
  const ids = Array.from({ length: 130 }, (_, i) => `agent-${i}`)
  const rows = await readAgentRuntime({ call: async (_channel, _method, payload) => {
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
it('shows CPA account without substituting another account or provider', () => {
  expect(runtimeProvider({ provider: 'anthropic', model: 'cpa2/claude-opus-5-5', account: 'cpa2', reasoningEffort: 'high' })).toBe('CPA · Claude · CPA2 · high')
  expect(runtimeProvider({ provider: 'cpa-claude', model: 'cpa4/claude-opus-5-5', account: 'cpa4', reasoningEffort: 'medium' })).toBe('CPA · Claude · CPA4 · medium')
  expect(fallbackTookOver({
    sessionId: 'cpa-ok',
    history: [],
    assigned: { provider: 'cpa-claude', model: 'claude-opus-5-5' },
    actual: { provider: 'cpa-claude', model: 'cpa4/claude-opus-5-5', account: 'cpa4' },
    execution: { phase: 'firstOutput', dispatched: true, actual: { provider: 'cpa-claude', model: 'cpa4/claude-opus-5-5', account: 'cpa4' } },
  })).toBe(false)
})

it.each([
  ['relay-a', 'gemini-4-argon-medium', 'Gemini 4 Argon', 'Relay A'],
  ['antigravity', 'gemini-4-argon', 'Gemini 4 Argon', 'AGY'],
  ['antigravity', 'gemini-4-argon-high', 'Gemini 4 Argon', 'AGY'],
  ['openai-codex', 'gpt-6.1-terra', 'GPT 6.1 Terra', 'ChatGPT · Codex'],
  ['cpa-codex', 'gpt-6.2-sol', 'GPT 6.2 Sol', 'CPA · Codex'],
  ['cpa-codex', 'gpt-6.2-astra', 'GPT 6.2 Astra', 'CPA · Codex'],
  ['kimi-coding', 'k3.1-pro', 'Kimi K3.1 Pro', 'Moonshot · Kimi Coding'],
  ['deepseek-official', 'deepseek-flash', 'DeepSeek Flash', 'DeepSeek Official'],
  ['deepseek-official', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 'DeepSeek Official'],
  ['custom', 'unknown_Model.v2', 'Unknown_Model.v2', 'Custom'],
  ['example-relay', 'deepseek-flash', 'DeepSeek Flash', 'Example Relay'],
])('formats %s/%s using the shared display rules', (provider, model, name, source) => {
  attachLocale({ getSnapshot: () => ({ active: 'en' }) })
  expect(runtimeModel({ provider, model })).toBe(name)
  expect(runtimeProvider({ provider, model })).toBe(source)
})

it('localizes official provider suffix by active UI locale', () => {
  attachLocale({ getSnapshot: () => ({ active: 'zh' }) })
  expect(runtimeProvider({ provider: 'deepseek-official', model: 'deepseek-v4.1-flash' })).toBe('DeepSeek 官方')
  expect(runtimeProvider({ provider: 'zai-coding-cn', model: 'glm-5.3' })).toBe('GLM 官方')
  attachLocale({ getSnapshot: () => ({ active: 'en' }) })
  expect(runtimeProvider({ provider: 'deepseek-official', model: 'deepseek-v4.1-flash' })).toBe('DeepSeek Official')
  expect(runtimeProvider({ provider: 'zai-coding-cn', model: 'glm-5.3' })).toBe('GLM Official')
})

it('keeps explicit CPA receipts and distinguishes source/model changes from account selection', () => {
  expect(runtimeProvider({ provider: 'claude-cpa', model: 'cpa5/claude-opus-5-5', account: 'cpa3', reasoningEffort: 'medium' })).toBe('CPA · Claude · CPA3 · medium')
  expect(sameRuntimeRoute({ provider: 'anthropic', model: 'claude-opus-5-5' }, { provider: 'anthropic', model: 'cpa4/claude-opus-5-5', account: 'cpa4' })).toBe(true)
  expect(sameRuntimeRoute({ provider: 'cpa-claude', model: 'claude-opus-5-5' }, { provider: 'cpa-claude', model: 'cpa4/claude-opus-5-5', account: 'cpa4' })).toBe(true)
  expect(sameRuntimeRoute({ provider: 'anthropic', model: 'claude-opus-5-5' }, { provider: 'claude-cpa', model: 'cpa4/claude-opus-5-5' })).toBe(false)
  expect(sameRuntimeRoute({ provider: 'openai-codex', model: 'gpt-6.1-sol' }, { provider: 'kimi-coding', model: 'k3.1-pro' })).toBe(false)
  expect(sameRuntimeRoute({ provider: 'relay-a', model: 'gemini-4-argon-low' }, { provider: 'relay-a', model: 'gemini-4-argon-high' })).toBe(false)
})

import { countRunningDescendants, type TasksAgentNode } from '../src/client/tasks-model.ts'
it('counts working descendants without treating a completed parent turn as team completion', () => {
  const agent = (id: string, parentId: string | undefined, state: TasksAgentNode['state']): TasksAgentNode => ({ id, parentId, state, kind: 'agent', label: id, current: false, depth: 0, activity: state === 'running' ? 'running' : 'inactive' })
  const counts = countRunningDescendants([agent('root', undefined, 'done'), agent('parent', 'root', 'done'), agent('child', 'parent', 'running'), agent('sibling', 'root', 'running')])
  expect(counts.get('root')).toBe(2); expect(counts.get('parent')).toBe(1); expect(counts.has('child')).toBe(false)
})

describe('route labels without catalog names', () => {
  it('reads unnamed ids, CPA account aliases and ACP providers as words', async () => {
    const { routeLabel, routeParts } = await import('../src/client/agent-runtime.ts')
    expect(routeLabel({ provider: 'openai-codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' })).toBe('ChatGPT · Codex · GPT 6.2 Sol · High')
    expect(routeLabel({ provider: 'agy-acp', model: 'gemini-4-hydrogen', reasoningEffort: 'medium' })).toBe('AGY · Gemini 4 Hydrogen · Medium')
    expect(routeLabel({ provider: 'anthropic', model: 'cpa3/claude-opus-5-5', reasoningEffort: 'medium' })).toBe('CPA · Claude · Opus 5.5 · Medium')
    expect(routeParts({ provider: 'anthropic', model: 'cpa3/claude-opus-5-5' }).account).toBe('cpa3')
    expect(routeLabel({ provider: 'example-relay', model: 'deepseek-flash' })).toBe('Example Relay · DeepSeek Flash')
  })
  it('prefers configured names from the catalog and drops the family word the provider states', async () => {
    const { routeLabel, routeNames } = await import('../src/client/agent-runtime.ts')
    routeNames.set([{ id: 'cpa-codex', name: 'CPA · Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' }] },
      { id: 'claude-cpa', name: 'CPA · Claude', models: [{ id: 'cpa2/claude-opus-5-5', name: 'Claude Opus 5.5 · CPA 2 · Pro' }] }])
    expect(routeLabel({ provider: 'cpa-codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' })).toBe('CPA · Codex · GPT 6.2 Sol · High')
    expect(routeLabel({ provider: 'claude-cpa', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'medium' })).toBe('CPA · Claude · Opus 5.5 · Medium')
    routeNames.set([{ id: 'anthropic', name: 'CPA · Claude', models: [{ id: 'cpa4/claude-opus-5-5', name: 'claude-opus-5-5 · CPA 4 · Pro' }] }])
    expect(routeLabel({ provider: 'anthropic', model: 'cpa4/claude-opus-5-5' })).toBe('CPA · Claude · Opus 5.5')
    routeNames.set([])
  })
  it('names a retired built-in provider that the live catalog no longer lists by its formal name', async () => {
    const { routeLabel, routeNames } = await import('../src/client/agent-runtime.ts')
    routeNames.set([{ id: 'cpa-codex', name: 'CPA · Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' }] }])
    expect(routeLabel({ provider: 'openai-codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' })).toBe('ChatGPT · Codex · GPT 6.2 Sol · High')
    routeNames.set([])
  })
  it('shows the effort a receipt without one ran at, from the catalog', async () => {
    const { routeLabel, routeNames } = await import('../src/client/agent-runtime.ts')
    const efforts = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }]
    routeNames.set([{ id: 'anthropic', name: 'CPA · Claude', models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { efforts } },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', reasoning: { efforts, defaultEffort: 'medium' } },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' }] }])
    // A delegated model override carries no effort: the request ran at the provider default.
    expect(routeLabel({ provider: 'anthropic', model: 'cpa5/claude-opus-5-5' })).toBe('CPA · Claude · Opus 5.5 · Default')
    expect(routeLabel({ provider: 'anthropic', model: 'cpa5/claude-sonnet-5-5' })).toBe('CPA · Claude · Sonnet 5.5 · Medium')
    expect(routeLabel({ provider: 'anthropic', model: 'cpa5/claude-opus-5-5', reasoningEffort: 'high' })).toBe('CPA · Claude · Opus 5.5 · High')
    expect(routeLabel({ provider: 'anthropic', model: 'claude-haiku-4-5' })).toBe('CPA · Claude · Haiku 4.5')
    expect(routeLabel({ provider: 'openai-codex', model: 'gpt-6.2-sol' })).toBe('ChatGPT · Codex · GPT 6.2 Sol')
    // Legacy pre-0.2.13 provider IDs resolve against 0.2.13 canonical catalog entries.
    routeNames.set([
      { id: 'cpa-codex', name: 'CPA · Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning: { efforts, defaultEffort: 'high' } }] },
      { id: 'cpa-claude', name: 'CPA · Claude', models: [
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { efforts, defaultEffort: 'medium' } },
        { id: 'cpa3/claude-opus-5-5', name: 'Claude Opus 5.5 · CPA 3 · Pro', reasoning: { efforts, defaultEffort: 'medium' } },
      ] },
      { id: 'cpa-claude-max', name: 'CPA · Claude Max', models: [
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { efforts, defaultEffort: 'high' } },
      ] },
    ])
    expect(routeLabel({ provider: 'cpa-codex', model: 'gpt-6.2-sol' })).toBe('CPA · Codex · GPT 6.2 Sol · High')
    expect(routeLabel({ provider: 'anthropic', model: 'cpa3/claude-opus-5-5' })).toBe('CPA · Claude · Opus 5.5 · Medium')
    expect(routeNames.account('anthropic', 'cpa3/claude-opus-5-5')).toBe('cpa3')
    expect(routeLabel({ provider: 'claude-cpa', model: 'cpa9/claude-opus-5-5' })).toBe('CPA · Claude · Opus 5.5 · Medium')
    expect(routeLabel({ provider: 'cpa-max', model: 'cpa1/claude-opus-5-5' })).toBe('CPA · Claude Max · Claude Opus 5.5 · High')
    routeNames.set([])
  })
})
