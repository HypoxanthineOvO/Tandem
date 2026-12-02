import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerChannels, pickerChannelLabel } from '../src/client/model-picker-channels.js';
import { buildCanonicalGroups, defaultModelPreferences, sourceKey, type CanonicalModelGroup } from '../src/client/model-catalog.js';
const route = (id: string, label = 'Channel', effort = 'high') => ({ key: sourceKey('registered', id), provider: 'registered', providerName: label, model: { id, name: 'Model', reasoning: { efforts: [{ id: effort, name: effort }] } } });
const group: CanonicalModelGroup = { id: 'model', company: 'Other', name: 'Model', sources: [route('canonical'), route('alias')] };
test('same-capability routes keep distinct wire IDs', () => {
  const prefs = defaultModelPreferences(); prefs.sources.model = group.sources[0]!.key;
  assert.deepEqual(pickerChannels(group, prefs, { provider: 'registered', model: 'alias' }).map(source => source.model.id), ['canonical', 'alias']);
});
test('different advertised effort or channel labels are never swallowed', () => {
  const sources = [route('canonical'), route('other-effort', 'Channel', 'max'), route('legacy', 'AGY High')];
  const channels = pickerChannels({ ...group, sources }, defaultModelPreferences(), null);
  assert.equal(channels.length, 3);
  assert.equal(pickerChannelLabel(channels[0]!, channels), 'Channel · Model (Canonical)');
  assert.equal(pickerChannelLabel(channels[1]!, channels), 'Channel · Model (Other Effort)');
  assert.equal(pickerChannelLabel(channels[2]!, channels), 'AGY High');
});
test('friendly provider names retain legacy AGY effort channels instead of collapsing wire variants', () => {
  const groups = buildCanonicalGroups([{ id: 'antigravity', name: 'My gateway', models: ['low', 'medium', 'high'].map(effort => ({ id: `gemini-4-argon-${effort}` })) }]);
  const channels = pickerChannels(groups[0]!, defaultModelPreferences(), null);
  assert.equal(channels.length, 3);
  assert.deepEqual(channels.map(source => source.providerName).sort(), ['My gateway · High', 'My gateway · Low', 'My gateway · Medium']);
});
