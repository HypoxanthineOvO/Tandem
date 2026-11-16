import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inheritedRouting, template, type Model } from '../src/routing.ts'
import { createSettings } from '../src/settings.ts'

for (const provider of ['deepseek-official', 'deepseek', 'deepseek-account']) {
  test(`deepseek-only resolves every role from registered ${provider}`, () => {
    for (const entry of Object.values(template('deepseek-only', [{ provider, model: 'deepseek-flash' }]).roles)) {
      assert.equal(entry.kind, 'exact')
      if (entry.kind === 'exact') assert.deepEqual(entry.primary, { provider, model: 'deepseek-flash' })
    }
  })
}
test('mixed resolves Google and Codex aliases and prefers official DeepSeek when both exist', () => {
  const models = ['deepseek', 'deepseek-official', 'google', 'openai-codex', 'anthropic'].map(provider => ({ provider, model: 'registered' }))
  const roles = template('mixed', models).roles
  for (const [role, provider] of [['executor', 'deepseek-official'], ['consultant', 'google'], ['media', 'google'], ['reviewer', 'openai-codex'], ['writer', 'anthropic']] as const) {
    const entry = roles[role]
    assert.equal(entry.kind, 'exact')
    if (entry.kind === 'exact') assert.equal(entry.primary.provider, provider)
  }
})
function controller(models: Model[]) {
  let routing = inheritedRouting(), revision = 1
  const pool = { enabled: false, allowedModels: [] }
  const editor = {
    entries: () => [{ options: { id: 'agent-teams' } }],
    configuration: () => [{ entry: { options: { id: 'agent-teams' } }, inherited: { expertRouting: routing }, override: {} }, { entry: { options: { id: 'subagent-model-selection-settings' } }, inherited: pool, override: {} }],
    edit: async (_: any, change: any) => { routing = change({ expertRouting: routing }, {}).expertRouting },
  }
  const settings = { describe: () => [{ ns: 'subagent-model-selection-settings', revision, value: pool }], mutate: async (_: any, ops: any) => { for (const op of ops) (pool as any)[op.path[0]] = op.value; revision++ } }
  return createSettings({ llm: { listProviders: () => [...new Set(models.map(m => m.provider))].map(id => ({ id })), listModels: async (id: string) => models.filter(m => m.provider === id).map(m => ({ id: m.model })) }, get: (id: string) => id === 'settings' ? settings : editor }, { expertRouting: { get: () => routing } })
}
test('applying DeepSeek template with only OpenAI returns an unmatched inheritance notice', async () => {
  const settings = controller([{ provider: 'openai', model: 'gpt-6.1-sol' }])
  const result = await settings.applyTemplate({ ...await settings.read(), id: 'deepseek-only' })
  assert.equal(result.templateStatus.unmatchedRoles.length, 9)
  assert.match(result.templateStatus.message!, /Unmatched; keeping parent inheritance/)
  assert.ok(Object.values(result.routing.roles).every(entry => entry.kind === 'inherit-parent'))
})
