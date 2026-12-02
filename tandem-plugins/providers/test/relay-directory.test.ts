import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRelayDirectory, MODEL_ID_EFFORT_PREVIEW, normalizeRelayBaseURL } from '../src/relay-directory.js';

test('accounts with separate keys on the same normalized URL share one relay, not one account', () => {
  const groups = buildRelayDirectory([{ id: 'relay-a' }], [
    { id: 'key-a', provider: 'relay-a', baseURL: 'https://relay.example/v1/', credentialRef: 'KEY_A' },
    { id: 'key-b', provider: 'relay-a', baseURL: 'https://relay.example/v1', credentialRef: 'KEY_B' },
  ], []);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.accounts.map(account => account.id), ['key-a', 'key-b']);
  assert.equal(groups[0]!.baseURL, 'https://relay.example/v1');
});

test('same credential binding with different protocols is one account with separate channels', () => {
  const groups = buildRelayDirectory([{ id: 'chat' }, { id: 'responses' }], [
    { id: 'account-chat', provider: 'chat', baseURL: 'https://relay.example/v1', protocol: 'openai-completions', credentialRef: 'RELAY_KEY' },
    { id: 'account-responses', provider: 'responses', baseURL: 'https://relay.example/v1', protocol: 'openai-responses', credentialRef: 'RELAY_KEY' },
  ], []);
  assert.equal(groups[0]!.accounts.length, 1);
  assert.deepEqual(groups[0]!.accounts[0]!.channels, ['openai-completions', 'openai-responses']);
});

test('same host declarations group real example-alt-relay protocols into one account and catalog-derived services', () => {
  const providers = [{ id: 'example-alt-relay' }, { id: 'example-alt-relay-responses' }, { id: 'example-alt-relay-anthropic' }];
  const accounts = providers.map(({ id }) => ({
    id: 'example-alt-relay-account', provider: id, relayName: 'example-alt-relay', baseURL: 'https://relay-alt.example.invalid/v1', credentialRef: 'EXAMPLE_ALT_RELAY_API_KEY', protocol: id,
    models: [{ id: id === 'example-alt-relay' ? 'glm-5.3' : id === 'example-alt-relay-responses' ? 'gpt-6-astra' : 'claude-opus-5-5' }],
  }));
  const groups = buildRelayDirectory(providers, accounts, []);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.name, 'example-alt-relay');
  assert.equal(groups[0]!.accounts.length, 1);
  assert.deepEqual(groups[0]!.accounts[0]!.services.map(service => service.label), ['Claude', 'GLM', 'GPT']);
  assert.equal(groups[0]!.accounts[0]!.channels.length, 3);
});

test('example-relay account keys stay distinct under one relay title', () => {
  const groups = buildRelayDirectory([{ id: 'example-relay-gpt' }, { id: 'example-relay' }], [
    { id: 'example-relay-gpt', provider: 'example-relay-gpt', label: 'GPT', relayName: 'example-relay', baseURL: 'https://relay.example.invalid/v1', credentialRef: 'EXAMPLE_RELAY_GPT_API_KEY', models: [{ id: 'gpt-6.1-sol' }] },
    { id: 'example-relay', provider: 'example-relay', label: 'Gemini', relayName: 'example-relay', baseURL: 'https://relay.example.invalid/v1', credentialRef: 'EXAMPLE_RELAY_API_KEY', models: [{ id: 'gemini-4-argon-medium' }] },
  ], []);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.name, 'example-relay');
  assert.deepEqual(groups[0]!.accounts.map(account => account.label), ['GPT', 'Gemini']);
  assert.deepEqual(groups[0]!.accounts.map(account => account.services[0]?.label), ['GPT', 'Gemini']);
});

test('CPA account IDs remain separate within the explicitly configured gateway URL', () => {
  const providers = [{ id: 'anthropic', name: 'Claude · CPA' }];
  const accounts = ['claude-cpa', 'cpa-second', 'cpa-third', 'cpa-fourth', 'cpa-account-5'].map(id => ({
    id, provider: 'anthropic', label: id, relayName: 'Claude CPA', baseURL: 'http://127.0.0.1:8017', protocol: 'anthropic-messages', models: [{ id: 'claude-opus-5-5' }],
  }));
  const groups = buildRelayDirectory(providers, accounts, []);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.name, 'Claude CPA');
  assert.equal(groups[0]!.accounts.length, 5);
  assert.ok(groups[0]!.accounts.every(account => account.services.some(service => service.label === 'Claude')));
});

