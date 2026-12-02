import assert from 'node:assert/strict';
import test from 'node:test';
import { readVisibility, routeLabel, sourceLabel, changedRoute, durationLabel } from '../src/client/route-visibility-data.js';
import type { PolicyRouteEvent } from '../src/route-events-contract.js';
test('account and effort are shown from actual route; no hidden provider', () => {
  assert.equal(routeLabel({ provider: 'anthropic', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'high' }), 'Claude Opus 5.5 · CPA2 · high');
  assert.equal(routeLabel({ provider: 'openai-codex', model: 'gpt-6.1-sol' }), 'GPT 6.1 Sol · ChatGPT · Codex');
  assert.equal(routeLabel({ provider: 'example-alt-relay-responses', model: 'deepseek-v4.1' }), 'deepseek-v4.1 · example-alt-relay-responses');
});
test('route labels share Argon identity, identify example-relay and preserve account precedence', () => {
  assert.equal(routeLabel({ provider: 'example-relay', model: 'gemini-4-argon-medium', reasoningEffort: 'medium' }), 'Gemini 4 Argon · example-relay · medium');
  assert.equal(routeLabel({ provider: 'claude-cpa', model: 'cpa5/claude-opus-5-5' }), 'Claude Opus 5.5 · CPA5');
  assert.equal(routeLabel({ provider: 'anthropic', model: 'cpa1/claude-opus-5-5', account: 'cpa5' }), 'Claude Opus 5.5 · CPA5');
  assert.equal(routeLabel({ provider: 'custom', model: 'unknown_Model.v2' }), 'unknown_Model.v2 · custom');
});
test('actual route differs by model, provider or effort', () => {
  const value = { previous: { provider: 'a', model: 'same' }, actual: { provider: 'a', model: 'same' } } as PolicyRouteEvent;
  assert.equal(changedRoute(value), false);
  assert.equal(changedRoute({ ...value, actual: { provider: 'b', model: 'same' } }), true);
  assert.equal(changedRoute({ ...value, actual: { provider: 'a', model: 'same', reasoningEffort: 'high' } }), true);
});
test('automatic CPA card assignment is not a chat notice; real changes still are', async () => {
  const { timelineRoute } = await import('../src/client/route-visibility-data.js');
  const assign = { reasonCode: 'CPA_ACCOUNT_SELECTED', previous: { provider: 'anthropic', model: 'claude-opus-5-5', reasoningEffort: 'medium' }, actual: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'medium' } } as PolicyRouteEvent;
  assert.equal(timelineRoute(assign), false);
  assert.equal(timelineRoute({ ...assign, kind: 'account-switch' } as PolicyRouteEvent), true);
  assert.equal(timelineRoute({ ...assign, reasonCode: 'PROVIDER_FAILURE', actual: { provider: 'kimi-coding', model: 'k3.1-pro' } } as PolicyRouteEvent), true);
  assert.equal(timelineRoute({ ...assign, reasonCode: 'POLICY_REDIRECT', previous: { provider: 'example-alt-relay', model: 'gpt-6.1-sol' }, actual: { provider: 'openai-codex', model: 'gpt-6.1-sol' } } as PolicyRouteEvent), true);
});
test('the detail read accepts only its requested row and keeps configured separate from actual', async () => {
  const row = await readVisibility({ call: async (_channel, method, payload) => {
    assert.equal(method, 'vsp-providers.routeVisibility');
    assert.deepEqual(payload, { sessionIds: ['child'] });
    return { ok: true, value: { sessions: [{ sessionId: 'other', history: [] }, { sessionId: 'child', configured: { provider: 'devin', model: 'gpt' }, actual: { provider: 'openai-codex', model: 'gpt' }, history: [] }] } };
  } }, 'child');
  assert.equal(row.actual?.provider, 'openai-codex');
  assert.equal(row.configured?.provider, 'devin');
});
test('a failed detail read returns unavailable without route evidence', async () => {
  assert.deepEqual(await readVisibility({ call: async () => ({ ok: false }) }, 'missing'), { sessionId: 'missing', history: [], unavailable: true });
});
test('elapsed duration displays meaningful seconds and minutes', () => { assert.equal(durationLabel(-3), '0s'); assert.equal(durationLabel(129000), '2m 9s'); });

test('model names normalize known and unknown IDs without changing route records', () => { assert.equal(routeLabel({provider:'anthropic', model:'cpa2/claude-opus-5.5'}), 'Claude Opus 5.5 · CPA2'); assert.equal(routeLabel({provider:'devin', model:'google/gemini-4-argon'}), 'Gemini 4 Argon · Cognition · Devin'); assert.equal(routeLabel({provider:'openai-codex', model:'gpt-experimental-123'}), 'gpt-experimental-123 · ChatGPT · Codex'); });
test('provider labels use known public providers and preserve custom IDs', () => {
  for (const [id, expected] of [
    ['cpa-codex', 'CPA · Codex'],
    ['example-codex-gateway', 'example-codex-gateway'],
    ['cpa-claude', 'CPA · Claude'],
    ['claude-cpa', 'CPA · Claude'],
    ['cpa-claude-max', 'CPA · Claude Max'],
    ['cpa-max', 'CPA · Claude Max'],
    ['volcengine-token-plan', '火山方舟 · Token Plan'],
    ['dashscope-token-plan', '百炼 · Token Plan'],
    ['antigravity', 'Google · Antigravity'],
    ['agy-acp', 'Antigravity · ACP'],
  ] as const) {
    assert.equal(sourceLabel(id), expected);
  }
});
