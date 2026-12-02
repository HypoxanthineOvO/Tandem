import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { isSameRoute, registerRouteEquivalence } from '../src/route-equivalence.js';

for (const provider of ['anthropic', 'claude-cpa']) {
  for (const account of [1, 2, 3, 4, 5, 6, 7, 8, 10, 42]) {
    test(`${provider} CPA${account} is equivalent to the bare model in both directions`, () => {
      const bare = { provider, model: 'claude-opus-5-5' };
      const physical = { provider, model: `cpa${account}/claude-opus-5-5` };
      assert.equal(isSameRoute(bare, physical), true);
      assert.equal(isSameRoute(physical, bare), true);
      assert.equal(isSameRoute(physical, { provider, model: 'cpa3/claude-opus-5-5' }), true);
    });
  }
}
test('different models/providers and unsupported account prefixes stay distinct', () => {
  const selected = { provider: 'anthropic', model: 'claude-opus-5-5' };
  for (const actual of [
    { provider: 'claude-cpa', model: 'cpa1/claude-opus-5-5' },
    { provider: 'anthropic', model: 'cpa1/claude-sonnet-5-5' },
    ...['cpa0/', 'cpa01/', 'CPA1/', 'x/cpa1/'].map(prefix => ({ provider: 'anthropic', model: `${prefix}claude-opus-5-5` })),
    { provider: 'example-alt-relay', model: 'k3.1-pro' },
  ]) assert.equal(isSameRoute(selected, actual), false);
  assert.equal(isSameRoute({ provider: 'openai-codex', model: 'gpt-6.1-sol' }, { provider: 'example-alt-relay', model: 'k3.1-pro' }), false);
  assert.equal(isSameRoute({ provider: 'other', model: 'model' }, { provider: 'other', model: 'cpa1/model' }), false);
  assert.equal(isSameRoute(selected, selected), true);
  assert.equal(isSameRoute({ provider: 'other', model: 'cpa1/model' }, { provider: 'other', model: 'cpa1/model' }), true);
});
test('old native host accepts the unused service and unload removes it', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin({ name: 'route-equivalence-test', apply: registerRouteEquivalence });
  try {
    await fiber;
    const service = ctx.get('subagentRouteEquivalence') as { isSameRoute: typeof isSameRoute } | undefined;
    assert.ok(service);
    assert.equal(service.isSameRoute({ provider: 'anthropic', model: 'claude-opus-5-5' }, { provider: 'anthropic', model: 'cpa1/claude-opus-5-5' }), true);
    await fiber.dispose();
    assert.equal(ctx.get('subagentRouteEquivalence'), undefined);
  } finally { await ctx.fiber.dispose(); }
});
