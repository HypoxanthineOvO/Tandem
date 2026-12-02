import type {} from '@deepseek-ai/dsh-compaction-basic/src/types.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProviderPolicyController, planProviderPolicy, type PolicyRuntime } from '../src/provider-policy.js';
import { ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
const groups = [
  { id: 'devin', name: 'Devin', models: [{ id: 'gpt-6-1-sol', name: 'GPT 6.1 Sol' }, { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }, { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }, { id: 'swe-2', name: 'SWE 2' }] },
  { id: 'openai-codex', name: 'Codex', models: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol' }] },
  { id: 'anthropic', name: 'CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
  { id: 'kimi-coding', name: 'Kimi', models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }] },
  { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }, { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol' }, { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
];
const channelConfig = { channelFallbackProviders: ['example-alt-relay'] };
const domestic = { provider: 'kimi-coding', model: 'k3.1-pro' };
const gpt = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
const error: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', message: 'Exhausted' } } };
const success: StreamChunk = { type: 'finish', reason: { kind: 'stop' } };
async function* chunks(...items: StreamChunk[]) { yield* items; }
async function collect(source: AsyncIterable<StreamChunk>) { const result: StreamChunk[] = []; for await (const chunk of source) result.push(chunk); return result; }
function harness() {
  const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async provider => groups.find(group => group.id === provider)!.models, resolveModelInfo: async () => ({}), stream: () => { throw new Error('Unexpected nested stream'); } };
  const audits: unknown[] = [];
  const controller = createProviderPolicyController(runtime, { domesticFallback: () => domestic, config: { ...channelConfig, gpt: { other: [domestic] }, retry: { maxRetries: 2, fallbackOnTransient: true } }, onRoute: event => audits.push(event) });
  const agent = { session: { id: 'fixture-child-session' } };
  const signal = new AbortController().signal;
  const event = { agent, turn: 1, step: 0, signal };
  const request = (config: typeof gpt): GenerateOptions => ({ ...config, messages: [], signal, sessionId: agent.session.id as GenerateOptions['sessionId'] });
  return { controller, event, request, audits };
}
test('explicit GPT providers are retained, followed by configured Kimi fallback', () => {
  for (const provider of ['devin', 'example-alt-relay']) {
    const result = planProviderPolicy({ provider, model: provider === 'devin' ? 'gpt-6-1-sol' : 'gpt-6.1-sol' }, groups, domestic, { config: { ...channelConfig, gpt: { other: [domestic] } } });
    assert.deepEqual(result, [{ provider, model: provider === 'devin' ? 'gpt-6-1-sol' : 'gpt-6.1-sol' }, domestic, { provider: 'example-alt-relay', model: 'k3.1-pro' }]);
  }
});
test('explicit registered Claude provider stays selected without an automatic model fallback', () => {
  assert.deepEqual(planProviderPolicy({ provider: 'devin', model: 'claude-opus-5-5' }, groups, domestic, { config: channelConfig }), [{ provider: 'devin', model: 'claude-opus-5-5' }]);
});
test('Gemini and native SWE use Devin; GPT and Claude remain restricted', () => {
  assert.equal(planProviderPolicy({ provider: 'devin', model: 'gemini-4-argon' }, groups, domestic, { config: channelConfig })[0]?.provider, 'devin');
  assert.deepEqual(planProviderPolicy({ provider: 'devin', model: 'swe-2' }, groups, domestic, { config: channelConfig }), [{ provider: 'devin', model: 'swe-2' }, domestic, { provider: 'example-alt-relay', model: 'k3.1-pro' }]);
});
test('manual domestic example-alt-relay binding is preserved; automatic selection prefers official', () => {
  const manual = { provider: 'example-alt-relay', model: 'k3.1-pro' };
  assert.deepEqual(planProviderPolicy(manual, groups, domestic, { config: channelConfig }), [manual]);
  assert.deepEqual(planProviderPolicy(manual, groups, domestic, { config: channelConfig, session: { automaticDomestic: true } }), [domestic, manual]);
});
test('preparation retains explicit provider before request logs, preserving input immutability', async () => {
  const h = harness(); const input = Object.freeze({ provider: 'devin', model: 'gpt-6-1-sol' });
  assert.deepEqual(await h.controller.request(h.event, async () => input), input);
  assert.equal(input.provider, 'devin'); assert.equal(h.audits.length, 1);
});
test('failure returns native retry; following attempt admits domestic and final fallback, with truthful new headers', async () => {
  const h = harness();
  let current = await h.controller.request(h.event, async () => gpt);
  assert.deepEqual(await collect(h.controller.stream(h.request(current), () => chunks(error))), [error]);
  assert.deepEqual(await h.controller.requestError({ ...h.event, provider: current.provider }, async () => { throw new Error('Generic retry forbidden'); }), { kind: 'retry' });
  current = await h.controller.request(h.event, async () => gpt); assert.deepEqual(current, domestic);
  await collect(h.controller.stream(h.request(current), () => chunks(error)));
  assert.deepEqual(await h.controller.requestError({ ...h.event, provider: current.provider }, async () => undefined), { kind: 'retry' });
  current = await h.controller.request(h.event, async () => gpt); assert.deepEqual(current, { provider: 'example-alt-relay', model: 'k3.1-pro' });
  await collect(h.controller.stream(h.request(current), () => chunks(error)));
  assert.equal(await h.controller.requestError({ ...h.event, provider: current.provider }, async () => ({ kind: 'retry' })), undefined);
});
test('any emitted block, including reasoning and tools, prohibits replay', async () => {
  for (const blockType of ['text', 'reasoning', 'tool-call'] as const) {
    const h = harness(); await h.controller.request(h.event, async () => gpt);
    const delta: StreamChunk = blockType === 'tool-call' ? { type: 'tool-call-delta', index: 0, id: 'call' as never, name: 'read', argumentsDelta: '{}' } : { type: blockType === 'text' ? 'text-delta' : 'reasoning-delta', index: 0, text: 'output' };
    await collect(h.controller.stream(h.request(gpt), () => chunks({ type: 'block-start', index: 0, blockType }, delta, error)));
    assert.equal(await h.controller.requestError({ ...h.event, provider: gpt.provider }, async () => ({ kind: 'retry' })), undefined);
  }
});
test('aborted and malformed streams do not trigger model replay', async () => {
  const h = harness(); await h.controller.request(h.event, async () => gpt);
  await collect(h.controller.stream(h.request(gpt), () => chunks()));
  assert.equal(await h.controller.requestError({ ...h.event, provider: gpt.provider }, async () => ({ kind: 'retry' })), undefined);
});
test('separate sessions are isolated while the next step stays sticky after fallback', async () => {
  const h = harness(); await h.controller.request(h.event, async () => gpt);
  await collect(h.controller.stream(h.request(gpt), () => chunks(error)));
  await h.controller.requestError({ ...h.event, provider: gpt.provider }, async () => undefined);
  await h.controller.request(h.event, async () => gpt);
  assert.deepEqual(await h.controller.request({ ...h.event, agent: { session: { id: 'another-child' } } }, async () => gpt), gpt);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 1 }, async () => gpt), domestic);
});
test('one shot auxiliary requests reject forbidden routes instead of hiding different metadata', async () => {
  const h = harness();
  const result = await collect(h.controller.stream({ provider: 'unregistered', model: 'gpt-6-1-sol', messages: [] }, () => { throw new Error('Forbidden dispatch'); }));
  assert.equal(result[0]?.type, 'finish');
  assert.deepEqual(await collect(h.controller.stream({ ...gpt, messages: [] }, () => chunks(success))), [success]);
});

