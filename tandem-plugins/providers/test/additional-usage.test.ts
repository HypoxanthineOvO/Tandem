import test from 'node:test';
import assert from 'node:assert/strict';
import { readAdditionalUsage } from '../src/additional-usage.js';
import { UsageError } from '../src/usage.js';

function reply(value: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
}

test('Kimi maps current rolling and monthly ratios without replacing missing values with zero', async () => {
  const usage = await readAdditionalUsage('kimi', 'fixture', reply({ usages: {
    limit_5h: { used_ratio: 0, reset_time: '2026-10-25T01:00:00Z' },
    limit_7d: { used_ratio: '0.25' }, limit_month_total: { used_ratio: 0.6 }, limit_month_code: { used_ratio: null },
  } }));
  assert.equal(usage.state, 'ready');
  assert.deepEqual(usage.windows, [
    { label: 'fiveHour', usedPercent: 0, resetsAt: Date.parse('2026-10-25T01:00:00Z') },
    { label: 'weekly', usedPercent: 25 }, { label: 'monthlyTotal', usedPercent: 60 },
  ]);
  assert.equal((await readAdditionalUsage('kimi', 'fixture', reply({ usages: { limit_5h: { used_ratio: '' }, limit_7d: { used_ratio: 4 } } }))).state, 'unavailable');
});

test('Kimi booster balance keeps its declared currency and fixed point scale', async () => {
  const payload = { boosterWallet: { balance: { type: 'BOOSTER', amountLeft: '125000000' }, monthlyUsed: { currency: 'CNY' } } };
  assert.deepEqual((await readAdditionalUsage('kimi', 'fixture', reply(payload))).balance, { value: 1.25, currency: 'CNY' });
  assert.equal((await readAdditionalUsage('kimi', 'fixture', reply({ boosterWallet: { balance: payload.boosterWallet.balance } }))).state, 'unavailable');
});

test('GLM supports current credit windows and preserves millisecond reset times', async () => {
  const usage = await readAdditionalUsage('glm', 'fixture', reply({ code: 200, success: true, data: { level: 'pro', limits: [
    { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1792871799157 },
    { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 47 },
    { type: 'TIME_LIMIT', percentage: 0 }, { type: 'UNRECOGNIZED_LIMIT', percentage: 70 },
  ] } }));
  assert.equal(usage.plan, 'pro');
  assert.deepEqual(usage.windows, [{ label: 'fiveHour', usedPercent: 1, resetsAt: 1792871799157 }, { label: 'weekly', usedPercent: 47 }, { label: 'monthlyTools', usedPercent: 0 }]);
});

test('GLM business rejection never presents a quota from a rejected response', async () => {
  const usage = await readAdditionalUsage('glm', 'fixture', reply({ code: 401, success: false, data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 0 }] } }));
  assert.equal(usage.state, 'unavailable'); assert.equal(usage.detail, 'usageRejected');
});

test('DeepSeek balance remains money, including zero and debt, independently of availability', async () => {
  for (const amount of ['0.00', '-0.25', '15.30']) {
    const usage = await readAdditionalUsage('deepseek', 'fixture', reply({ is_available: false, balance_infos: [{ currency: 'CNY', total_balance: amount }] }));
    assert.deepEqual(usage.balance, { value: Number(amount), currency: 'CNY' }); assert.deepEqual(usage.windows, []);
  }
  assert.equal((await readAdditionalUsage('deepseek', 'fixture', reply({ balance_infos: [{ currency: 'USD', total_balance: '' }] }))).state, 'unavailable');
});

test('MiniMax uses authoritative remaining percentages, not ambiguous historical counts', async () => {
  const usage = await readAdditionalUsage('minimax', 'sk-cp-fixture', reply({ base_resp: { status_code: 0 }, model_remains: [{
    model_name: 'general', start_time: 1792800000000, end_time: 1792818000000,
    current_interval_remaining_percent: 75, current_interval_usage_count: 0, current_interval_total_count: 5,
    current_weekly_remaining_percent: 80, weekly_end_time: 1793404800000,
  }] }), undefined, 'cn');
  assert.deepEqual(usage.windows, [{ label: 'fiveHour', usedPercent: 25, resetsAt: 1792818000000 }, { label: 'weekly', usedPercent: 20, resetsAt: 1793404800000 }]);
  assert.equal((await readAdditionalUsage('minimax', 'sk-cp-fixture', reply({ model_remains: [{ model_name: 'MiniMax-M*', current_interval_usage_count: 10, current_interval_total_count: 100 }] }), undefined, 'cn')).state, 'unavailable');
});

