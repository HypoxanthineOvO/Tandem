import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelDisplayName, providerDisplayName } from '../src/model-display-name.js';
import { buildCanonicalGroups, displayIdentity, searchCanonicalGroups, selectionForDraft } from '../src/client/model-catalog.js';
import { routeLabel } from '../src/client/route-visibility-data.js';
import { quotaCard } from '../src/quota-cards.js';
import { loadDelegationCatalog } from '../src/delegation.js';

const examples = [
  ['gpt-6.1-sol', 'GPT 6.1 Sol'], ['gpt-6-astra', 'GPT 6 Astra'],
  ['claude-fable-5-1', 'Claude Fable 5.1'], ['claude-opus-5-5', 'Claude Opus 5.5'],
  ['claude-sonnet-5-1', 'Claude Sonnet 5.1'], ['gemini-4-argon-medium', 'Gemini 4 Argon Medium'],
  ['deepseek-flash', 'DeepSeek Flash'], ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
  ['glm-5.3', 'GLM 5.3'], ['k3.1-pro', 'Kimi K3.1 Pro'], ['kimi-for-coding', 'Kimi for Coding'],
  ['qwen3.8-max', 'Qwen 3.8 Max'], ['MiniMax-M3', 'MiniMax M3'], ['mimo-v2.6-pro', 'MiMo V2.6 Pro'],
  ['doubao-seed-2.1-pro', 'Doubao Seed 2.1 Pro'], ['swe-2', 'SWE 2'], ['ernie', 'ERNIE'],
  ['new_model-api-7.2', 'New Model API 7.2'], ['unknown-5-5', 'Unknown 5 5'], ['constructor', 'Constructor'],
  ['gpt-6-1-sol', 'GPT 6.1 Sol'], ['deepseek-v4-1-flash', 'DeepSeek V4.1 Flash'],
  ['kimi-k3-1-pro', 'Kimi K3.1 Pro'], ['glm-5-3', 'GLM 5.3'],
] as const;
for (const [id, expected] of examples) test(`formats ${id}`, () => assert.equal(modelDisplayName(id), expected));

test('strips nested provider, CPA and vendor prefixes only for presentation', () => {
  for (const prefix of ['openai-codex/', 'provider/cpa12/vendor/', 'anthropic/cpa5/anthropic/']) {
    assert.equal(modelDisplayName(`${prefix}claude-opus-5-5`), 'Claude Opus 5.5');
  }
  assert.equal(modelDisplayName('  custom/vendor/new_model-api-7.2  '), 'New Model API 7.2');
});

test('joins only the first recognized version slot, preserving dates and later numeric suffixes', () => {
  for (const [id, expected] of [
    ['claude-opus-5-5-20251115', 'Claude Opus 5.5 20251115'],
    ['claude-opus-5-5-2025-11-15', 'Claude Opus 5.5 2025 11 15'],
    ['claude-opus-5-20251115', 'Claude Opus 5 20251115'],
    ['gemini-2025-11-15', 'Gemini 2025 11 15'],
    ['deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017'],
    ['gpt-6-sol-11-15', 'GPT 6 Sol 11 15'],
  ]) assert.equal(modelDisplayName(id), expected);
});

test('explicit displayName, then name, wins over generation for uncanonicalized models', () => {
  const id = 'gpt-6.1-sol';
  assert.equal(modelDisplayName(id, { displayName: '自定义 Sol', name: 'Other label' }), '自定义 Sol');
  assert.equal(modelDisplayName(id, { displayName: id, name: 'Custom Sol' }), 'Custom Sol');
  assert.equal(modelDisplayName(id, { displayName: ' ', name: id }), 'GPT 6.1 Sol');
  // Identity displays keep the canonical model name; provider labels stay on the source row.
  assert.equal(displayIdentity('openai-codex', id, 'Custom Sol').name, 'GPT 6.1 Sol');
  assert.equal(displayIdentity('openai-codex', 'custom-sol', 'Custom Sol').name, 'Custom Sol');
  assert.equal(modelDisplayName(id, { name: ' GPT 原样 ' }), ' GPT 原样 ');
});