test('unconfigured providers do not silently become relay groups named after provider IDs', () => {
  const groups = buildRelayDirectory([{ id: 'new-unconfigured', name: 'New provider' }], [], []);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.name, 'Endpoint not declared');
  assert.equal(groups[0]!.baseURL, undefined);
  assert.equal(groups[0]!.accounts[0]!.label, 'New provider');
});

test('new provider appears from the native directory without a provider-specific UI entry', () => {
  const groups = buildRelayDirectory([{ id: 'brand-new-route', name: 'Gateway' }], [], [
    { provider: 'brand-new-route', id: 'claude-sonnet', name: 'Claude Sonnet 5' },
  ], [{ provider: 'brand-new-route', defaultBaseURL: 'https://gateway.example/v1' }]);
  assert.equal(groups[0]!.accounts[0]!.provider, 'brand-new-route');
  assert.deepEqual(groups[0]!.accounts[0]!.services.map(service => service.label), ['Claude']);
  assert.equal(groups[0]!.accounts[0]!.capabilities[0]!.model, 'claude-sonnet');
});

test('URL normalization strips userinfo and query secrets but keeps protocol, port, and path identity', () => {
  assert.equal(normalizeRelayBaseURL('https://user:secret@relay.example:8443/team/v1/?token=hidden#frag'), 'https://relay.example:8443/team/v1');
  assert.notEqual(normalizeRelayBaseURL('https://relay.example/v1'), normalizeRelayBaseURL('http://relay.example/v1'));
  assert.notEqual(normalizeRelayBaseURL('https://relay.example/a'), normalizeRelayBaseURL('https://relay.example/b'));
});

test('Argon preview maps low, medium, and high to model IDs without enabling dispatch', () => {
  const argon = MODEL_ID_EFFORT_PREVIEW.models[0]!;
  assert.equal(argon.dispatch.mode, 'model-id');
  assert.deepEqual(Object.keys(argon.dispatch.variants), ['low', 'medium', 'high']);
  assert.equal(argon.dispatch.variants.high.upstreamModel, 'gemini-4-argon-high');
  assert.equal(argon.dispatch.reasoningParameter, 'omit');
});


test('local relay titles use common account name prefixes and first provider display name', () => {
  const groups = buildRelayDirectory([{ id: 'messages', name: 'Messages Gateway' }, { id: 'chat', name: 'AGY 网关' }], [
    { id: 'card-1', provider: 'messages', label: 'Claude · CPA 1', baseURL: 'http://127.0.0.1:8017' },
    { id: 'card-2', provider: 'messages', label: 'Claude · CPA 2', baseURL: 'http://127.0.0.1:8017' },
    { id: 'chat', provider: 'chat', label: 'Gemini account', baseURL: 'http://localhost:24019/v1' },
  ], []);
  assert.equal(groups[0]!.name, 'Claude CPA');
  assert.equal(groups[1]!.name, 'AGY 网关');
  assert.equal(groups[0]!.baseURL, 'http://127.0.0.1:8017/');
});

test('explicit displayName wins over legacy relayName and local-title inference regardless of order', () => {
  const groups = buildRelayDirectory([{ id: 'local', name: 'Gateway' }], [
    { id: 'a', provider: 'local', label: 'Shared 1', baseURL: 'http://[::1]:8000', relayName: 'Old label' },
    { id: 'b', provider: 'local', label: 'Shared 2', baseURL: 'http://[::1]:8000', displayName: 'My gateway', relayName: 'Legacy label' },
  ], []);
  assert.equal(groups[0]!.name, 'My gateway');
  const reverse = buildRelayDirectory([{ id: 'local', name: 'Gateway' }], [
    { id: 'a', provider: 'local', baseURL: 'http://localhost:8000', displayName: 'First explicit' },
    { id: 'b', provider: 'local', baseURL: 'http://localhost:8000', relayName: 'Later legacy' },
  ], []);
  assert.equal(reverse[0]!.name, 'First explicit');
});