test('CPA account pin is selected before native preparation and remains visible in config', async () => {
  const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async provider => groups.find(group => group.id === provider)!.models, resolveModelInfo: async () => ({}), stream: () => chunks(success) };
  const seen: string[] = [];
  const controller = createProviderPolicyController(runtime, { domesticFallback: () => domestic, cpaModel: (model, session) => { seen.push(session); return `cpa2/${model.replace(/^cpa[12]\//, '')}`; } });
  const event = { agent: { session: { id: 'sticky-cpa-session' } }, turn: 1, step: 0, signal: new AbortController().signal };
  const config = await controller.request(event, async () => ({ provider: 'anthropic', model: 'claude-opus-5-5' }));
  assert.deepEqual(config, { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' });
  assert.deepEqual(seen, ['sticky-cpa-session']);
});

test('unavailable sticky CPA account stops without changing models', async () => {
  const resolved: string[] = [];
  const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async provider => groups.find(group => group.id === provider)!.models, resolveModelInfo: async (provider, model) => { resolved.push(`${provider}/${model}`); return {}; }, stream: () => chunks(success) };
  const controller = createProviderPolicyController(runtime, { domesticFallback: () => domestic, cpaModel: async () => undefined });
  const event = { agent: { session: { id: 'exhausted-sticky-cpa' } }, turn: 1, step: 0, signal: new AbortController().signal };
  await assert.rejects(controller.request(event, async () => ({ provider: 'anthropic', model: 'claude-opus-5-5' })), /CPA account is unavailable/);
  assert.deepEqual(resolved, []);
});

