import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials';
import { readAntigravityUsage } from '../src/antigravity-usage.js';
import { isolatedAntigravityBinding, accountSnapshot } from '../src/accounts.js';
import { readRelayUsage } from '../src/relay-usage.js';
import { fetchDevinModels } from '../src/devin/catalog.js';
import { DevinAdapter } from '../src/devin-adapter.js';
import { field, message } from '../src/devin/protobuf.js';
import { compileProviderAccess } from '../src/provider-access.js';
import { quotaCard, legacyQuotaResults, projectQuotaCards, quotaNotice } from '../src/quota-cards.js';
import { quotaCardsForModel } from '../src/quota-notices.js';
import { en, zh } from '../src/client/locales.js';

function agyRequest(models: Record<string, unknown>): typeof fetch {
  return async url => Response.json(String(url).includes('fetchAvailableModels') ? { models } : {});
}

test('C08: every reported wire model has its own quota, including new models and divergent same-family values', async t => {
  t.mock.method(Date, 'now', () => 5000);
  const modelIds = ['new-family-low', 'new-family-high', 'future-vendor-unlisted'];
  const usage = await readAntigravityUsage('synthetic-access', 'synthetic-project', agyRequest({
    [modelIds[0]!]: { quotaInfo: { remainingFraction: 0.05 } },
    [modelIds[1]!]: { quotaInfo: { remainingFraction: 0.8 } },
    [modelIds[2]!]: { quotaInfo: { remainingFraction: 0 } },
    absent: {}, invalid: { quotaInfo: { remainingFraction: null } },
  }));
  assert.equal(usage.state, 'ready'); assert.equal(usage.windows.length, 3);
  assert.deepEqual(usage.windows.map(w => w.label), modelIds);
  assert.deepEqual(usage.windows.map(w => w.modelIds), modelIds.map(id => [id]));
  assert.deepEqual(usage.windows.map(w => Math.round(w.usedPercent)), [95, 20, 100]);
  const card = quotaCard({ id: 'agy-local', provider: 'antigravity' }, { 'agy-local': { threshold: 10 } }, usage);
  const scoped = quotaCardsForModel([card], { model: modelIds[1]! })[0]!;
  assert.ok('windows' in scoped); assert.equal(scoped.windows.length, 1); assert.equal(quotaNotice(scoped, 5000), undefined, 'low quota of another model cannot alert this model');
  const unknown = quotaCardsForModel([card], { model: 'unreported-wire-id' })[0]!;
  assert.ok('windows' in unknown); assert.equal(unknown.windows.length, 0); assert.equal(quotaNotice(unknown, 5000), undefined);
  const access = compileProviderAccess({ accounts: [{ id: 'agy-local', provider: 'antigravity', credentialFile: '/fixture/explicit-owner.json' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['antigravity'] });
  const standard = projectQuotaCards(access, legacyQuotaResults(access, [card]), modelIds[1])[0]!;
  assert.deepEqual(standard.metrics.map(m => m.modelIds), modelIds.map(id => [id]));
  assert.equal(standard.primaryMetricId, `legacy:${modelIds[1]}`);
});

test('C08: missing model quota stays unavailable; no fixed model-group representatives are synthesized', async () => {
  for (const models of [{}, { brandNew: {} }, { invalid: { quotaInfo: { remainingFraction: 2 } } }]) {
    const value = await readAntigravityUsage('synthetic-access', 'synthetic-project', agyRequest(models));
    assert.equal(value.state, 'unavailable'); assert.deepEqual(value.windows, []);
  }
});

const syntheticToken = `header.${Buffer.from(JSON.stringify({ session_id: 'synthetic-p0-fixture' })).toString('base64url')}.signature`;
const syntheticCredentials = { readRecord: async () => ({ kind: 'grant', payload: { access: syntheticToken } }) } as unknown as CredentialProvider;
const emptyCatalog: typeof fetch = async () => new Response(new Uint8Array());
test('C11: empty remote directory yields no invented model records or callable capabilities', async () => {
  assert.deepEqual(await fetchDevinModels('synthetic-devin-access', 'custom-devin-route', undefined, undefined, emptyCatalog), {});
  const adapter = new DevinAdapter(syntheticCredentials, emptyCatalog, () => undefined);
  assert.deepEqual(await adapter.listModels(), []); assert.equal(adapter.catalogError, 'catalogUnavailable');
  assert.doesNotMatch(zh.catalogUnavailable, /备用目录/); assert.doesNotMatch(en.catalogUnavailable, /fallback catalog/i);
  await assert.rejects(adapter.resolveModel('devin', 'absent-model'), /unavailable/);
  await assert.rejects(adapter.prepareCall('devin', 'absent-model'), /unavailable/);
});

test('C11: initial directory transport failure never fabricates a fallback directory', async () => {
  const adapter = new DevinAdapter(syntheticCredentials, async () => { throw new TypeError('synthetic offline'); }, () => undefined);
  assert.deepEqual(await adapter.records(), {}); assert.equal(adapter.catalogError, 'catalogUnavailable');
  assert.deepEqual(await adapter.listModels(), []);
});

test('C11: authoritative empty refresh removes previously advertised models rather than restoring old fallback', async () => {
  const catalog = message(field(1, message(field(1, 'Dynamic fixture'), field(22, 'dynamic-fixture'), field(18, 10000))));
  let empty = false;
  const adapter = new DevinAdapter(syntheticCredentials, async () => new Response(new Uint8Array(empty ? [] : catalog)), () => undefined);
  assert.equal((await adapter.listModels())[0]?.id, 'dynamic-fixture');
  empty = true; assert.deepEqual(await adapter.refreshCatalog(), []); assert.equal(adapter.catalogError, 'catalogUnavailable');
  await assert.rejects(adapter.resolveModel('devin', 'dynamic-fixture'), /unavailable/);
});

test('F02: no implicit private gateway account exists; only explicit bindings are accepted and cloned', () => {
  assert.equal(isolatedAntigravityBinding(), undefined);
  const explicit = { id: 'private-explicit-owner', provider: 'antigravity', label: 'Configured gateway', credentialFile: '/fixture/no-file-is-read.json' };
  const binding = isolatedAntigravityBinding(explicit)!;
  assert.deepEqual(binding, explicit); assert.notEqual(binding, explicit);
  binding.label = 'changed local copy'; assert.equal(explicit.label, 'Configured gateway');
  const snapshot = accountSnapshot([explicit]); assert.equal(snapshot.accounts[0]?.binding?.credentialFile, explicit.credentialFile);
  assert.throws(() => isolatedAntigravityBinding({ id: 'wrong-provider', provider: 'unrelated' }), /Invalid explicit/);
});

function relay(data: Record<string, unknown>): typeof fetch {
  return async url => Response.json({ success: true, data: String(url).endsWith('/api/status') ? { quota_per_unit: 1000, quota_display_type: 'USD' } : data });
}
const fingerprint = createHash('sha256').update('synthetic-model-key').digest('hex');
test('F04: missing billing configuration has no default multiplier, initial recharge, equivalent value or product plan', async () => {
  const value = await readRelayUsage('synthetic-model-key', 'synthetic-management-key', {}, { baseUrl: 'https://relay.example.invalid' }, relay({ quota: 5000, used_quota: 2000 }));
  assert.deepEqual(value.balance, { value: 5, currency: 'USD' });
  assert.deepEqual(value.billing, { scope: 'account', usedUSD: 2 });
  assert.equal(value.plan, undefined);
});

test('F04: fingerprint/baseline without explicit initial recharge cannot estimate a balance', async () => {
  const value = await readRelayUsage('synthetic-model-key', undefined, { billingBaselineUsedUSD: 1, billingKeyFingerprint: fingerprint }, { baseUrl: 'https://relay.example.invalid' }, relay({ unlimited_quota: true, total_used: 2000 }));
  assert.equal(value.balance, undefined); assert.equal(value.billing?.estimatedBalanceUSD, undefined); assert.equal(value.billing?.initialBalanceUSD, undefined); assert.equal(value.billing?.usedUSD, 2);
});

test('F04: explicit initial recharge and same-key billing baseline permit only evidenced estimates', async () => {
  const evidence = { initialBalanceUSD: 10, billingBaselineUsedUSD: 1, billingKeyFingerprint: fingerprint };
  const value = await readRelayUsage('synthetic-model-key', undefined, evidence, { baseUrl: 'https://relay.example.invalid' }, relay({ unlimited_quota: true, total_used: 2000 }));
  assert.equal(value.billing?.estimatedBalanceUSD, 9); assert.equal(value.billing?.estimatedEquivalentUSD, undefined); assert.equal(value.billing?.multiplier, undefined);
  const equivalent = await readRelayUsage('synthetic-model-key', undefined, { ...evidence, billingMultiplier: 2 }, { baseUrl: 'https://relay.example.invalid' }, relay({ unlimited_quota: true, total_used: 2000 }));
  assert.equal(equivalent.billing?.estimatedBalanceUSD, 9); assert.equal(equivalent.billing?.estimatedEquivalentUSD, 4.5);
  const rotated = await readRelayUsage('synthetic-different-key', undefined, evidence, { baseUrl: 'https://relay.example.invalid' }, relay({ unlimited_quota: true, total_used: 2000 }));
  assert.equal(rotated.billing?.estimatedBalanceUSD, undefined);
});
