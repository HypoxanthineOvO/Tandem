import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_REFRESH, type ParserContext, type QuotaBinding, type QuotaConnector } from '../src/quota-types.js';
import { getQuotaParser, QUOTA_PARSERS } from '../src/quota-parsers/index.js';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const query = (path: string, method: 'GET' | 'POST' = 'GET', ref = 'TEST_KEY') => ({ url: `https://fixture.invalid${path}`, method, headers: { Authorization: { credentialRef: ref, prefix: 'Bearer ' } }, allowedOrigins: ['https://fixture.invalid'] });
function context(id: string, profile?: string, payload: unknown = {}, status = 200): ParserContext {
  const b: QuotaBinding = { id: 'binding-a', connectorId: 'connector-a', sourceId: 'source-a', connectionIds: ['connection-a'], scope: profile === 'token' ? { kind: 'token', tokenId: 'token-a', accountId: 'account-a' } : { kind: 'account', accountId: 'account-a' } };
  const connector: QuotaConnector = { id: 'connector-a', sourceId: 'source-a', parser: { id, version: 1, ...(profile ? { apiProfile: profile } : {}) }, enabled: true, query: [], bindingIds: [b.id], refresh: structuredClone(DEFAULT_REFRESH) };
  return { connector, bindings: [b], now: NOW, signal: new AbortController().signal, request: async () => { throw new Error('Unexpected management request'); },
    access: async () => ({ token: 'synthetic-fixture', source: 'fixture' }), fetch: (async (_url, init) => { assert.equal(init?.redirect, 'error'); return new Response(JSON.stringify(payload), { status }); }) as typeof fetch };
}
function parser(id: string) { return getQuotaParser(id, 1)!; }
function cpa(profile: 'v8' | 'v0-compat' = 'v8', body: unknown = { five_hour: { utilization: 25 } }): ParserContext {
  const ctx = context('cpa', profile);
  ctx.connector = { ...ctx.connector, query: [query(profile === 'v8' ? '/v8/management/credentials' : '/v0/management/auth-files'), query(profile === 'v8' ? '/v8/management/requests/api-call' : '/v0/management/api-call', 'POST')] };
  ctx.bindings[0]!.externalAccountRef = 'opaque-1'; ctx.bindings[0]!.pairing = 'paired'; ctx.bindings[0]!.routeAccount = 'cpa1';
  ctx.request = async (id, params, payload) => {
    assert.equal(params, undefined);
    if (id === 0) return { status: 200, body: { files: [{ auth_index: 'opaque-1', provider: 'claude', disabled: false, status: 'ready' }] }, receivedAt: NOW };
    assert.deepEqual(payload, { auth_index: 'opaque-1', method: 'GET', url: 'https://api.anthropic.com/api/oauth/usage', header: { Authorization: 'Bearer $TOKEN$', Accept: 'application/json', 'anthropic-beta': 'oauth-2025-04-20' } });
    return { status: 200, body: { status_code: 200, body: JSON.stringify(body) }, receivedAt: NOW };
  };
  return ctx;
}
function newapi(profile: 'account' | 'token', data: unknown, unit: unknown = { quota_per_unit: 100, quota_display_type: 'USD' }): ParserContext {
  const ctx = context('newapi-balance', profile);
  ctx.connector = { ...ctx.connector, query: [query('/api/status'), query(profile === 'account' ? '/api/user/self' : '/api/usage/token/')] };
  ctx.request = async id => ({ status: 200, body: { success: true, data: id === 0 ? unit : data }, receivedAt: NOW });
  return ctx;
}

