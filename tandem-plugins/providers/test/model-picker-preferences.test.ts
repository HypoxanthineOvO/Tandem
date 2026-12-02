import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultModelPreferences } from '../src/client/model-catalog.js';
import { ModelPreferenceStore, PreferenceConflict, rpcModelPreferences, type ModelPreferencesDocument, type ModelPreferencesPersistence } from '../src/client/model-picker-preferences.js';

function server() {
  let document: ModelPreferencesDocument = { revision: 1, value: defaultModelPreferences() };
  const writes: number[] = [];
  const persistence: ModelPreferencesPersistence = {
    load: async () => structuredClone(document),
    save: async next => {
      writes.push(next.revision);
      if (next.revision !== document.revision) throw new PreferenceConflict();
      document = { revision: document.revision + 1, value: structuredClone(next.value) };
      return structuredClone(document);
    },
  };
  return { persistence, writes, current: () => document, external: () => { document = { revision: document.revision + 1, value: { ...document.value, starred: ['another-browser-model'] } }; } };
}

test('Host preferences replace read-only legacy fallback without writing during load', async () => {
  const remote = server(), legacy = { ...defaultModelPreferences(), starred: ['legacy-browser-only'] };
  const store = new ModelPreferenceStore(remote.persistence, legacy);
  assert.deepEqual(store.getSnapshot().value.starred, legacy.starred);
  await store.load();
  assert.deepEqual(store.getSnapshot().value, remote.current().value);
  assert.equal(store.getSnapshot().revision, 1);
  assert.deepEqual(remote.writes, []);
});

test('queued favorites and model memory writes share revisions without overwriting one another', async () => {
  const remote = server(), store = new ModelPreferenceStore(remote.persistence);
  await store.load();
  const before = store.getSnapshot().value.starred;
  await Promise.all([
    store.changeStars([...before, 'extra-model'], before),
    store.remember('gpt-6-1-sol', { provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }),
  ]);
  assert.deepEqual(remote.writes, [1, 2]);
  assert.ok(remote.current().value.starred.includes('extra-model'));
  assert.equal(remote.current().value.efforts['["openai-codex","gpt-6.1-sol"]'], 'high');
});

test('a different browser wins its CAS write; the rejected change reloads and remains visibly unsynced', async () => {
  const remote = server(), store = new ModelPreferenceStore(remote.persistence);
  await store.load();
  remote.external();
  await assert.rejects(store.remember('gpt-6-1-sol', { provider: 'devin', model: 'gpt-6-1-sol', reasoningEffort: 'high' }), PreferenceConflict);
  assert.deepEqual(remote.writes, [1]);
  assert.deepEqual(store.getSnapshot().value.starred, ['another-browser-model']);
  assert.equal(store.getSnapshot().error, 'preferencesConflict');
  assert.deepEqual(remote.current().value.sources, {});
});

test('an unavailable Host cannot be overwritten from legacy localStorage data', async () => {
  let writes = 0;
  const store = new ModelPreferenceStore({ load: async () => { throw new Error('offline'); }, save: async value => { writes++; return value; } }, { ...defaultModelPreferences(), starred: ['legacy-only'] });
  await assert.rejects(store.load(), /offline/);
  await assert.rejects(store.changeStars(['extra'], []), /offline/);
  assert.equal(writes, 0);
  assert.equal(store.getSnapshot().revision, null);
  assert.equal(store.getSnapshot().error, 'preferencesUnavailable');
});

test('custom RPC sends a revision and handles conflict codes without leaking a failed response', async () => {
  const calls: { method: string; payload: unknown }[] = [];
  const persistence = rpcModelPreferences({ call: async (_channel, method, payload) => {
    calls.push({ method, payload });
    return method.endsWith('.modelPreferences') ? { ok: true, value: { revision: 7, value: defaultModelPreferences() } } : { ok: false, error: { code: 'modelPreferencesConflict' } };
  } });
  const document = await persistence.load();
  await assert.rejects(persistence.save(document), PreferenceConflict);
  assert.equal(calls[0].method, 'vsp-providers.modelPreferences');
  assert.deepEqual(calls[1].payload, document);
  assert.equal(calls[1].method, 'vsp-providers.saveModelPreferences');
});

test('malformed Host preferences are rejected instead of normalized into a destructive save', async () => {
  const persistence = rpcModelPreferences({ call: async () => ({ ok: true, value: { revision: 1, value: { version: 1, starred: [42], sources: [], efforts: {} } } }) });
  await assert.rejects(persistence.load(), /Invalid model preferences/);
});
