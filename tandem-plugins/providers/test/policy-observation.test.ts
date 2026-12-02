import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPolicyObservation } from '../src/policy-inheritance.js';

test('cold policy reads address one id and release the observation without listing the corpus', async () => {
  let disposed = 0;
  const events = Object.freeze([{ type: 'plugin:vsp/policy-settings', data: { allowFallback: false } }]);
  const snapshot = await readPolicyObservation({
    async observeSession(id, options) {
      assert.equal(id, 'parent');
      assert.deepEqual(options, { projectionMode: 'none' });
      return { header: { origin: 'subagent', parentSession: 'main' }, events, inheritedEventCount: 1,
        [Symbol.dispose]() { disposed++; } };
    },
  }, 'parent');
  assert.equal(disposed, 1);
  assert.equal(snapshot.snapshotEvents?.(), events);
  assert.equal(snapshot.inheritedEventCount, 1);
  assert.equal(snapshot.header?.parentSession, 'main');
});
