import assert from 'node:assert/strict';
import test from 'node:test';
import { accountsFromProviderSettings, type ProviderSettingsAddress } from '../src/provider-settings-directory.js';
import { buildRelayDirectory } from '../src/relay-directory.js';

const address = (provider: string): ProviderSettingsAddress => ({ provider, settingsNs: 'native', settingsPath: ['providers', provider] });

test('native settings automatically groups example-relay and example-alt-relay without any relay declaration', () => {
  const routes = {
    'example-relay': { displayName: 'example-relay · Gemini', baseURL: 'https://relay.example.invalid/v1', api: 'openai-completions', apiKeyEnv: 'EXAMPLE_RELAY_API_KEY', models: [{ id: 'gemini-4-argon-medium' }] },
    'example-relay-gpt': { displayName: 'example-relay', baseURL: 'https://relay.example.invalid/v1', api: 'openai-responses', apiKeyEnv: 'EXAMPLE_RELAY_GPT_API_KEY', models: [{ id: 'gpt-6.1-sol' }] },
    'example-alt-relay': { baseURL: 'https://relay-alt.example.invalid/v1', api: 'openai-completions', apiKeyEnv: 'EXAMPLE_ALT_RELAY_API_KEY', models: [{ id: 'gemini-4-argon-medium' }] },
    'example-alt-relay-responses': { baseURL: 'https://relay-alt.example.invalid/v1', api: 'openai-responses', apiKeyEnv: 'EXAMPLE_ALT_RELAY_API_KEY', models: [{ id: 'gpt-6-astra' }] },
    'example-alt-relay-anthropic': { baseURL: 'https://relay-alt.example.invalid/v1', api: 'anthropic-messages', apiKeyEnv: 'EXAMPLE_ALT_RELAY_API_KEY', models: [{ id: 'claude-opus-5-5' }] },
  };
  const providers = Object.keys(routes).map(id => ({ id, name: id }));
  const directory = providers.map(provider => address(provider.id));
  const inputs = accountsFromProviderSettings(providers, directory, [{ ns: 'native', value: { providers: routes } }], []);
  const groups = buildRelayDirectory(providers, inputs, [], directory);
  assert.equal(groups.length, 2);
  assert.equal(groups.find(group => group.name === 'relay.example.invalid')?.accounts.length, 2);
  const alternateRelay = groups.find(group => group.name === 'relay-alt.example.invalid')!;
  assert.equal(alternateRelay.accounts.length, 1);
  assert.equal(alternateRelay.accounts[0]!.channels.length, 3);
  assert.deepEqual(alternateRelay.accounts[0]!.services.map(service => service.label), ['Claude', 'Gemini', 'GPT']);
  assert.doesNotMatch(JSON.stringify(groups), /EXAMPLE_RELAY_API_KEY|EXAMPLE_ALT_RELAY_API_KEY/);
});

test('CPA gateway uses five legacy account identities and never adds a sixth native account', () => {
  const providers = [{ id: 'anthropic', name: 'Claude CPA' }];
  const directory = [address('anthropic')];
  const bindings = ['claude-cpa', 'cpa-second', 'cpa-third', 'cpa-fourth', 'cpa-account-5'].map((id, index) => ({ id, provider: 'claude-cpa', label: `CPA ${index + 1}` }));
  const inputs = accountsFromProviderSettings(providers, directory, [{ ns: 'native', value: { providers: { anthropic: { baseURL: 'http://127.0.0.1:8017', apiKeyEnv: 'GATEWAY_REF', models: [{ id: 'claude-opus-5-5' }] } } } }], bindings);
  assert.equal(inputs.length, bindings.length);
  assert.ok(inputs.every(input => !Object.hasOwn(input, 'credentialRef')));
  const groups = buildRelayDirectory(providers, inputs, [], directory);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.accounts.length, 5);
  assert.deepEqual(groups[0]!.accounts.map(account => account.id), bindings.map(binding => binding.id));
});