test('registry uses exact identities and versions, covering every existing official/legacy adapter', () => {
  assert.equal(Object.keys(QUOTA_PARSERS).length, 13);
  assert.equal(getQuotaParser('codex-pool-snapshot', 1)?.id, 'codex-pool-snapshot');
  assert.equal(getQuotaParser('cpa', 2), undefined); assert.equal(getQuotaParser('toString', 1), undefined);
  assert.equal(getQuotaParser('official-deepseek', 1)?.id, 'official-deepseek');
});
test('Codex keeps distinct windows, zero, reset/duration, stable ids and ended-window staleness', async () => {
  const ctx = context('official-openai-codex', undefined, { rate_limit: {
    primary_window: { used_percent: 100, reset_at: NOW / 1000 - 1, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 0, reset_after_seconds: 3600, limit_window_seconds: 604800 },
  } });
  const a = await parser('official-openai-codex').read(ctx), b = await parser('official-openai-codex').read(ctx);
  assert.equal(a.state, 'ready'); assert.equal(a.snapshots.length, 2);
  assert.equal(a.snapshots[0]!.kind === 'ratio' && a.snapshots[0]!.remainingPercent, 0);
  assert.equal(a.snapshots[0]!.staleReason, 'window-ended'); assert.equal(a.snapshots[1]!.window?.label, 'weekly');
  assert.equal(a.snapshots[1]!.resetAt, NOW + 3600000); assert.deepEqual(a.snapshots.map(s => s.id), b.snapshots.map(s => s.id));
});
test('Codex missing/null/invalid percent is never zero; mixed valid windows remain partial', async () => {
  for (const value of [null, '', false, ' ', '0x10', 101, -1, Infinity]) {
    const r = await parser('official-openai-codex').read(context('official-openai-codex', undefined, { rate_limit: { primary_window: { used_percent: value }, secondary_window: { used_percent: 25 } } }));
    assert.equal(r.state, 'partial'); assert.equal(r.snapshots.length, 1); assert.equal(r.failures[0]!.reason, 'schema-mismatch');
  }
  assert.equal((await parser('official-openai-codex').read(context('official-openai-codex'))).state, 'unavailable');
});
test('DeepSeek preserves all currencies, zero and debt, without exchange or summation', async () => {
  const r = await parser('official-deepseek').read(context('official-deepseek', undefined, { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }, { currency: 'USD', total_balance: '-0.25' }, { currency: 'EUR', total_balance: '5.50' }] }));
  assert.equal(r.state, 'ready'); assert.equal(r.snapshots.length, 3);
  assert.deepEqual(r.snapshots.map(s => s.kind === 'balance' && [s.denomination, s.remaining]), [[{ unit: 'money', currency: 'CNY' }, 0], [{ unit: 'money', currency: 'USD' }, -0.25], [{ unit: 'money', currency: 'EUR' }, 5.5]]);
  assert.ok(r.snapshots.every(s => s.sourceKind === 'gateway-budget' && s.budgetOwner === 'official'));
});
test('DeepSeek malformed entries stay unavailable/partial rather than fabricating balance', async () => {
  for (const amount of [null, '', false, '1e2', 'Infinity']) {
    const r = await parser('official-deepseek').read(context('official-deepseek', undefined, { balance_infos: [{ currency: 'USD', total_balance: amount }] }));
    assert.equal(r.state, 'unavailable'); assert.deepEqual(r.snapshots, []);
  }
});
test('official 401/403/429 are quota-query failures and never refresh OAuth or expose response text', async () => {
  for (const [status, reason] of [[401, 'auth-required'], [403, 'forbidden'], [429, 'rate-limited']] as const) {
    const ctx = context('official-openai-codex', undefined, { secret: 'must-not-escape' }, status); let reads = 0;
    ctx.access = async options => { reads++; assert.equal(options, undefined); return { token: 'fixture', source: 'native' }; };
    const r = await parser('official-openai-codex').read(ctx);
    assert.equal(reads, 1); assert.equal(r.failures[0]?.reason, reason); assert.ok(!JSON.stringify(r).includes('must-not-escape'));
  }
});
test('Codex explicit external identity mismatch prevents any upstream request', async () => {
  const ctx = context('official-openai-codex'); ctx.bindings[0]!.externalAccountRef = 'different-account';
  ctx.fetch = async () => { assert.fail('mismatched account must not query'); };
  assert.equal((await parser('official-openai-codex').read(ctx)).failures[0]?.reason, 'account-unmatched');
});
test('Claude model-specific windows require exact binding model ids and never apply to other models', async () => {
  const ctx = context('official-anthropic', undefined, { five_hour: { utilization: 0 }, seven_day_opus: { utilization: 90 }, seven_day_sonnet: { utilization: 10 } });
  ctx.bindings[0]!.modelIds = ['claude-opus-5-5', 'claude-sonnet-5-5'];
  const r = await parser('official-anthropic').read(ctx);
  assert.deepEqual(r.snapshots.find(s => s.metricId.endsWith('seven_day_opus'))?.modelIds, ['claude-opus-5-5']);
  const noModels = context('official-anthropic', undefined, { seven_day_opus: { utilization: 90 } });
  assert.equal((await parser('official-anthropic').read(noModels)).state, 'unavailable');
});
test('CPA v8 and explicitly selected v0 profile use fixed handlers and exact account bindings', async () => {
  for (const profile of ['v8', 'v0-compat'] as const) {
    const r = await parser('cpa').read(cpa(profile)); assert.equal(r.state, 'ready');
    assert.equal(r.snapshots[0]?.kind === 'ratio' && r.snapshots[0].remainingPercent, 75);
    assert.deepEqual(await parser('cpa').discover!(cpa(profile)), { accounts: [{ externalRef: 'opaque-1', upstream: 'claude', state: 'available' }] });
  }
});
test('CPA management denial never tries another profile or invokes quota api-call', async () => {
  for (const status of [401, 403]) {
    const ctx = cpa(); let calls = 0;
    ctx.request = async id => { calls++; assert.equal(id, 0); return { status, body: { files: [] }, receivedAt: NOW }; };
    const r = await parser('cpa').read(ctx); assert.equal(calls, 1); assert.equal(r.snapshots.length, 0);
    assert.equal(r.failures[0]?.reason, status === 401 ? 'auth-required' : 'forbidden');
  }
});
test('CPA rejects profile/path mismatch and unknown envelope before querying upstream', async () => {
  const wrong = cpa(); wrong.connector.parser.apiProfile = 'v0-compat';
  wrong.request = async () => { assert.fail('wrong profile may not request'); };
  assert.equal((await parser('cpa').read(wrong)).failures[0]?.reason, 'schema-mismatch');
  const shape = cpa(); shape.request = async () => ({ status: 200, body: { credentials: [{ auth_index: 'opaque-1' }] }, receivedAt: NOW });
  assert.equal((await parser('cpa').read(shape)).failures[0]?.reason, 'schema-mismatch');
});
test('CPA api-call HTTP200 still requires valid outer upstream status and string body', async () => {
  for (const outer of [{ status_code: 401, body: '{}' }, { status_code: 429, body: '{}' }, { status_code: '200', body: '{}' }, { status_code: 200, body: { five_hour: { utilization: 0 } } }, { status_code: 200, body: 'not JSON' }]) {
    const ctx = cpa(), original = ctx.request;
    ctx.request = async (id, ...args) => id === 0 ? original(id, ...args) : { status: 200, body: outer, receivedAt: NOW };
    const r = await parser('cpa').read(ctx); assert.equal(r.state, 'unavailable'); assert.equal(r.snapshots.length, 0);
  }
});
test('CPA missing/pending/mismatched bindings never pair by list order or name', async () => {
  for (const patch of [{ externalAccountRef: undefined }, { externalAccountRef: 'not-in-list' }, { pairing: 'pending' as const }]) {
    const ctx = cpa(), original = ctx.request; Object.assign(ctx.bindings[0]!, patch);
    ctx.request = async (id, ...args) => { assert.equal(id, 0); return original(id, ...args); };
    assert.equal((await parser('cpa').read(ctx)).failures[0]?.reason, 'account-unmatched');
  }
});
test('CPA list-only capability is unavailable, not a zero percent quota', async () => {
  const ctx = cpa(); ctx.connector.query.pop(); const r = await parser('cpa').read(ctx);
  assert.equal(r.state, 'unavailable'); assert.equal(r.failures[0]?.reason, 'unsupported'); assert.deepEqual(r.snapshots, []);
});
test('New API account balance and cumulative usage are distinct scoped metrics with group/multiplier', async () => {
  const ctx = newapi('account', { quota: 12000, used_quota: 300, group: 'premium', group_ratio: 0.5 });
  const r = await parser('newapi-balance').read(ctx), balance = r.snapshots[0]!;
  assert.equal(r.state, 'ready'); assert.equal(balance.kind === 'balance' && balance.remaining, 120);
  assert.equal(balance.kind === 'balance' && balance.equivalent?.value, 240);
  assert.equal(r.snapshots[1]?.kind === 'usage' && r.snapshots[1].used, 3);
  assert.ok(r.snapshots.every(s => s.scope.kind === 'account'));
});
test('New API explicit zero is zero; null/missing/booleans/whitespace never become zero', async () => {
  const zero = await parser('newapi-balance').read(newapi('account', { quota: 0 })); assert.equal(zero.snapshots[0]?.kind === 'balance' && zero.snapshots[0].remaining, 0);
  for (const bad of [null, undefined, '', false, ' ', '0x10', '1e3', Infinity]) {
    const r = await parser('newapi-balance').read(newapi('account', { quota: bad }));
    assert.equal(r.state, 'unavailable'); assert.deepEqual(r.snapshots, []);
  }
});
test('New API unknown currency preserves named RAW points, never assumes USD or exchanges', async () => {
  const r = await parser('newapi-balance').read(newapi('account', { quota: 12000 }, { quota_per_unit: 500000, quota_display_type: 'CUSTOM' }));
  const s = r.snapshots[0]!; assert.equal(s.kind === 'balance' && s.remaining, 12000);
  assert.deepEqual(s.denomination, { unit: 'points', label: 'quota (CUSTOM)' });
});
test('New API zero/missing/invalid unit denominators and success:false fail closed', async () => {
  for (const n of [0, -1, null, undefined, '', false]) {
    const r = await parser('newapi-balance').read(newapi('account', { quota: 0 }, { quota_per_unit: n, quota_display_type: 'USD' }));
    assert.equal(r.state, 'unavailable'); assert.deepEqual(r.snapshots, []);
  }
  const ctx = newapi('account', { quota: 0 }); ctx.request = async () => ({ status: 200, body: { success: false, data: { quota: 0 } }, receivedAt: NOW });
  assert.equal((await parser('newapi-balance').read(ctx)).state, 'unavailable');
});
test('New API token unlimited is independent state, not 100% or infinite numeric balance', async () => {
  const r = await parser('newapi-balance').read(newapi('token', { unlimited_quota: true, total_available: 999999, total_used: 200 }));
  assert.equal(r.state, 'ready'); assert.equal(r.unbounded?.length, 1); assert.ok(r.snapshots.every(s => s.kind === 'usage'));
  const finite = await parser('newapi-balance').read(newapi('token', { unlimited_quota: false, total_available: 0 }));
  assert.equal(finite.snapshots[0]?.kind === 'balance' && finite.snapshots[0].remaining, 0);
  assert.equal((await parser('newapi-balance').read(newapi('token', { total_available: 100 }))).state, 'unavailable');
});
test('New API two keys on same host stay isolated by query ref, connector, binding and scope', async () => {
  const a = newapi('token', { unlimited_quota: false, total_available: 100 }), b = newapi('token', { unlimited_quota: false, total_available: 500 });
  b.connector = { ...b.connector, id: 'connector-b' }; b.connector.query[1]!.headers.Authorization = { credentialRef: 'KEY_B', prefix: 'Bearer ' };
  b.bindings[0]!.id = 'binding-b'; b.bindings[0]!.connectorId = 'connector-b'; b.bindings[0]!.scope = { kind: 'token', tokenId: 'token-b' }; b.connector = { ...b.connector, bindingIds: ['binding-b'] };
  const [ra, rb] = await Promise.all([parser('newapi-balance').read(a), parser('newapi-balance').read(b)]);
  assert.equal(ra.snapshots[0]?.kind === 'balance' && ra.snapshots[0].remaining, 1); assert.equal(rb.snapshots[0]?.kind === 'balance' && rb.snapshots[0].remaining, 5);
  assert.notEqual(ra.snapshots[0]?.id, rb.snapshots[0]?.id); assert.notDeepEqual(ra.snapshots[0]?.scope, rb.snapshots[0]?.scope);
});
test('New API wrong profile/path/scope, missing configuration and multi-binding cannot borrow account quota', async () => {
  const scope = newapi('token', {}); scope.bindings[0]!.scope = { kind: 'account', accountId: 'a' };
  assert.equal((await parser('newapi-balance').read(scope)).failures[0]?.reason, 'account-unmatched');
  const paths = newapi('account', {}); paths.connector.query[1] = query('/api/usage/token/'); assert.equal((await parser('newapi-balance').read(paths)).failures[0]?.reason, 'schema-mismatch');
  assert.equal((await parser('newapi-balance').read(context('newapi-balance', 'account'))).failures[0]?.reason, 'not-configured');
});
test('Kimi/GLM/Devin/Antigravity existing adapters produce standard exact model/window/balance metrics', async () => {
  const cases: Array<[string, unknown]> = [
    ['official-kimi', { usages: { limit_5h: { used_ratio: '0.25' } }, boosterWallet: { balance: { type: 'BOOSTER', amountLeft: '125000000' }, monthlyUsed: { currency: 'CNY' } } }],
    ['official-glm', { success: true, code: 200, data: { limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 0 }] } }],
    ['official-devin', { userStatus: { planStatus: { dailyQuotaRemainingPercent: 75, overageBalanceMicros: '2500000' } } }],
    ['official-google-antigravity', { models: { 'gemini-4-argon-medium': { quotaInfo: { remainingFraction: 0.5 } } } }],
  ];
  for (const [id, data] of cases) {
    const ctx = context(id, undefined, data); ctx.access = async () => ({ token: 'fixture', source: 'owner', projectId: 'synthetic-project' });
    const r = await parser(id).read(ctx); assert.equal(r.state, 'ready', id); assert.ok(r.snapshots.length);
    if (id === 'official-google-antigravity') assert.deepEqual(r.snapshots[0]?.modelIds, ['gemini-4-argon-medium']);
  }
});
test('MiniMax explicit region, legacy cn default, independent unlimited and supported key rules', async () => {
  const body = { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general', current_interval_remaining_percent: 75, current_weekly_status: 3 }] };
  const ctx = context('official-minimax', undefined, body);
  assert.equal((await parser('official-minimax').read(ctx)).failures[0]?.reason, 'schema-mismatch');
  ctx.connector = { ...ctx.connector, parserOptions: { region: 'cn' } }; const r = await parser('official-minimax').read(ctx);
  assert.equal(r.state, 'ready'); assert.equal(r.unbounded?.length, 1); assert.equal(r.snapshots[0]?.kind === 'ratio' && r.snapshots[0].remainingPercent, 75);
  ctx.connector = { ...ctx.connector, parserOptions: { legacyAccountId: 'old-minimax' } }; assert.equal((await parser('official-minimax').read(ctx)).state, 'ready');
});
test('legacy CPA requires explicit pairing and uses injected owner access, never reads credential files', async () => {
  const ctx = context('legacy-cpa-file', undefined, { five_hour: { utilization: 50 } }); ctx.connector = { ...ctx.connector, parserOptions: { credentialFile: '/does/not/exist/private.json' } };
  assert.equal((await parser('legacy-cpa-file').read(ctx)).failures[0]?.reason, 'account-unmatched');
  ctx.bindings[0]!.pairing = 'paired'; ctx.bindings[0]!.routeAccount = 'cpa1';
  assert.equal((await parser('legacy-cpa-file').read(ctx)).state, 'ready');
});
test('unsupported official Xiaomi has an explicit unavailable adapter and does not query', async () => {
  const ctx = context('official-xiaomi'); ctx.access = async () => { assert.fail('unsupported product cannot resolve credentials'); };
  assert.equal((await parser('official-xiaomi').read(ctx)).failures[0]?.reason, 'unsupported');
});
test('Anthropic Max5x Fable bucket maps cleanly and auxiliary scoped buckets do not degrade ready primary windows', async () => {
  const withFableModel = cpa('v8', {
    five_hour: { utilization: 18, resets_at: new Date(NOW + 3600_000).toISOString() },
    seven_day: { utilization: 42, resets_at: new Date(NOW + 86_400_000).toISOString() },
    seven_day_fable: { utilization: 30, resets_at: new Date(NOW + 86_400_000).toISOString() },
  });
  withFableModel.bindings[0]!.modelIds = ['claude-fable-5-1', 'claude-sonnet-5-5'];
  const mapped = await parser('cpa').read(withFableModel);
  assert.equal(mapped.state, 'ready');
  assert.equal(mapped.failures.length, 0);
  assert.deepEqual(mapped.snapshots.find(s => s.metricId.endsWith('seven_day_fable'))?.modelIds, ['claude-fable-5-1']);

  const limitsBody = {
    limits: [
      { kind: 'session', percent: 12 },
      { kind: 'weekly_all', percent: 35 },
      { kind: 'weekly_fable', scope: { model: { display_name: 'Fable only' } }, percent: 20 },
      { kind: 'weekly_experimental_tier', scope: { model: { display_name: 'Future tier only' } }, percent: 10 },
    ],
  };
  const unmappedAux = cpa('v8', limitsBody);
  unmappedAux.bindings[0]!.modelIds = ['claude-sonnet-5-5'];
  const primaryReady = await parser('cpa').read(unmappedAux);
  assert.equal(primaryReady.state, 'ready');
  assert.equal(primaryReady.failures.length, 0);
  assert.equal(primaryReady.snapshots.length, 2);
});
