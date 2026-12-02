import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedQuotaRead, createQuotaRefreshLoop } from '../src/quota-refresh-loop.js';

test('quota snapshots start eagerly, keep refreshing without a reader and stop with the plugin', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const seen: AbortSignal[] = [];
  const loop = createQuotaRefreshLoop(60_000, signal => seen.push(signal), () => assert.fail('unexpected work error'));
  loop.start(); loop.start();
  await Promise.resolve();
  assert.deepEqual(seen, [loop.signal]);
  t.mock.timers.tick(120_000);
  assert.equal(seen.length, 3);
  loop.stop();
  t.mock.timers.tick(120_000);
  assert.equal(seen.length, 3);
  assert.equal(seen.every(signal => signal.aborted), true);
});

test('disposing a loop aborts its bounded background reads', async () => {
  const loop = createQuotaRefreshLoop(60_000, () => {}, () => assert.fail('unexpected work error'));
  loop.start();
  let readSignal!: AbortSignal;
  const pending = boundedQuotaRead(signal => {
    readSignal = signal;
    return new Promise(() => {});
  }, 2000, loop.signal);
  await Promise.resolve();
  loop.stop();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(readSignal.aborted, true);
});