test('optional override supplies only missing DeepSeek endpoints and groups the two native adapters', () => {
  const providers = [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'deepseek-account', name: 'DeepSeek Account' }];
  const directory = [address('deepseek-official'), { ...address('deepseek-account'), settingsNs: 'account' }];
  const inputs = accountsFromProviderSettings(providers, directory, [
    { ns: 'native', value: { providers: { 'deepseek-official': { apiKeyEnv: 'DEEPSEEK_API_KEY' } } } },
    { ns: 'account', value: {} },
  ], [], [
    { id: 'deepseek-official', provider: 'deepseek-official', relayName: 'DeepSeek', relayGroupId: 'deepseek-main', baseURL: 'https://api.deepseek.com/anthropic' },
    { id: 'deepseek-account', provider: 'deepseek-account', relayName: 'DeepSeek', relayGroupId: 'deepseek-main', baseURL: 'https://api.deepseek.com/anthropic', models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }] },
  ]);
  const groups = buildRelayDirectory(providers, inputs, [], directory);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.name, 'DeepSeek');
  assert.equal(groups[0]!.accounts.length, 2);
});

test('arbitrary new OpenAI-compatible provider automatically appears and derives services from its own models', () => {
  const providers = [{ id: 'new-company' }];
  const directory = [address('new-company')];
  const inputs = accountsFromProviderSettings(providers, directory, [{ ns: 'native', value: { providers: { 'new-company': { baseURL: 'https://new.example/team/v1', api: 'openai-completions', apiKeyEnv: 'NEW_COMPANY_REF', models: [{ id: 'gemini-example', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }] } } } }], []);
  const groups = buildRelayDirectory(providers, inputs, [], directory);
  assert.equal(groups[0]!.baseURL, 'https://new.example/team/v1');
  assert.equal(groups[0]!.accounts[0]!.services[0]!.label, 'Gemini');
  assert.deepEqual(groups[0]!.accounts[0]!.capabilities[0]!.efforts, ['low', 'medium', 'high']);
});


test('native auth environment defaults alone leave built-in providers unconfigured', () => {
  const providers = ['empty', 'ref', 'models'].map(id => ({ id }));
  const directory = providers.map(({ id }) => ({ ...address(id), defaultBaseURL: `https://${id}.example/v1`, nativeAuth: { env: ['BUILTIN_DEFAULT_REF'], oauth: false } }));
  const inputs = accountsFromProviderSettings(providers, directory, [{ ns: 'native', value: { providers: {
    ref: { apiKeyEnv: 'EXPLICIT_REF' }, models: { models: [{ id: 'custom' }] },
  } } }], []);
  assert.equal(inputs.find(input => input.provider === 'ref')?.credentialRef, 'EXPLICIT_REF');
  assert.equal(inputs.find(input => input.provider === 'empty')?.credentialRef, 'BUILTIN_DEFAULT_REF');
  const groups = buildRelayDirectory(providers, inputs, [], directory);
  assert.equal(groups.find(group => group.name === 'empty.example')!.accounts[0]!.configured, false);
  assert.equal(groups.find(group => group.name === 'ref.example')!.accounts[0]!.configured, true);
  assert.equal(groups.find(group => group.name === 'models.example')!.accounts[0]!.configured, true);
});


test('expert routes, child model pools and remembered model sources preserve providers with native auth defaults', () => {
  const ids = ['deepseek-official', 'minimax-cn', 'zai-coding-cn', 'xiaomi-token-plan-cn', 'volcengine-token-plan', 'dashscope-token-plan', 'baseten'];
  const providers = ids.map(id => ({ id }));
  const directory = ids.map(id => ({ ...address(id), nativeAuth: { env: ['DEFAULT_REF'], oauth: false }, defaultBaseURL: `https://${id}.example` }));
  const inputs = accountsFromProviderSettings(providers, directory, [{ ns: 'vsp', value: {
    expertRouting: { roles: { executor: { provider: ids[0], model: 'm' }, writer: { provider: ids[1], model: 'm' } } },
    allowedModels: ids.slice(2, 5).map(provider => ({ provider, model: 'm' })),
    modelPreferences: { sources: { remembered: JSON.stringify([ids[5], 'm']) } },
  } }], []);
  assert.ok(inputs.filter(input => input.provider !== 'baseten').every(input => input.configured));
  assert.equal(inputs.find(input => input.provider === 'baseten')!.configured, false);
});
