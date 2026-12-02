import assert from 'node:assert/strict';
import test from 'node:test';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { routeFailureReason, sanitizeFailure, type PolicyRouteEvent } from '../src/route-events-contract.js';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';

const fiveHourQuota = {
  code: 'RATE_LIMIT',
  message: '429: {"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 2026-10-29 07:00:51 重置。"}',
};
const cpaRateLimit = {
  code: 'RATE_LIMIT',
  message: '429 {"type":"error","error":{"type":"rate_limit_error","message":"All credentials for model cpa1/claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account\'s rate limit. Please try again later.)"}}',
};
const glm = { provider: 'zai-coding-cn', model: 'glm-5.3' };
const groups = [
  { id: glm.provider, name: 'GLM', models: [{ id: glm.model, name: 'GLM 5.3' }] },
  { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: glm.model, name: 'GLM 5.3' }] },
  { id: 'anthropic', name: 'CPA', models: ['cpa1/claude-opus-5-5', 'cpa2/claude-opus-5-5'].map(id => ({ id, name: 'Claude Opus 5.5' })) },
];
const runtime: PolicyRuntime = {
  listProviders: () => groups,
  listModels: async id => groups.find(group => group.id === id)!.models,
  resolveModelInfo: async () => ({}),
  stream: () => { throw new Error('Unexpected model call'); },
};

test('recorded GLM five-hour exhaustion retains the raw diagnostic and classifies as quota', () => {
  const failure = sanitizeFailure(fiveHourQuota);
  assert.equal(routeFailureReason(failure), 'QUOTA_EXHAUSTED');
  assert.deepEqual(failure, fiveHourQuota);
  assert.equal(routeFailureReason({ code: '1308', status: 429, message: '已达到5小时的使用上限。' }), 'QUOTA_EXHAUSTED');
});

test('ordinary 429, CPA cooling down and an unconfirmed 1308 remain rate limits', () => {
  for (const failure of [
    { code: 'RATE_LIMIT', message: 'Too many requests' },
    cpaRateLimit,
    { code: 'RATE_LIMIT', message: '429: {"code":"1308","message":"请求过于频繁，请稍后重试"}' },
    { code: 'RATE_LIMIT', message: '429: {"code":"13080","message":"已达到 5 小时的使用上限。"}' },
    { code: 'RATE_LIMIT', message: '429: {"message":"已达到 5 小时的使用上限。"}' },
  ]) assert.equal(routeFailureReason(sanitizeFailure(failure)), 'RATE_LIMIT');
  assert.equal(routeFailureReason({ code: 'SERVER', status: 500, message: '{"code":"1308","message":"已达到 5 小时的使用上限。"}' }), 'PROVIDER_FAILURE');
});

test('GLM exhausted quota switches channel immediately without same-channel retry delays', async () => {
  const session = Session.create(SessionId('glm-quota-policy'));
  const receipts: PolicyRouteEvent[] = [], delays: number[] = [];
  const controller = createProviderPolicyController(runtime, {
    config: { channelFallbackProviders: ['example-alt-relay'] },
    onRoute: event => { receipts.push(event); },
    sleep: async ms => { delays.push(ms); },
  });
  const event = { agent: { session }, turn: 1, step: 1, signal: new AbortController().signal };
  const selected = await controller.request(event, async () => glm);
  async function* failure(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: fiveHourQuota } }; }
  for await (const _ of controller.stream({ ...selected, messages: [], sessionId: session.id } as GenerateOptions, failure)) { /* consume recorded failure */ }
  assert.deepEqual(await controller.requestError({ ...event, provider: glm.provider, failure: fiveHourQuota }, async () => undefined), { kind: 'retry' });
  const next = await controller.request(event, async () => glm);
  assert.equal(next.provider, 'example-alt-relay');
  assert.equal(next.model, glm.model);
  assert.equal(delays.reduce((total, delay) => total + delay, 0), 0);
  assert.equal(receipts.filter(receipt => receipt.kind === 'retry').length, 0);
  assert.equal(receipts.at(-1)!.kind, 'channel-fallback');
  assert.equal(receipts.at(-1)!.reasonCode, 'QUOTA_EXHAUSTED');
});

test('CPA ordinary 429 does not trigger quota-based card failover', async () => {
  const ordinaryRateLimit = { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' };
  const session = Session.create(SessionId('cpa-429-policy'));
  let failovers = 0;
  const receipts: PolicyRouteEvent[] = [];
  const controller = createProviderPolicyController(runtime, {
    config: { retry: { maxRetries: 0 }, cpaFailover: 'unavailable' },
    cpaModel: (_model, _id, options) => { if (options?.failedModel) failovers++; return options?.failedModel ? 'cpa2/claude-opus-5-5' : 'cpa1/claude-opus-5-5'; },
    onRoute: receipt => { receipts.push(receipt); },
  });
  const event = { agent: { session }, turn: 1, step: 1, signal: new AbortController().signal };
  const selected = await controller.request(event, async () => ({ provider: 'anthropic', model: 'claude-opus-5-5' }));
  async function* failure(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: ordinaryRateLimit } }; }
  for await (const _ of controller.stream({ ...selected, messages: [], sessionId: session.id } as GenerateOptions, failure)) { /* consume recorded failure */ }
  assert.equal(await controller.requestError({ ...event, provider: 'anthropic', failure: ordinaryRateLimit }, async () => undefined), undefined);
  assert.equal(failovers, 0);
  assert.equal(receipts.at(-1)!.reasonCode, 'RATE_LIMIT');
  assert.equal(receipts.at(-1)!.kind, 'stop');
});