test('auxiliary pinned CPA2 keeps its exact advertised route; wrong CPA1 and plain aliases cannot bypass scheduling', async () => {
  const prefixedGroups = groups.map(group => group.id !== 'anthropic' ? group : { ...group, models: [...group.models, { id: 'cpa1/claude-opus-5-5', name: 'Claude Opus 5.5' }, { id: 'cpa2/claude-opus-5-5', name: 'Claude Opus 5.5' }] });
  const runtime: PolicyRuntime = { listProviders: () => prefixedGroups, listModels: async provider => prefixedGroups.find(group => group.id === provider)!.models, resolveModelInfo: async () => ({}), stream: () => chunks(success) };
  const controller = createProviderPolicyController(runtime, { domesticFallback: () => domestic, cpaModel: model => `cpa2/${model.replace(/^cpa[12]\//, '')}` });
  for (const model of ['cpa1/claude-opus-5-5', 'claude-opus-5-5']) {
    const result = await collect(controller.stream({ provider: 'anthropic', model, messages: [] }, () => { throw new Error('Wrong CPA must not dispatch'); }));
    assert.ok(result[0]?.type === 'finish' && result[0].reason.kind === 'error');
  }
  assert.deepEqual(await collect(controller.stream({ provider: 'anthropic', model: 'cpa2/claude-opus-5-5', messages: [] }, () => chunks(success))), [success]);
});

test('DeepSeek official Messages provider is primary before example-alt-relay for matching model', () => {
  const available = [
    { id: 'deepseek-official', name: 'DeepSeek official', models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }] },
    { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash 1017' }] },
  ];
  for (const provider of ['deepseek-official', 'example-alt-relay']) assert.deepEqual(planProviderPolicy({ provider, model: 'deepseek-flash', reasoningEffort: 'high' }, available, undefined, { config: channelConfig, session: { automaticDomestic: true } }), [
    { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    { provider: 'example-alt-relay', model: 'deepseek-flash' },
  ]);
});


test('an explicit Antigravity Gemini selection remains on its own channel', () => {
  const candidates = [{ id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash' }] }, { id: 'devin', name: 'Devin', models: [{ id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash' }] }];
  assert.equal(planProviderPolicy({ provider: 'antigravity', model: 'gemini-3.8-flash-high' }, candidates)[0]?.provider, 'antigravity');
  assert.equal(planProviderPolicy({ provider: 'devin', model: 'gemini-3.8-flash-high' }, candidates)[0]?.provider, 'devin');
});


test('configured Kimi fallback keeps example-alt-relay when the official channel is also advertised', () => {
  const relay = { provider: 'example-alt-relay', model: 'k3.1-pro' };
  assert.deepEqual(planProviderPolicy(gpt, groups, undefined, { config: { gpt: { other: [relay] } } }), [gpt, relay]);
});

test('configured official GLM fallback retains same-model relay after it', () => {
  const available = [...groups.filter(group => group.id !== 'example-alt-relay'),
    { id: 'zai-coding-cn', name: 'GLM official', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] },
    { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] }];
  const glm = { provider: 'zai-coding-cn', model: 'glm-5.3' };
  assert.deepEqual(planProviderPolicy(gpt, available, undefined, { config: { ...channelConfig, gpt: { other: [glm] } } }), [gpt, glm, { provider: 'example-alt-relay', model: 'glm-5.3' }]);
});

