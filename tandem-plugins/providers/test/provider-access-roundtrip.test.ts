import assert from 'node:assert/strict';
import test from 'node:test';
import { compileProviderAccess, projectLegacy, type ProviderAccessInput } from '../src/provider-access.js';

/** Synthetic references and paths only. No user profile, auth file or network request is used. */
const fixture: ProviderAccessInput = {
  accounts: [
    { id: 'claude-alpha', provider: 'claude-cpa', label: 'Primary', routeAccount: 'cpa4', credentialFile: '/synthetic/auth/account.json', region: 'global' },
    { id: 'example-relay', label: 'Wallet', credentialRef: 'MODEL_REF', managementCredentialRef: 'MANAGEMENT_REF', region: 'cn', billingMultiplier: 0.5, initialBalanceUSD: 150, billingBaselineUsedUSD: 13, billingKeyFingerprint: '0'.repeat(64) },
    { id: 'gpt-beta', provider: 'example-relay-gpt', credentialRef: 'GPT_REF' },
    { id: 'deepseek', credentialRef: 'DEEPSEEK_REF' },
  ],
  relayDirectoryAccounts: [
    { id: 'responses', provider: 'example-relay-gpt', relayGroupId: 'station', relayName: 'Relay', displayName: 'GPT route', baseURL: 'https://relay.example/tenant/v1', credentialRef: 'GPT_REF', protocol: 'openai-responses', services: [{ id: 'openai.gpt', label: 'GPT' }], models: [{ id: 'gpt-wire-id', name: 'Wire name', displayName: 'Pretty name', efforts: ['high', 'medium'] }], modelGrants: { 'gpt-wire-id': ['GPT_REF'] } },
    { id: 'messages', provider: 'directory-only', relayGroupId: 'station', protocol: 'anthropic-messages', label: 'Draft' },
  ],
  quotaCards: { 'claude-alpha': { name: 'Claude', hidden: true, threshold: 20 }, 'example-relay': { threshold: 10 }, 'gpt-beta': { hidden: false, threshold: 7 }, deepseek: { threshold: 100 }, 'unknown-old-card': { name: 'Keep dormant', threshold: 55 } },
  providerIds: ['example-relay', 'example-relay-gpt', 'deepseek'], usageCacheSeconds: 91,
};

test('old config -> model -> old view is lossless, including unknown cards and backend compatibility', () => {
  const model = compileProviderAccess(fixture);
  assert.deepEqual(projectLegacy(model), { accounts: fixture.accounts, relayDirectoryAccounts: fixture.relayDirectoryAccounts, quotaCards: fixture.quotaCards });
  assert.deepEqual(model.connectors[1]!.parserOptions, { legacyAccountId: 'example-relay', provider: 'example-relay', region: 'cn', billingMultiplier: 0.5, initialBalanceUSD: 150, billingBaselineUsedUSD: 13, billingKeyFingerprint: '0'.repeat(64) });
  assert.equal(model.sources[0]!.accounts[0]!.id, 'claude-alpha');
  assert.deepEqual(compileProviderAccess({ ...fixture, ...projectLegacy(model) }), model);
});

test('persisted JSON retains reverse migration data and fixed ids', () => {
  const model = compileProviderAccess(fixture);
  const persisted = JSON.parse(JSON.stringify(model));
  const read = compileProviderAccess({ ...fixture, providerAccess: persisted });
  assert.equal(read.origin, 'configured');
  assert.deepEqual(projectLegacy(read), projectLegacy(model));
  assert.deepEqual(read.sources.map(item => item.id), model.sources.map(item => item.id));
  assert.deepEqual(read.bindings.map(item => item.id), model.bindings.map(item => item.id));
});

test('projection and round-trip views do not alias caller-owned objects', () => {
  const before = structuredClone(fixture);
  const model = compileProviderAccess(fixture);
  const old = projectLegacy(model);
  (old.accounts[1] as Record<string, unknown>).region = 'changed';
  assert.equal(projectLegacy(model).accounts[1]!.region, 'cn');
  assert.deepEqual(fixture, before);
});

test('fixed old-id mapping is independent of list order or display/URL changes', () => {
  const first = compileProviderAccess(fixture);
  const second = compileProviderAccess({ ...fixture, accounts: [...fixture.accounts].reverse().map(item => ({ ...item, label: 'Renamed' })) });
  assert.deepEqual(first.bindings.map(item => item.id).sort(), second.bindings.map(item => item.id).sort());
  assert.deepEqual(first.sources.filter(item => item.legacyRefs!.accountIds.length).map(item => item.id).sort(), second.sources.filter(item => item.legacyRefs!.accountIds.length).map(item => item.id).sort());
  const directoryInput = { accounts: [], quotaCards: {}, providerIds: [], relayDirectoryAccounts: [{ id: 'stable-entry', provider: 'relay', baseURL: 'https://old.example/v1' }] };
  const directory = compileProviderAccess(directoryInput);
  const moved = compileProviderAccess({ ...directoryInput, relayDirectoryAccounts: [{ ...directoryInput.relayDirectoryAccounts[0]!, baseURL: 'https://new.example/v2', displayName: 'New label' }] });
  assert.equal(directory.sources[0]!.id, moved.sources[0]!.id);
  assert.equal(directory.sources[0]!.inference[0]!.connectionId, moved.sources[0]!.inference[0]!.connectionId);
});