test('a stored name that only title-cases the id tokens is regenerated', () => {
  assert.equal(modelDisplayName('local/anthropic/claude-fable-5-1', { name: 'Claude Fable 5 1' }), 'Claude Fable 5.1');
  assert.equal(modelDisplayName('local/anthropic/cpa2%2Fclaude-fable-5-1', { name: 'Claude Fable 5 1' }), 'Claude Fable 5.1');
  assert.equal(modelDisplayName('claude-haiku-4-5-20251001', { name: 'Claude Haiku 4.5 20251001' }), 'Claude Haiku 4.5 20251001');
  assert.equal(providerDisplayName('minimax-cn'), 'MiniMax · API');
});

test('provider mapping and generic names preserve configured labels', () => {
  for (const [id, expected] of [
    ['openai-codex', 'ChatGPT · Codex'], ['example-relay-gpt', 'Example Relay GPT'],
    ['deepseek-official', 'DeepSeek · API'], ['zai-coding-cn', '智谱 · GLM Coding'], ['example-alt-relay', 'Example Alt Relay'],
    ['new-api-provider', 'New API Provider'],
  ]) {
    assert.equal(providerDisplayName(id), expected);
    assert.equal(providerDisplayName(id, id), expected);
    assert.equal(providerDisplayName(id, { displayName: '我的渠道', name: 'Other' }), '我的渠道');
  }
});

test('catalog honors source metadata, supports both searches, and keeps wire selection untouched', () => {
  const raw = 'provider/cpa5/openai/gpt-6.1-sol';
  const groups = buildCanonicalGroups([{ id: 'example-relay-gpt', displayName: '私有渠道', models: [{ id: raw, displayName: '我的 Sol', name: raw }] }]);
  // A nested gateway id that never canonicalizes keeps the advertised label;
  // the plain featured id owns the canonical name (merged case below).
  assert.equal(groups[0]!.name, '我的 Sol');
  assert.equal(groups[0]!.sources[0]!.providerName, '私有渠道');
  for (const query of [raw, '我的 Sol', 'GPT 6.1 Sol', '@example-relay-gpt', '@私有渠道']) assert.equal(searchCanonicalGroups(groups, query).length, 1);
  const source = groups[0]!.sources[0]!;
  assert.deepEqual(selectionForDraft({ model: groups[0]!.id, source: source.key }, groups), { provider: 'example-relay-gpt', model: raw });
  const merged = buildCanonicalGroups([
    { id: 'p1', models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }] },
    { id: 'p2', models: [{ id: 'gpt-6.1-sol', name: '人工 Sol' }] },
  ]);
  assert.equal(merged[0]!.name, 'GPT 6.1 Sol');
});

test('route and quota projections format labels without mutating their identifiers', () => {
  const route = { provider: 'example-relay-gpt', model: 'gpt-6.1-sol', reasoningEffort: 'high' };
  const before = structuredClone(route);
  assert.equal(routeLabel(route), 'GPT 6.1 Sol · example-relay-gpt · high');
  assert.deepEqual(route, before);
  const card = quotaCard({ id: 'quota1', provider: 'openai-codex' }, {});
  assert.equal(card.name, 'ChatGPT · Codex'); assert.equal(card.provider, 'openai-codex');
  assert.equal(quotaCard({ id: 'quota1', provider: 'openai-codex', label: '我的卡' }, {}).name, '我的卡');
});

test('server delegation catalog preserves upstream labels and formats raw/missing names', async () => {
  const ids = ['gpt-6.1-sol', 'k3.1-pro', 'deepseek-flash'];
  const result = await loadDelegationCatalog({
    listProviders: () => [{ id: 'p' }],
    listModels: async () => ids.map((id, index) => ({ provider: 'p', id, name: index === 0 ? id : undefined, displayName: index === 2 ? '人工 Flash' : undefined })),
    resolveModelInfo: async (provider, id) => ({ provider, id }),
  });
  assert.deepEqual(result.models.map(row => row.name), ['GPT 6.1 Sol', 'Kimi K3.1 Pro', '人工 Flash']);
  assert.deepEqual(result.models.map(row => row.model), ids);
});

test('raw canonical Gemini Argon metadata is humanized without changing its wire id', () => {
  const wire = 'gemini-4-argon-medium';
  assert.equal(modelDisplayName(wire, 'gemini-4-argon'), 'Gemini 4 Argon');
  assert.equal(modelDisplayName(wire, 'My Argon'), 'My Argon');
  assert.equal(wire, 'gemini-4-argon-medium');
});
