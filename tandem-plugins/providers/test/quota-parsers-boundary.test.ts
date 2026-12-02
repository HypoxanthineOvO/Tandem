import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_REFRESH, type ParserContext } from '../src/quota-types.js';
import { getQuotaParser } from '../src/quota-parsers/index.js';
const now = Date.parse('2026-11-15T12:00:00Z');
function ctx(id: string, profile?: string): ParserContext {
  return { connector: { id: 'c', sourceId: 's', enabled: true, parser: { id, version: 1, apiProfile: profile }, bindingIds: ['b'], query: [], refresh: structuredClone(DEFAULT_REFRESH) },
    bindings: [{ id: 'b', sourceId: 's', connectorId: 'c', connectionIds: ['n'], scope: { kind: 'account', accountId: 'a' }, externalAccountRef: 'ref' }], now, signal: new AbortController().signal,
    request: async () => { throw new Error('Unexpected request'); } };
}
const query = (url: string, method: 'GET' | 'POST') => ({ url: `https://fixture.invalid${url}`, method, headers: {}, allowedOrigins: ['https://fixture.invalid'] });
test('New API scaled numeric overflow cannot escape as a standard balance or usage', async () => {
  const c = ctx('newapi-balance', 'account'); c.connector = { ...c.connector, query: [query('/api/status', 'GET'), query('/api/user/self', 'GET')] };
  c.request = async id => ({ status: 200, receivedAt: now, body: { success: true, data: id === 0 ? { quota_per_unit: 1e-308, quota_display_type: 'USD' } : { quota: 1e308, used_quota: 1e308 } } });
  const r = await getQuotaParser('newapi-balance', 1)!.read(c);
  assert.equal(r.state, 'unavailable'); assert.deepEqual(r.snapshots, []); assert.ok(r.failures.every(f => f.reason === 'schema-mismatch'));
});
test('account-wide multiplier without a declared group is not mislabeled as token multiplier', async () => {
  const c = ctx('newapi-balance', 'account'); c.connector = { ...c.connector, query: [query('/api/status', 'GET'), query('/api/user/self', 'GET')], parserOptions: { billingMultiplier: 0.5 } };
  c.request = async id => ({ status: 200, receivedAt: now, body: { success: true, data: id === 0 ? { quota_per_unit: 100, quota_display_type: 'USD' } : { quota: 100 } } });
  const r = await getQuotaParser('newapi-balance', 1)!.read(c), s = r.snapshots[0]!;
  assert.equal(s.kind, 'balance'); assert.equal(s.kind === 'balance' && s.remaining, 1); assert.equal(s.kind === 'balance' && s.multiplier?.appliesTo, 'group');
});
test('Claude new limits preserve model scopes even when family is encoded only in kind', async () => {
  const c = ctx('official-anthropic'); c.bindings[0]!.modelIds = ['claude-opus-5-5', 'claude-sonnet-5-5'];
  c.access = async () => ({ token: 'fixture', source: 'owner' });
  c.fetch = (async () => new Response(JSON.stringify({ limits: [{ kind: 'weekly_opus', percent: 50 }, { kind: 'weekly_all', percent: 20 }] }))) as typeof fetch;
  const r = await getQuotaParser('official-anthropic', 1)!.read(c);
  assert.deepEqual(r.snapshots.find(s => s.metricId === 'claude.weekly_opus')?.modelIds, ['claude-opus-5-5']);
});
test('CPA disabled/sign-in-required/expired account states prevent upstream quota calls', async () => {
  for (const extra of [{ disabled: true }, { requires_sign_in: true }, { expires: '2026-11-14T00:00:00Z' }]) {
    const c = ctx('cpa', 'v8'); c.connector = { ...c.connector, query: [query('/v8/management/credentials', 'GET'), query('/v8/management/requests/api-call', 'POST')] };
    c.request = async id => { assert.equal(id, 0); return { status: 200, receivedAt: now, body: { files: [{ auth_index: 'ref', provider: 'claude', status: 'ready', ...extra }] } }; };
    const r = await getQuotaParser('cpa', 1)!.read(c); assert.equal(r.state, 'unavailable'); assert.deepEqual(r.snapshots, []);
  }
});
