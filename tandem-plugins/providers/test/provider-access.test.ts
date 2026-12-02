import assert from 'node:assert/strict';
import test from 'node:test';
import { compileProviderAccess, validateProviderAccess, type ProviderAccessInput } from '../src/provider-access.js';
import { displayAccounts } from '../src/accounts.js';

const input = (overrides: Partial<ProviderAccessInput> = {}): ProviderAccessInput => ({ accounts: [], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [], ...overrides });

test('legacy projection is deterministic, retains cache semantics and isolates same-site keys', () => {
  const value = input({
    usageCacheSeconds: 73,
    accounts: [
      { id: 'gemini', provider: 'example-relay', credentialRef: 'GEMINI_REF', managementCredentialRef: 'GEMINI_MANAGEMENT', baseURL: 'https://relay.example/v1', relayUsage: { baseUrl: 'https://quota.example.invalid', currency: 'USD' }, billingMultiplier: 0.5 },
      { id: 'gpt', provider: 'example-relay-gpt', credentialRef: 'GPT_REF', baseURL: 'https://relay.example/v1' },
    ],
    quotaCards: { gemini: { threshold: 12, name: 'Wallet', hidden: true }, gpt: { threshold: 10 } },
  });
  const model = compileProviderAccess(value);
  assert.deepEqual(model, compileProviderAccess(value));
  assert.equal(model.origin, 'legacy-projection');
  assert.equal(model.bindings.length, 2);
  assert.notEqual(model.bindings[0]!.id, model.bindings[1]!.id);
  assert.equal(model.bindings[0]!.scope.kind, 'account');
  assert.equal(model.bindings[1]!.scope.kind, 'token');
  assert.deepEqual(model.connectors.map(item => item.managementCredentialRef), ['GEMINI_MANAGEMENT', 'GPT_REF']);
  assert.deepEqual(model.connectors.map(item => item.parser.apiProfile), ['account', 'token']);
  assert.ok(model.connectors.every(item => item.refresh.intervalMs === 73_000 && item.refresh.freshForMs === 73_000));
  assert.deepEqual(model.preferences[0], { bindingId: model.bindings[0]!.id, legacyCardId: 'gemini', name: 'Wallet', hidden: true, notificationsEnabled: true, threshold: { kind: 'balance', below: 12, denomination: { unit: 'money', currency: 'USD' } } });
  assert.deepEqual(validateProviderAccess(model), []);
});

test('CPA pairing requires explicit evidence, never list/name matching', () => {
  const model = compileProviderAccess(input({ accounts: [
    { id: 'first', provider: 'claude-cpa', label: 'CPA 2', credentialFile: '/redacted/second.json' },
    { id: 'second', provider: 'claude-cpa', routeAccount: 'cpa1', credentialFile: '/redacted/first.json' },
  ], quotaCards: { first: { threshold: 20 }, second: { threshold: 25 } } }));
  assert.deepEqual(model.bindings.map(item => [item.routeAccount, item.pairing]), [[undefined, 'pending'], ['cpa1', 'paired']]);
  assert.deepEqual(model.pending, [{ ref: 'first', reason: 'unpaired-account' }]);
  assert.ok(model.connectors.every(item => item.parser.id === 'legacy-cpa-file'));
  assert.equal(model.connectors[0]!.parserOptions!.credentialFile, '/redacted/second.json');
  assert.equal(model.preferences[1]!.notificationsEnabled, true);
  assert.deepEqual(model.preferences[1]!.threshold, { kind: 'ratio', belowPercent: 25 });
});

test('configured v1 is authoritative, keeps explicit CPA management parser and is copied', () => {
  const old = input({ accounts: [{ id: 'claude', provider: 'claude-cpa', routeAccount: 'cpa2' }] });
  const configured = compileProviderAccess(old);
  configured.connectors[0]!.parser = { id: 'cpa', version: 1, apiProfile: 'v8' };
  configured.connectors[0]!.enabled = true;
  configured.connectors[0]!.managementCredentialRef = 'CPA_MANAGEMENT';
  configured.connectors[0]!.query = [{ url: 'https://gateway.example/v8/management/credentials', method: 'GET', headers: { Authorization: { credentialRef: 'CPA_MANAGEMENT', prefix: 'Bearer ' } }, allowedOrigins: ['https://gateway.example'] }];
  const result = compileProviderAccess(input({ providerAccess: configured, accounts: [{ id: 'ignored', provider: 'deepseek' }] }));
  assert.equal(result.origin, 'configured');
  assert.equal(result.connectors[0]!.parser.id, 'cpa');
  result.sources[0]!.name = 'Edited';
  assert.notEqual(configured.sources[0]!.name, 'Edited');
  assert.deepEqual(validateProviderAccess(result), []);
});

