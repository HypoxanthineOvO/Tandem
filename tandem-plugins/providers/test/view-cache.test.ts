import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readViewCache, writeViewCache } from '../src/client/view-cache.js';

class MemoryStorage {
  private readonly map = new Map<string, string>();
  failRead = false;
  getItem(key: string): string | null { if (this.failRead) throw new Error('storage unavailable'); return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
  removeItem(key: string): void { this.map.delete(key); }
  raw(key: string): string | undefined { return this.map.get(key); }
}
function withStorage(run: (storage: MemoryStorage) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const storage = new MemoryStorage();
    const globalStorage = globalThis as { sessionStorage?: unknown };
    const previous = globalStorage.sessionStorage;
    globalStorage.sessionStorage = storage;
    try { await run(storage); }
    finally { if (previous === undefined) Reflect.deleteProperty(globalStorage, 'sessionStorage'); else globalStorage.sessionStorage = previous; }
  };
}

test('a cached page view is served before its age reaches the limit', withStorage(storage => {
  writeViewCache('page', { rows: ['cached'] }, 1_000);
  assert.deepEqual(readViewCache<{ rows: string[] }>('page', 10_000, 9_999), { value: { rows: ['cached'] }, savedAt: 1_000 });
  assert.equal(storage.raw('vsp-providers.view.v1:page') !== null, true);
}));

test('an expired page view is discarded instead of being served', withStorage(storage => {
  writeViewCache('page', { rows: ['stale'] }, 1_000);
  assert.equal(readViewCache('page', 10_000, 11_000), undefined);
  assert.equal(storage.raw('vsp-providers.view.v1:page'), undefined);
}));

test('storage failures and malformed entries never break the page', withStorage(storage => {
  storage.setItem('vsp-providers.view.v1:broken', '{not-json');
  assert.equal(readViewCache('broken', 10_000), undefined);
  assert.equal(storage.raw('vsp-providers.view.v1:broken'), undefined);
  storage.failRead = true;
  assert.equal(readViewCache('page', 10_000), undefined);
  assert.doesNotThrow(() => writeViewCache('page', { rows: [] }));
}));
