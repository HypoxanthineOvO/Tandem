import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPreferencesController, parseModelPreferences } from '../src/model-preferences.js';
import { defaultModelPreferences } from '../src/client/model-catalog.js';

test('preference parser rejects foreign fields, invalid source addresses, and hidden Off', () => {
  const value = defaultModelPreferences();
  for (const input of [{ ...value, credentials: {} }, { ...value, sources: { a: '["example"]' } }, { ...value, efforts: { a: 'off' } }, { ...value, starred: ['a', 'a'] }]) assert.throws(() => parseModelPreferences(input));
});
test('field-only preference save preserves expert configuration and rejects another tab’s stale write', async () => {
  let revision = 3;
  const expertRouting = { version: 1, sentinel: 'preserve' };
  let modelPreferences = defaultModelPreferences();
  const settings = {
    describe() { return [{ ns: 'vsp-providers', revision, value: { expertRouting, modelPreferences } }]; },
    async mutate(ns: string, ops: { op: 'set'; path: string[]; value: unknown }[], expected: number) {
      assert.equal(ns, 'vsp-providers'); assert.equal(expected, revision);
      assert.deepEqual(ops.map(op => op.path), [['modelPreferences']]);
      modelPreferences = parseModelPreferences(ops[0].value); revision++;
    },
  };
  const controller = createModelPreferencesController(settings);
  const first = controller.read(), second = controller.read();
  const next = { ...first.value, sources: { 'gpt-6-1-sol': '["example","gpt-6.1-sol"]' }, efforts: { 'gpt-6-1-sol': 'high' } };
  await controller.save({ revision: first.revision, value: next });
  assert.deepEqual(controller.read().value, next); assert.equal(settings.describe()[0].value.expertRouting, expertRouting);
  await assert.rejects(controller.save({ revision: second.revision, value: second.value }), { code: 'modelPreferencesConflict' });
  assert.deepEqual(controller.read().value, next);
});
test('native conflict is reported without leaking a secret-bearing provider failure', async () => {
  const controller = createModelPreferencesController({
    describe: () => [{ ns: 'vsp-providers', revision: 1, value: { modelPreferences: defaultModelPreferences() } }],
    async mutate() { throw Object.assign(new Error('private-secret-sentinel'), { code: 'SETTINGS_CONFLICT' }); },
  });
  await assert.rejects(controller.save({ revision: 1, value: defaultModelPreferences() }), error => {
    assert.equal((error as { code: string }).code, 'modelPreferencesConflict'); assert.ok(!String(error).includes('private-secret-sentinel')); return true;
  });
});