test('invalid configured v1 falls back to legacy with an explicit pending diagnostic', () => {
  const model = compileProviderAccess(input({ providerAccess: { version: 1, sources: [] }, accounts: [{ id: 'codex', provider: 'openai-codex' }] }));
  assert.equal(model.origin, 'legacy-projection');
  assert.equal(model.connectors[0]!.parser.id, 'official-openai-codex');
  assert.ok(model.pending.some(item => item.reason === 'invalid'));
});

test('directory grouping preserves route declarations without registering inference', () => {
  const model = compileProviderAccess(input({ providerIds: ['registered'], relayDirectoryAccounts: [
    { id: 'a', provider: 'registered', relayGroupId: 'station', baseURL: 'https://relay.example/tenant/v1', displayName: 'Station', protocol: 'openai-responses', models: [{ id: 'model-a', displayName: 'Display A' }] },
    { id: 'b', provider: 'directory-only', relayGroupId: 'station', protocol: 'anthropic-messages', services: [{ id: 'claude', label: 'Claude' }] },
    { id: 'c', provider: 'also-directory-only', relayGroupId: 'unregistered' },
  ] }));
  assert.equal(model.sources.length, 2);
  assert.equal(model.sources[0]!.inference.length, 2);
  assert.equal(model.sources[0]!.inference[0]!.endpoint, 'https://relay.example/tenant/v1');
  assert.deepEqual(model.sources[0]!.inference[0]!.modelIds, ['model-a']);
  assert.equal(model.sources[1]!.enabled, false);
  assert.deepEqual(model.pending.map(item => [item.ref, item.reason]), [['b', 'directory-only'], ['c', 'directory-only']]);
  assert.equal(model.bindings.length, 0);
});

test('unknown units and DeepSeek currency do not activate migrated notifications', () => {
  const model = compileProviderAccess(input({ accounts: [{ id: 'mystery', provider: 'custom-relay' }, { id: 'deepseek' }], quotaCards: { mystery: { name: 'Unknown', threshold: 15 }, deepseek: { threshold: 30 } } }));
  assert.ok(model.preferences.every(item => item.notificationsEnabled === false && item.threshold === undefined));
  assert.deepEqual(model.pending.filter(item => item.reason === 'unknown-unit').map(item => item.ref), ['mystery', 'deepseek']);
});

test('official parser mapping is independent for every legacy provider', () => {
  const parsers = {
    'openai-codex': 'official-openai-codex', anthropic: 'official-anthropic', deepseek: 'official-deepseek', 'kimi-coding': 'official-kimi', 'zai-coding-cn': 'official-glm', 'minimax-cn': 'official-minimax', devin: 'official-devin', antigravity: 'official-google-antigravity', 'xiaomi-token-plan-cn': 'official-xiaomi',
  };
  const model = compileProviderAccess(input({ accounts: Object.keys(parsers).map(id => ({ id })) }));
  assert.deepEqual(model.connectors.map(item => item.parser.id), Object.values(parsers));
  assert.ok(model.sources.every(item => item.kind === 'official'));
  assert.equal(model.connectors.at(-1)!.enabled, false);
});

test('plaintext secrets, secret URL parameters and invalid credential references are rejected', () => {
  const clean = compileProviderAccess(input({ accounts: [{ id: 'relay', provider: 'example-relay-gpt', credentialRef: 'VALID_REF' }] }));
  for (const secret of [{ apiKey: 'redacted' }, { access_token: 'redacted' }, { password: 'redacted' }, { managementKey: 'redacted' }]) assert.ok(validateProviderAccess({ ...clean, extra: secret }).some(error => error.includes('plaintext secret')));
  const invalidRef = structuredClone(clean);
  invalidRef.connectors[0]!.managementCredentialRef = 'Bearer redacted';
  assert.ok(validateProviderAccess(invalidRef).some(error => error.includes('invalid credential reference')));
  for (const url of ['https://user:password@relay.example', 'https://relay.example?api_key=redacted']) {
    const invalid = structuredClone(clean); invalid.sources[0]!.inference[0]!.endpoint = url;
    assert.ok(validateProviderAccess(invalid).some(error => error.includes('URL credentials')));
  }
  const literal = structuredClone(clean);
  literal.connectors[0]!.query = [{ url: 'https://relay.example', method: 'GET', headers: { Authorization: { literal: 'redacted' } }, allowedOrigins: ['https://relay.example'] }];
  assert.ok(validateProviderAccess(literal).some(error => error.includes('plaintext secret')));
  assert.throws(() => compileProviderAccess(input({ accounts: [{ id: 'unsafe', apiKey: 'redacted' }] })), /plaintext secret/);
});

