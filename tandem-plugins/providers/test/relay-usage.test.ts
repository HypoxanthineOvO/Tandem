import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readRelayUsage } from '../src/relay-usage.js';
import { UsageError } from '../src/usage.js';
const relay = { baseUrl: 'https://relay.example.invalid' };

function fake(data: Record<string, unknown>, status: Record<string, unknown> = { quota_per_unit: 500000, quota_display_type: 'USD' }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ success: true, data: String(url).endsWith('/api/status') ? status : data });
  }) as typeof fetch;
  return { calls, request };
}
test('management balance is converted once; explicit multiplier applies to equivalent quota', async () => {
  const f = fake({ quota: 100000000, used_quota: 1250000, request_count: 7 });
  const value = await readRelayUsage('FAKE-KEY-INFERENCE', 'FAKE-KEY-MANAGEMENT', { billingMultiplier: 0.5, initialBalanceUSD: 200 }, relay, f.request);
  assert.deepEqual(value.balance, { value: 200, currency: 'USD' });
  assert.deepEqual(value.billing, { multiplier: 0.5, initialBalanceUSD: 200, equivalentBalanceUSD: 400, usedUSD: 2.5, scope: 'account' });
  assert.deepEqual(f.calls.map(x => x.url), ['https://relay.example.invalid/api/status', 'https://relay.example.invalid/api/user/self']);
  assert.equal(new Headers(f.calls[0]!.init!.headers).get('authorization'), null);
  assert.equal(new Headers(f.calls[1]!.init!.headers).get('authorization'), 'Bearer FAKE-KEY-MANAGEMENT');
  assert.ok(f.calls.every(x => x.init?.redirect === 'error'));
  assert.doesNotMatch(JSON.stringify(value), /secret/);
});
test('model-key quota is explicitly scoped to the key and never replaced with manual 200', async () => {
  const f = fake({ unlimited_quota: false, total_available: 2500000, total_used: 500000 });
  const value = await readRelayUsage('FAKE-KEY-INFERENCE', undefined, { initialBalanceUSD: 200 }, relay, f.request);
  assert.equal(value.balance?.value, 5); assert.equal(value.billing?.scope, 'token');
  assert.equal(value.billing?.equivalentBalanceUSD, undefined); assert.equal(value.billing?.multiplier, undefined); assert.equal(value.billing?.usedUSD, 1);
  assert.equal(f.calls[1]!.url, 'https://relay.example.invalid/api/usage/token/');
});
test('unlimited or missing key quota does not become a zero or invented balance', async () => {
  const f = fake({ unlimited_quota: true, total_available: 0, total_used: 1500000 });
  const value = await readRelayUsage('key', undefined, {}, relay, f.request);
  assert.equal(value.balance, undefined); assert.equal(value.billing?.equivalentBalanceUSD, undefined);
  assert.equal(value.billing?.usedUSD, 3);
});
test('expired management credentials, unknown units and oversized upstream bodies fail visibly', async () => {
  const f = fake({}, { quota_per_unit: 500000, quota_display_type: 'UNKNOWN' });
  await assert.rejects(readRelayUsage('key', undefined, {}, relay, f.request), /relayCurrencyUnsupported/);
  const denied = (async () => new Response(null, { status: 401 })) as typeof fetch;
  await assert.rejects(readRelayUsage('key', 'expired', {}, relay, denied), (e: unknown) => e instanceof UsageError && e.status === 401);
  const big = (async () => new Response(' '.repeat(65537))) as typeof fetch;
  await assert.rejects(readRelayUsage('key', undefined, {}, relay, big), /usageNotReported/);
});


test('manual balance baseline subtracts only later actual billed usage, without multiplying the charge again', async () => {
  const f = fake({ unlimited_quota: true, total_used: 1000000 });
  const value = await readRelayUsage('key', undefined, { initialBalanceUSD: 200, billingMultiplier: 0.5, billingBaselineUsedUSD: 1, billingKeyFingerprint: createHash('sha256').update('key').digest('hex') }, relay, f.request);
  assert.equal(value.balance, undefined);
  assert.equal(value.billing?.estimatedBalanceUSD, 199);
  assert.equal(value.billing?.estimatedEquivalentUSD, 398);
  const reset = await readRelayUsage('key', undefined, { initialBalanceUSD: 200, billingBaselineUsedUSD: 3, billingKeyFingerprint: createHash('sha256').update('key').digest('hex') }, relay, f.request);
  assert.equal(reset.billing?.estimatedBalanceUSD, undefined);
});


test('a rotated model key cannot reuse another key billing baseline even with higher cumulative use', async () => {
  const f = fake({ unlimited_quota: true, total_used: 50000000 });
  const value = await readRelayUsage('new-key', undefined, { initialBalanceUSD: 200, billingBaselineUsedUSD: 1.5, billingKeyFingerprint: createHash('sha256').update('old-key').digest('hex') }, relay, f.request);
  assert.equal(value.billing?.estimatedBalanceUSD, undefined);
  assert.equal(value.billing?.usedUSD, 100);
});

test('a custom account endpoint uses configured fields and fixed currency with one authenticated GET', async () => {
  const visited: string[] = [];
  const value = await readRelayUsage('FAKE-KEY-INFERENCE', 'FAKE-KEY-MANAGEMENT', { billingMultiplier: 2 },
    { baseUrl: 'https://quota.example.invalid/prefix/v1', format: 'custom', accountPath: '/quota/me',
      dataPath: '', remainingField: 'credit.left', usedField: 'credit.used', currency: 'USD', unitsPerCurrency: 10,
      managementUserId: '42', managementUserIdHeader: 'X-Account-ID' },
    async (url, init) => {
      visited.push(String(url));
      assert.equal(new Headers(init?.headers).get('x-account-id'), '42');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer FAKE-KEY-MANAGEMENT');
      return Response.json({ credit: { left: 55, used: 15 } });
    });
  assert.deepEqual(visited, ['https://quota.example.invalid/prefix/quota/me']);
  assert.deepEqual(value.balance, { value: 5.5, currency: 'USD' });
  assert.equal(value.billing?.equivalentBalanceUSD, 2.75);
});
