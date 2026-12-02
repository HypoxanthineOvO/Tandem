import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FEATURED_MODELS, beginModelChoice, buildCanonicalGroups, catalogSelection, chooseModelSource, confirmModelChoice,
  defaultModelPreferences, displayEffortForSelection, displayGroupForSelection, displayIdentity, normalizeModelPreferences, preferredSource, rememberModelChoice,
  searchCanonicalGroups, selectableEfforts, selectionForDraft, sourceKey,
  type ModelChoiceDraft, type ModelProviderGroup, type ModelSelection,
} from '../src/client/model-catalog.js';

const reasoning = { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' };
const catalog: ModelProviderGroup[] = [
  { id: 'example-alt-relay-responses', name: 'example-alt-relay · Responses', models: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', reasoning }] },
  { id: 'openai-codex', name: 'ChatGPT · Codex', models: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', reasoning }] },
  { id: 'devin', name: 'Devin', models: [{ id: 'gpt-6-1-sol', name: 'GPT 6.1 Sol', reasoning }] },
];

test('aggregates explicit cross-provider aliases without changing wire IDs or source labels', () => {
  const groups = buildCanonicalGroups(catalog);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, 'gpt-6-1-sol');
  assert.equal(groups[0].company, 'OpenAI');
  assert.deepEqual(groups[0].sources.map(source => [source.provider, source.model.id]), [['openai-codex', 'gpt-6.1-sol'], ['devin', 'gpt-6-1-sol'], ['example-alt-relay-responses', 'gpt-6.1-sol']]);
  const cpa = buildCanonicalGroups([{ id: 'anthropic', name: 'Claude · CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] }]);
  assert.equal(cpa[0].sources[0].providerName, 'Claude · CPA');
});

test('keeps Flash, Pro, fast, highspeed, context and numeric-version variants distinct', () => {
  const ids = ['claude-opus-5-5', 'claude-opus-5-5-fast', 'claude-opus-5-5-1m', 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-pro', 'k3.1-pro', 'k3.1-pro-highspeed', 'gpt-6.1-sol', 'gpt-6.10-sol'];
  const groups = buildCanonicalGroups([
    { id: 'openai-codex', name: 'Fixture', models: ids.filter(id => id.startsWith('gpt')).map(id => ({ id, name: id })) },
    { id: 'anthropic', name: 'Fixture', models: ids.filter(id => id.startsWith('claude')).map(id => ({ id, name: id })) },
    { id: 'fixture', name: 'Fixture', models: ids.filter(id => !id.startsWith('gpt') && !id.startsWith('claude')).map(id => ({ id, name: id })) },
  ]);
  assert.equal(groups.length, ids.length);
  assert.ok(groups.find(group => group.id === 'kimi-k3-1-pro'));
  assert.ok(groups.find(group => group.name === 'Kimi K3.1 Pro Highspeed' && group.company === 'Moonshot'));
});

test('the verified example-alt-relay 1017 Flash aliases join V4.1 while V4 stays separate', () => {
  const groups = buildCanonicalGroups([
    { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash 1017' }, { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' }, { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }] },
    { id: 'devin', name: 'Devin', models: [{ id: 'deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash' }] },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.find(group => group.id === 'deepseek-v4-1-flash')?.sources.map(source => source.model.id), ['deepseek-v4-1-flash', 'deepseek-flash', 'deepseek-v4.1-flash']);
});

test('normalizes known vendor prefixes, Kimi IDs and dated Claude snapshots only', () => {
  const groups = buildCanonicalGroups([{ id: 'anthropic', name: 'Fixture', models: [
    { id: 'k3', name: 'Kimi K3' }, { id: 'moonshotai/kimi-k3', name: 'Kimi K3' },
    { id: 'anthropic/claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' }, { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    { id: 'custom/claude-haiku-4-5', name: 'Claude Haiku 4.5' }, { id: 'custom-claude-haiku-4-5', name: 'Claude Haiku 4.5' },
  ] }]);
  assert.equal(groups.length, 4);
  assert.equal(groups.find(group => group.id === 'Moonshot/kimi-k3')?.sources.length, 2);
  assert.equal(groups.find(group => group.id === 'Anthropic/claude-haiku-4-5')?.sources.length, 2);
});

test('does not invent Kimi K3.1 Pro from K3 or promote an unversioned DeepSeek alias without evidence', () => {
  const groups = buildCanonicalGroups([{ id: 'kimi-coding', name: 'Kimi', models: [{ id: 'k3', name: 'Kimi K3' }] }, { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }]);
  assert.ok(!groups.some(group => group.id === 'kimi-k3-1-pro'));
  assert.ok(!groups.some(group => group.id === 'deepseek-v4-1-flash'));
  assert.equal(FEATURED_MODELS.find(model => model.id === 'kimi-k3-1-pro')?.name, 'Kimi K3.1 Pro');
  const verified = buildCanonicalGroups([{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] }]);
  assert.equal(verified[0].id, 'deepseek-v4-1-flash');
});

test('search includes company, displayed name, raw aliases and @Provider while retaining exact sources', () => {
  const groups = buildCanonicalGroups(catalog);
  const found = searchCanonicalGroups(groups, 'OpenAI 6.1 @codex');
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].sources.map(source => source.provider), ['openai-codex']);
  assert.equal(searchCanonicalGroups(groups, 'gpt-6-1 @devin').length, 1);
  assert.equal(searchCanonicalGroups(groups, '@nonexistent').length, 0);
});

test('registered explicit relay preferences and current selections outrank default subscription routes', () => {
  const group = buildCanonicalGroups(catalog)[0];
  const preferences = defaultModelPreferences();
  assert.equal(preferredSource(group, preferences)?.provider, 'openai-codex');
  preferences.sources[group.id] = sourceKey('example-alt-relay-responses', 'gpt-6.1-sol');
  assert.equal(preferredSource(group, preferences, { provider: 'example-alt-relay-responses', model: 'gpt-6.1-sol' })?.provider, 'example-alt-relay-responses');
  preferences.sources[group.id] = sourceKey('deleted-provider', 'gpt-6.1-sol');
  assert.equal(preferredSource(group, preferences)?.provider, 'openai-codex');
});

test('model and source navigation are inert; cancelling never calls selectModel or writes preferences', async () => {
  const groups = buildCanonicalGroups(catalog), preferences = defaultModelPreferences();
  const before = structuredClone(preferences), current: ModelSelection = { provider: 'existing', model: 'existing', reasoningEffort: 'high' };
  const calls: ModelSelection[] = [];
  let draft: ModelChoiceDraft | null = beginModelChoice(groups[0]);
  assert.throws(() => selectionForDraft(draft, groups), /sourceUnavailable/);
  draft = chooseModelSource(draft, groups[0], sourceKey('openai-codex', 'gpt-6.1-sol'), preferences, current);
  assert.equal(calls.length, 0);
  draft = null;
  await assert.rejects(confirmModelChoice(draft, groups, selection => { calls.push(selection); }), /sourceUnavailable/);
  assert.equal(calls.length, 0);
  assert.deepEqual(preferences, before);
  assert.deepEqual(current, { provider: 'existing', model: 'existing', reasoningEffort: 'high' });
});

test('final confirmation submits precisely one complete native selection and stores effort by route', async () => {
  const groups = buildCanonicalGroups(catalog), preferences = defaultModelPreferences();
  preferences.efforts[sourceKey('openai-codex', 'gpt-6.1-sol')] = 'low';
  const draft = chooseModelSource(beginModelChoice(groups[0]), groups[0], sourceKey('openai-codex', 'gpt-6.1-sol'), preferences);
  const calls: ModelSelection[] = [];
  const selection = await confirmModelChoice(draft, groups, selection => { calls.push(selection); });
  assert.deepEqual(calls, [{ provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'low' }]);
  const remembered = rememberModelChoice(preferences, groups[0].id, selection);
  assert.equal(remembered.sources[groups[0].id], sourceKey('openai-codex', 'gpt-6.1-sol'));
  assert.equal(remembered.efforts[sourceKey('devin', 'gpt-6-1-sol')], undefined);
  assert.deepEqual(remembered.starred, preferences.starred);
});

test('Off is excluded, current session effort is retained, and stale catalog selections are rejected', async () => {
  const groups = buildCanonicalGroups(catalog), group = groups[0], preferences = defaultModelPreferences();
  const key = sourceKey('openai-codex', 'gpt-6.1-sol');
  preferences.efforts[key] = 'off';
  assert.deepEqual(selectableEfforts(group.sources[0]).map(effort => effort.id), ['low', 'high']);
  const current = { provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'low' };
  const draft = chooseModelSource(beginModelChoice(group), group, key, preferences, current);
  assert.equal(draft.effort, 'low');
  assert.throws(() => selectionForDraft({ ...draft, effort: 'off' }, groups), /effortUnavailable/);
  let calls = 0;
  await assert.rejects(confirmModelChoice(draft, [{ ...group, sources: group.sources.filter(source => source.key !== key) }], () => { calls++; }), /sourceUnavailable/);
  assert.equal(calls, 0);
});

test('default-effort-only fallback selection explicitly omits effort', async () => {
  const groups = buildCanonicalGroups(catalog), preferences = defaultModelPreferences();
  const draft = chooseModelSource(beginModelChoice(groups[0]), groups[0], sourceKey('openai-codex', 'gpt-6.1-sol'), preferences);
  const selection = await confirmModelChoice(draft, groups, () => {}, true);
  assert.deepEqual(selection, { provider: 'openai-codex', model: 'gpt-6.1-sol' });
});

test('only nonreasoning models omit effort; malformed preference storage falls back to seven real-name slots', () => {
  const groups = buildCanonicalGroups([{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }]);
  const draft = chooseModelSource(beginModelChoice(groups[0]), groups[0], groups[0].sources[0].key, defaultModelPreferences());
  assert.deepEqual(selectionForDraft(draft, groups), { provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(normalizeModelPreferences({ version: 99 }).starred.length, 7);
  assert.deepEqual(normalizeModelPreferences({ version: 1, starred: [42, 'gpt-6-astra', 'gpt-6-astra'], sources: null, efforts: [] }).starred, ['gpt-6-astra']);
});


test('registered foreign routes remain available on custom providers', () => {
  const groups = buildCanonicalGroups([{ id: 'devin', name: 'Devin', models: [
    { id: 'google/gemini-4-argon', name: 'Gemini 4 Argon' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'swe-2', name: 'SWE 2' },
    { id: 'deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash' },
  ] }]);
  assert.equal(groups.length, 4);
  assert.ok(groups.some(group => group.company === 'Cognition' && group.sources[0]?.model.id === 'swe-2'));
  assert.equal(preferredSource(groups[0], defaultModelPreferences())?.provider, 'devin');
  const preferences = normalizeModelPreferences({ version: 1, sources: {
    'claude-opus-5-5': sourceKey('devin', 'claude-opus-5-5'),
    'gemini-4-argon': sourceKey('devin', 'google/gemini-4-argon'),
    'gpt-6-1-sol': sourceKey('openai-codex', 'gpt-6.1-sol'),
  } });
  assert.equal(preferences.sources['claude-opus-5-5'], sourceKey('devin', 'claude-opus-5-5'));
  assert.equal(preferences.sources['gemini-4-argon'], sourceKey('devin', 'google/gemini-4-argon'));
  assert.equal(preferences.sources['gpt-6-1-sol'], sourceKey('openai-codex', 'gpt-6.1-sol'));
  const stale = { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', company: 'Anthropic', sources: [{
    key: sourceKey('devin', 'claude-opus-5-5'), provider: 'devin', providerName: 'Devin', model: { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  }] };
  assert.equal(preferredSource(stale, preferences)?.provider, 'devin');
  assert.equal(chooseModelSource({ model: stale.id }, stale, stale.sources[0].key, preferences).source, stale.sources[0].key);
  assert.deepEqual(selectionForDraft({ model: stale.id, source: stale.sources[0].key }, [stale]), {provider:'devin',model:stale.id});
});

test('Claude defaults to CPA but retains a chosen registered relay, including without subscription source', () => {
  const groups = buildCanonicalGroups([
    { id: 'example-alt-relay-anthropic', name: 'example-alt-relay', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
    { id: 'anthropic', name: 'Claude · CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
  ]);
  const preferences = defaultModelPreferences();
  preferences.sources[groups[0].id] = sourceKey('example-alt-relay-anthropic', 'claude-opus-5-5');
  assert.equal(preferredSource(groups[0], preferences)?.provider, 'example-alt-relay-anthropic');
  assert.equal(preferredSource({ ...groups[0], sources: groups[0].sources.filter(source => source.provider !== 'anthropic') }, preferences)?.provider, 'example-alt-relay-anthropic');
  assert.equal(buildCanonicalGroups(catalog.filter(group => group.id !== 'openai-codex')).length, 1);
});

test('domestic models default to official sources and preserve an explicitly saved relay choice', () => {
  for (const [id, official] of [
    ['kimi-k3-1-pro', 'kimi-coding'], ['glm-5-3', 'zai-coding-cn'], ['deepseek-v4-1-flash', 'deepseek'],
    ['minimax-m3', 'minimax-cn'], ['mimo-v3', 'xiaomi-token-plan-cn'],
  ]) {
    const groups = buildCanonicalGroups([
      { id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id, name: id }] },
      { id: official, name: official, models: [{ id, name: id }] },
    ]);
    const preferences = defaultModelPreferences();
    assert.equal(groups[0].sources[0].provider, official);
    assert.equal(preferredSource(groups[0], preferences)?.provider, official);
    preferences.sources[groups[0].id] = sourceKey('example-alt-relay', id);
    assert.equal(preferredSource(groups[0], preferences)?.provider, 'example-alt-relay');
    preferences.sources[groups[0].id] = sourceKey('removed-provider', id);
    assert.equal(preferredSource(groups[0], preferences)?.provider, official);
    assert.equal(preferredSource({ ...groups[0], sources: groups[0].sources.filter(source => source.provider !== official) }, preferences)?.provider, 'example-alt-relay');
  }
});


test('CPA picker exposes one pooled provider and migrates old card preferences', () => {
  const groups = buildCanonicalGroups([{ id: 'anthropic', name: 'Claude · CPA', models: [
    ...['cpa1', 'cpa2', 'cpa3', 'cpa4', 'cpa5'].map(prefix => ({ id: `${prefix}/claude-opus-5-5`, name: `Claude Opus 5.5 · ${prefix}` })),
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ] }]);
  assert.equal(groups.length, 1); assert.equal(groups[0].sources.length, 1);
  assert.equal(groups[0].sources[0].providerName, 'Claude · CPA');
  const preferences = defaultModelPreferences();
  preferences.sources[groups[0].id] = sourceKey('anthropic', 'cpa1/claude-opus-5-5');
  assert.equal(preferredSource(groups[0], preferences)?.model.id, 'claude-opus-5-5');
});

test('display identities normalize bare Claude, CPA cards, Argon efforts and unknown models', () => {
  for (const [provider, model, id, name, account] of [
    ['anthropic', 'claude-opus-5-5', 'claude-opus-5-5', 'Claude Opus 5.5', undefined],
    ['anthropic', 'cpa1/claude-opus-5-5', 'claude-opus-5-5', 'Claude Opus 5.5', 'CPA1'],
    ['claude-cpa', 'cpa5/claude-opus-5-5', 'claude-opus-5-5', 'Claude Opus 5.5', 'CPA5'],
    ['example-relay', 'gemini-4-argon-medium', 'gemini-4-argon', 'Gemini 4 Argon', undefined],
    ['custom', 'unknown_Model.v2', 'unknown-model-v2', 'unknown_Model.v2', undefined],
  ] as const) {
    const identity = displayIdentity(provider, model);
    assert.equal(identity.id, id); assert.equal(identity.name, name); assert.equal(identity.account, account);
  }
  assert.equal(displayIdentity('anthropic', ' CPA5/claude-opus-5.5 ').account, 'CPA5');
  assert.equal(displayIdentity('example-alt-relay', 'deepseek-flash').id, 'deepseek-flash');
  assert.equal(displayIdentity('example-alt-relay', 'deepseek-flash', 'DeepSeek V4.1 Flash 1017').id, 'deepseek-v4-1-flash');
});

test('display matching recognizes hidden cards without adding selectable physical sources', () => {
  const groups = buildCanonicalGroups([
    { id: 'anthropic', name: 'CPA', models: ['claude-opus-5-5', 'cpa1/claude-opus-5-5', 'cpa5/claude-opus-5-5'].map(id => ({ id, name: id })) },
    { id: 'claude-cpa', name: 'CPA', models: [{ id: 'cpa5/claude-opus-5-5', name: 'Claude Opus 5.5' }] },
    { id: 'example-relay', name: 'example-relay', models: [{ id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon Medium' }] },
    { id: 'custom', name: 'Custom', models: [{ id: 'unknown_Model.v2', name: 'My Model' }] },
  ]);
  assert.equal(groups.length, 3);
  for (const model of ['claude-opus-5-5', 'cpa1/claude-opus-5-5', 'cpa5/claude-opus-5-5']) {
    const group = displayGroupForSelection(groups, { provider: 'anthropic', model });
    assert.equal(group?.name, 'Claude Opus 5.5');
    assert.deepEqual(group?.sources.map(source => source.model.id), ['claude-opus-5-5']);
  }
  assert.equal(displayGroupForSelection(groups, { provider: 'claude-cpa', model: 'cpa5/claude-opus-5-5' })?.name, 'Claude Opus 5.5');
  assert.equal(displayGroupForSelection(groups, { provider: 'example-relay', model: 'gemini-4-argon-medium' })?.name, 'Gemini 4 Argon');
  assert.equal(displayGroupForSelection(groups, { provider: 'custom', model: 'unknown_Model.v2' })?.name, 'My Model');
  assert.equal(displayGroupForSelection(groups, { provider: 'custom', model: 'missing' }), undefined);
  assert.equal(displayGroupForSelection(groups, null), undefined);
  assert.deepEqual(buildCanonicalGroups([{ id: 'anthropic', name: 'CPA', models: [{ id: 'cpa1/claude-opus-5-5', name: 'Claude Opus 5.5' }] }]), []);
});

test('a CPA card route from the last request resolves to its editable pool alias', () => {
  const opusEfforts = { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' };
  const groups = buildCanonicalGroups([
    { id: 'anthropic', name: 'Claude · CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: opusEfforts }] },
    { id: 'custom', name: 'Custom', models: [{ id: 'cpa1/other', name: 'Other' }] },
  ]);
  for (const account of ['cpa1', 'cpa2', 'cpa8']) {
    const selection = catalogSelection(groups, { provider: 'anthropic', model: `${account}/claude-opus-5-5`, reasoningEffort: 'high' });
    assert.deepEqual(selection, { provider: 'anthropic', model: 'claude-opus-5-5', reasoningEffort: 'high' });
    // The resolved selection is a registered source, so the picker can mark it current and edit its effort.
    const group = groups.find(group => group.sources.some(source => source.provider === selection.provider && source.model.id === selection.model));
    assert.equal(group?.id, 'claude-opus-5-5');
    assert.deepEqual(selectionForDraft({ ...chooseModelSource({ model: group!.id }, group!, group!.sources[0]!.key, defaultModelPreferences(), selection), effort: 'low' }, groups), { provider: 'anthropic', model: 'claude-opus-5-5', reasoningEffort: 'low' });
  }
  const bare = { provider: 'anthropic', model: 'claude-opus-5-5' };
  assert.equal(catalogSelection(groups, bare), bare);
  // Only CPA providers carry card prefixes; another provider's slash id stays exact.
  const custom = { provider: 'custom', model: 'cpa1/other' };
  assert.equal(catalogSelection(groups, custom), custom);
  // Without a registered alias there is nothing to edit; the exact route stays for display.
  const unknown = { provider: 'anthropic', model: 'cpa3/claude-haiku-9' };
  assert.equal(catalogSelection(groups, unknown), unknown);
  assert.equal(catalogSelection(groups, null), null);
});

test('display matching keeps exact-source advertised alias evidence', () => {
  const groups = buildCanonicalGroups([{ id: 'example-alt-relay', name: 'example-alt-relay', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash 1017' }] }]);
  assert.equal(displayGroupForSelection(groups, { provider: 'example-alt-relay', model: 'deepseek-flash' })?.name, 'DeepSeek V4.1 Flash 1017');
});

test('physical CPA display effort uses projected effort before normalized alias preferences and defaults', () => {
  const groups = buildCanonicalGroups([
    { id: 'example-alt-relay-anthropic', name: 'Relay', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { ...reasoning, defaultEffort: 'low' } }] },
    { id: 'anthropic', name: 'CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { ...reasoning, defaultEffort: 'medium' } }] },
  ]);
  const preferences = defaultModelPreferences();
  const current = { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' };
  assert.equal(displayEffortForSelection(groups, current, preferences), 'medium');
  preferences.efforts[sourceKey('anthropic', 'claude-opus-5-5')] = 'high';
  assert.equal(displayEffortForSelection(groups, current, preferences), 'high');
  assert.equal(displayEffortForSelection(groups, { ...current, reasoningEffort: 'medium' }, preferences), 'medium');
  assert.equal(displayEffortForSelection(groups, { ...current, reasoningEffort: 'off' }, preferences), 'off');
  assert.equal(displayEffortForSelection(groups, { provider: 'missing', model: current.model }, preferences), undefined);
  assert.equal(displayEffortForSelection(groups, { provider: 'anthropic', model: 'unknown' }, preferences), undefined);
  assert.equal(displayEffortForSelection([], { ...current, reasoningEffort: 'medium' }, preferences), 'medium');
  assert.equal(displayEffortForSelection(groups, null, preferences), undefined);
});

test('GPT and Claude can select registered relays, while a removed source fails confirmation', () => {
  for (const [id, company, provider] of [['gpt-6.1-sol', 'OpenAI', 'example-alt-relay-responses'], ['claude-opus-5-5', 'Anthropic', 'example-alt-relay-anthropic']]) {
    const source = { key: sourceKey(provider, id), provider, providerName: provider, model: { id, name: id } };
    const stale = { id, company, name: id, sources: [source] };
    const preferences = normalizeModelPreferences({ version: 1, sources: { [id]: source.key } });
    assert.equal(preferences.sources[id], source.key);
    assert.equal(preferredSource(stale, preferences), source);
    assert.equal(chooseModelSource({ model: id }, stale, source.key, preferences).source, source.key);
    assert.deepEqual(selectionForDraft({ model: id, source: source.key }, [stale]), { provider, model: id });
    assert.throws(() => selectionForDraft({ model: id, source: source.key }, [{ ...stale, sources: [] }]), /sourceUnavailable/);
  }
});

test('known CPA channels keep their sort order and custom relays use the standard order', () => {
  const groups = buildCanonicalGroups([
    { id: 'example-relay-gpt', name: 'example-relay · GPT', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
    { id: 'example-alt-relay-responses', name: 'example-alt-relay · Responses', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
    { id: 'cpa-codex', name: 'CPA · Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
    { id: 'cpa-claude', name: 'CPA · Claude', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning }] },
  ]);
  const gptGroup = groups.find(group => group.company === 'OpenAI')!;
  assert.deepEqual(gptGroup.sources.map(source => source.provider), ['cpa-codex', 'example-alt-relay-responses', 'example-relay-gpt']);
  assert.equal(preferredSource(gptGroup, defaultModelPreferences())?.provider, 'cpa-codex');

  const legacyGroups = buildCanonicalGroups([
    { id: 'example-relay-gpt', name: 'example-relay · GPT', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
    { id: 'example-codex-gateway', name: 'CPA · Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
  ]);
  assert.deepEqual(legacyGroups[0]!.sources.map(source => source.provider), ['example-codex-gateway', 'example-relay-gpt']);
  assert.equal(preferredSource(legacyGroups[0]!, defaultModelPreferences())?.provider, 'example-codex-gateway');

  assert.deepEqual(
    catalogSelection(groups, { provider: 'cpa-claude', model: 'cpa3/claude-opus-5-5', reasoningEffort: 'high' }),
    { provider: 'cpa-claude', model: 'claude-opus-5-5', reasoningEffort: 'high' },
  );
});