test('references, identities, duplicate scope and routeAccount are checked', () => {
  const clean = compileProviderAccess(input({ accounts: [{ id: 'one', provider: 'claude-cpa', routeAccount: 'cpa1' }, { id: 'two', provider: 'claude-cpa', routeAccount: 'cpa2' }] }));
  const route = structuredClone(clean); route.bindings[1]!.routeAccount = 'cpa1';
  assert.ok(validateProviderAccess(route).some(error => error.includes('duplicate routeAccount')));
  const missing = structuredClone(clean); missing.bindings[0]!.connectorId = 'absent';
  assert.ok(validateProviderAccess(missing).some(error => error.includes('reference')));
  const ids = structuredClone(clean); ids.sources.push(structuredClone(ids.sources[0]!));
  assert.ok(validateProviderAccess(ids).some(error => error.includes('duplicate id')));
  const duplicate = structuredClone(clean);
  duplicate.bindings[1] = { ...duplicate.bindings[0]!, id: duplicate.bindings[1]!.id };
  assert.ok(validateProviderAccess(duplicate).some(error => error.includes('duplicate connector/scope/routeAccount')));
});

test('displayAccounts accepts schema string routeAccount and validates dynamic CPA namespaces without a five-card limit', () => {
  assert.equal(displayAccounts([{ id: 'alpha', provider: 'claude-cpa', routeAccount: 'cpa3' }])[0]!.binding!.routeAccount, 'cpa3');
  assert.equal(displayAccounts([{ id: 'alpha', provider: 'claude-cpa', routeAccount: 'cpa123' }])[0]!.binding!.routeAccount, 'cpa123');
  assert.throws(() => displayAccounts([{ id: 'alpha', provider: 'claude-cpa', routeAccount: 'cpa0' }]), /Invalid CPA/);
  assert.throws(() => displayAccounts([{ id: 'alpha', provider: 'example-relay', routeAccount: 'cpa1' }]), /Invalid CPA/);
  assert.throws(() => displayAccounts([{ id: 'alpha', provider: 'claude-cpa', routeAccount: 'cpa1' }, { id: 'beta', provider: 'claude-cpa', routeAccount: 'cpa1' }]), /Duplicate CPA/);
});

test('custom relay reads a fixed-unit account balance with a deployment-specific credential header', async () => {
  const { validateQuotaQuery } = await import('../src/quota-service.js');
  const { newapiParser } = await import('../src/quota-parsers/newapi.js');
  const model = compileProviderAccess(input({
    accounts: [{ id: 'example-relay', managementCredentialRef: 'EXAMPLE_QUOTA_REF', billingMultiplier: 2,
      relayUsage: { baseUrl: 'https://quota.example.invalid/tenant/v1', format: 'custom', accountPath: '/quota/self',
        dataPath: '', remainingField: 'account.balance', currency: 'USD', unitsPerCurrency: 10,
        managementUserId: '42', managementUserIdHeader: 'X-Account-ID' } }],
  }));
  const connector = model.connectors[0]!;
  const query = connector.query[0]!;
  assert.equal(connector.query.length, 1);
  assert.equal(validateQuotaQuery(connector, query, 0).href, 'https://quota.example.invalid/tenant/quota/self');
  assert.deepEqual(query.headers['X-Account-ID'], { literal: '42' });
  assert.throws(() => validateQuotaQuery(connector, { ...query, url: 'https://quota.example.invalid/admin/write' }, 0));
  const result = await newapiParser.read({
    connector, bindings: model.bindings, signal: new AbortController().signal, now: 20,
    request: async () => ({ status: 200, receivedAt: 20, body: { account: { balance: 50 } } }),
  });
  const balance = result.snapshots.find(row => row.kind === 'balance');
  assert.equal(balance?.remaining, 5);
  assert.equal(balance?.equivalent?.value, 2.5);
});