test('MiniMax unlimited and boosted quota are not rendered as ordinary percent-used windows', async () => {
  for (const extra of [{ current_weekly_status: 3 }, { weekly_boost_permille: 1500 }]) {
    const usage = await readAdditionalUsage('minimax', 'fixture', reply({ model_remains: [{ model_name: 'general', current_weekly_remaining_percent: 100, ...extra }] }), undefined, 'cn');
    assert.equal(usage.state, 'unavailable'); assert.equal(usage.detail, 'quotaWindowNotRepresentable');
  }
  const rejected = await readAdditionalUsage('minimax', 'fixture', reply({ base_resp: { status_code: 2062 } }), undefined, 'global');
  assert.equal(rejected.detail, 'subscriptionRequired');
});

test('selected official endpoint and authorization scheme are exact; no redirect or region probing', async () => {
  const cases = [
    ['kimi', undefined, 'api.kimi.com/coding/v1/usages', 'Bearer fixture'], ['kimi', 'global', 'api.kimi.ai/coding/v1/usages', 'Bearer fixture'],
    ['glm', 'cn', 'open.bigmodel.cn/api/monitor/usage/quota/limit', 'fixture'], ['glm', 'global', 'api.z.ai/api/monitor/usage/quota/limit', 'fixture'],
    ['deepseek', undefined, 'api.deepseek.com/user/balance', 'Bearer fixture'],
    ['minimax', 'cn', 'api.minimax.cn/v1/token_plan/remains', 'Bearer fixture'], ['minimax', 'global', 'api.minimax.io/v1/token_plan/remains', 'Bearer fixture'],
  ] as const;
  for (const [kind, region, endpoint, authorization] of cases) {
    let calls = 0;
    const request = (async (url, init) => {
      calls++; assert.equal(url, `https://${endpoint}`); assert.equal(init?.method, 'GET'); assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), authorization); assert.ok(init?.signal);
      return new Response('{}');
    }) as typeof fetch;
    await readAdditionalUsage(kind, 'fixture', request, undefined, region); assert.equal(calls, 1);
  }
});

test('unknown regions, blank credentials, and ordinary MiniMax keys make no quota request', async () => {
  const never = (async () => { assert.fail('Must not send credentials'); }) as typeof fetch;
  assert.equal((await readAdditionalUsage('minimax', 'fixture', never)).detail, 'regionRequired');
  assert.equal((await readAdditionalUsage('minimax', 'sk-api-fixture', never, undefined, 'cn')).detail, 'unsupportedKeyType');
  assert.equal((await readAdditionalUsage('glm', 'fixture', never, undefined, 'https://example.com')).detail, 'unsupportedRegion');
  assert.equal((await readAdditionalUsage('kimi', ' ', never)).detail, 'notConnected');
});

test('HTTP and malformed-body failures never expose raw account responses or fabricate usage', async () => {
  const denied = (async () => new Response('sensitive response content', { status: 403 })) as typeof fetch;
  await assert.rejects(readAdditionalUsage('glm', 'fixture', denied), error => error instanceof UsageError && error.status === 403 && !error.message.includes('sensitive'));
  const invalid = (async () => new Response('<html>sensitive account page</html>')) as typeof fetch;
  assert.equal((await readAdditionalUsage('kimi', 'fixture', invalid)).state, 'unavailable');
});

test('caller cancellation is combined with the request deadline', async () => {
  const controller = new AbortController(); controller.abort();
  const request = (async (_url, init) => { assert.equal(init?.signal?.aborted, true); throw init?.signal?.reason; }) as typeof fetch;
  await assert.rejects(readAdditionalUsage('kimi', 'fixture', request, controller.signal));
});
