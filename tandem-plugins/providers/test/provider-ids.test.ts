import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalRouteFor, parseProviderIds } from '../src/provider-ids.js';
import { canonicalModelPreferences } from '../src/model-preferences.js';
import { createProviderPolicyController } from '../src/provider-policy.js';
import { ReasoningEffortId, type LlmCallConfig } from '@deepseek-ai/dsh-llm';

const old = 'example-codex-gateway', current = 'cpa-codex', aim = 'example-relay-gpt';
const model = 'gpt-6.1-sol';
const canonical = canonicalRouteFor(id => id === old ? current : id);
const target = (provider: string) => ({ provider, model });

test('only flat provider renames are admitted; cycles, chains and reserved names are invalid', () => {
  assert.deepEqual([...parseProviderIds({ [old]: current, anthropic: 'cpa-claude' })], [[old, current], ['anthropic', 'cpa-claude']]);
  for (const value of [{ a:'a' }, { a:'b', b:'a' }, { a:'b', b:'c' }, ['a'], { a:'prototype' }, { 'A':'b' }]) {
    assert.throws(() => parseProviderIds(value), /providerAliases/);
  }
});

test('remembered source and effort inherit the new provider id without touching starred model identities', () => {
  const key = (provider: string) => JSON.stringify([provider, model]);
  const original = {version:1 as const, starred:[model], sources:{ [model]:key(old) }, efforts:{ [key(old)]:'high', [key(current)]:'medium' }};
  const changed = canonicalModelPreferences(original, id => id === old ? current : id);
  assert.deepEqual(changed, { version:1, starred:[model], sources:{[model]:key(current)}, efforts:{[key(current)]:'medium'} });
  assert.equal(original.sources[model], key(old));
});

test('restored sticky and explicit fallback survive a rename without changing the model or intent', async () => {
  const high = ReasoningEffortId('high');
  const receipt = { version:1, sessionId:'session-a', requested:target(old), previous:target(old), actual:target(aim),
    reasonCode:'AUTH_UNAVAILABLE', at:1000, turn:1, step:1, attempt:1, kind:'channel-fallback' };
  const events = [
    {type:'model/selection',data:{ ...target(old), explicitProvider:true, intentDigest:'old-selection' }},
    {type:'plugin:vsp/policy-settings',data:{ routes:[target(aim)], allowFallback:false, allowChannelFallback:true }},
    {type:'plugin:vsp/model-route',data:receipt},
  ];
  const runtime = {
    listProviders: () => [current, aim].map(id => ({id,name:id})),
    listModels: async () => [{id:model,name:model}],
    resolveModelInfo: async () => ({reasoning:{efforts:[{id:high}]}}),
    async *stream() {},
  };
  const validated: string[] = [];
  const policy = createProviderPolicyController(runtime, {
    canonicalRoute: canonical, now:()=>1001, config:{primaryRecheckMs:60_000},
    validateRoutes: async (_agent,routes) => { validated.push(...routes.map(r=>r.provider)); },
  });
  const call: LlmCallConfig = { ...target(old), reasoningEffort:high };
  const result = await policy.request({agent:{session:{id:'session-a',ownEvents:()=>events}},turn:2,step:1,signal:new AbortController().signal},async()=>call);
  assert.equal(result.provider,aim);
  assert.equal(result.model,model);
  assert.ok(validated.every(p=>p!==old));
  const recorded = events[0]?.data;
  assert.ok(recorded && 'provider' in recorded);
  assert.equal(recorded.provider, old);
});