for (const failed of [false, true]) test(`compaction isolates same-session main admission (${failed ? 'overflow failed' : 'pre-step'})`, async () => {
  const h = harness();
  await h.controller.request(h.event, async () => gpt);
  if (failed) await collect(h.controller.stream(h.request(gpt), () => chunks({ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' } } })));
  const auxiliary = { ...h.request(domestic), purpose: 'compaction' as const };
  assert.deepEqual(await collect(h.controller.stream(auxiliary, () => chunks(success))), [success]);
  // A successful auxiliary stream must neither delete nor redirect the main admission.
  const mismatch = await collect(h.controller.stream(h.request(domestic), () => { throw new Error('Must reject changed main route'); }));
  assert.ok(mismatch[0]?.type === 'finish' && mismatch[0].reason.kind === 'error' && mismatch[0].reason.failure.code === 'PROVIDER_POLICY_MISMATCH');
  assert.deepEqual(await collect(h.controller.stream(h.request(gpt), () => chunks(success))), [success]);
});

test('the three explicit compaction routes are admitted without substitution when catalogued', async () => {
  const targets = [
    { provider: 'deepseek-official', model: 'deepseek-flash' },
    { provider: 'minimax-cn', model: 'MiniMax-M3.1-Flash' },
    { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-flash' },
  ];
  const available = targets.map(target => ({ id: target.provider, name: target.provider, models: [{ id: target.model, name: target.model }] }));
  const runtime: PolicyRuntime = { listProviders: () => available, listModels: async provider => available.find(group => group.id === provider)!.models, resolveModelInfo: async () => ({}), stream: () => chunks(success) };
  const controller = createProviderPolicyController(runtime, {});
  for (const target of targets) {
    assert.deepEqual(planProviderPolicy(target, available, undefined)[0], target);
    assert.deepEqual(await collect(controller.stream({ ...target, purpose: 'compaction', messages: [] }, () => chunks(success))), [success]);
  }
});

test('CPA effort admission falls back to next route on transient listModels failure while cancellation still aborts', async () => {
  const cpaGroups = [
    { id: 'cpa-claude', name: 'CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }, { id: 'cpa1/claude-opus-5-5', name: 'Claude Opus 5.5' }] },
    { id: 'kimi-coding', name: 'Kimi', models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }] },
  ];
  let listCalls = 0;
  let cpaCalls = 0;
  let failureMode: 'transient' | 'abort-error' | 'signal-abort' = 'transient';
  const abortController = new AbortController();
  const runtime: PolicyRuntime = {
    listProviders: () => cpaGroups,
    listModels: async provider => {
      if (provider === 'cpa-claude') {
        listCalls += 1;
        // First call populates the 30s planning catalog cache; subsequent calls occur inside effort admission.
        if (listCalls >= 2) {
          if (failureMode === 'transient') throw Object.assign(new Error('CPA gateway 502'), { code: 'ECONNRESET', status: 502 });
          if (failureMode === 'abort-error') throw new DOMException('Request aborted', 'AbortError');
          abortController.abort(new DOMException('Caller cancelled', 'AbortError'));
          throw new Error('aborted transport');
        }
      }
      return cpaGroups.find(group => group.id === provider)?.models ?? [];
    },
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium' }] } }),
    stream: () => chunks(success),
  };
  const receipts: Array<{ reasonCode: string; kind?: string; actual: { provider: string; model: string }; failure?: { code: string } }> = [];
  const controller = createProviderPolicyController(runtime, {
    sessionPolicy: () => ({ routes: [domestic] }),
    cpaModel: async () => { cpaCalls += 1; return 'cpa1/claude-opus-5-5'; },
    onRoute: event => { receipts.push(event); },
  });

  // 1. Transient listModels failure during effort admission falls back cleanly to Kimi.
  const event1 = { agent: { session: { id: 'cpa-catalog-fallback' } }, turn: 1, step: 1, signal: new AbortController().signal };
  const admitted = await controller.request(event1, async () => ({ provider: 'cpa-claude', model: 'claude-opus-5-5', reasoningEffort: ReasoningEffortId('medium') }));
  assert.deepEqual(admitted, domestic);
  assert.equal(cpaCalls, 0);
  assert.equal(receipts.at(-1)?.reasonCode, 'CPA_UNAVAILABLE');
  assert.equal(receipts.at(-1)?.kind, 'model-fallback');
  assert.equal(receipts.at(-1)?.actual.provider, domestic.provider);
  assert.equal(receipts.at(-1)?.failure?.code, 'ECONNRESET');

  // 2. AbortError from listModels must abort strictly without falling back.
  failureMode = 'abort-error';
  const event2 = { agent: { session: { id: 'cpa-catalog-abort-error' } }, turn: 1, step: 1, signal: new AbortController().signal };
  await assert.rejects(
    controller.request(event2, async () => ({ provider: 'cpa-claude', model: 'claude-opus-5-5', reasoningEffort: ReasoningEffortId('medium') })),
    { name: 'AbortError' },
  );

  // 3. Caller signal cancellation during listModels must abort strictly without falling back.
  failureMode = 'signal-abort';
  const event3 = { agent: { session: { id: 'cpa-catalog-signal-abort' } }, turn: 1, step: 1, signal: abortController.signal };
  await assert.rejects(
    controller.request(event3, async () => ({ provider: 'cpa-claude', model: 'claude-opus-5-5', reasoningEffort: ReasoningEffortId('medium') })),
    { name: 'AbortError' },
  );
  assert.equal(receipts.length, 1);
});

test('official Anthropic serves a single-key profile without a configured CPA pool', async () => {
  const route = { provider: 'anthropic', model: 'claude-sonnet-4-6' };
  const runtime = {
    listProviders: () => [{ id: route.provider, name: 'Anthropic' }],
    listModels: async () => [{ id: route.model, name: 'Claude' }],
    resolveModelInfo: async () => ({}),
    stream: async function* () {},
  };
  const controller = createProviderPolicyController(runtime, {
    isCpaPool: () => false,
    cpaModel: () => assert.fail('CPA scheduler must be opt-in'),
  });
  const session = { id: 'sample', ownEvents: () => [] };
  const event = { agent: { session }, turn: 1, step: 1, signal: new AbortController().signal };
  assert.deepEqual(await controller.request(event, async () => route), route);
});
