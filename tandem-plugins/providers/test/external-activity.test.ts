import test from 'node:test';
import assert from 'node:assert/strict';
import { ExternalActivityWriter, type ExternalActivity } from '../src/external-activity.js';

test('external activity has a trailing receipt at most once per 30 seconds, plus final settlement snapshot', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const writes: ExternalActivity[] = [];
  const writer = new ExternalActivityWriter({ now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) });
  writer.update({ lastActivityAt: Date.now(), updateCounts: { agent_message_chunk: 1 } });
  assert.equal(writer.latest?.lastActivityAt, 1000); // startup activity can be included in initial running record
  writer.publish(value => { writes.push(value); });
  t.mock.timers.tick(1000); writer.update({ lastActivityAt: Date.now(), updateCounts: { agent_message_chunk: 2, tool_call: 1 } });
  t.mock.timers.tick(28_999); assert.equal(writes.length, 0);
  t.mock.timers.tick(1); assert.equal(writes.length, 1); assert.equal(writes[0]?.lastActivityAt, 2000);
  writer.update({ lastActivityAt: Date.now(), updateCounts: { agent_message_chunk: 3 } });
  const final = writer.finish(); assert.equal(final?.updateCounts.agent_message_chunk, 3);
  t.mock.timers.tick(60_000); assert.equal(writes.length, 1);
  writer.update({ lastActivityAt: Date.now(), updateCounts: { late: 1 } }); assert.equal(writer.latest, final);
});

test('a synchronous persistence failure at the trailing timer stays contained', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const writer = new ExternalActivityWriter();
  const failure = new Error('sessions became unavailable');
  const errors: unknown[] = [];
  writer.publish(() => { throw failure; }, async error => {
    errors.push(error);
    throw new Error('activity logger failed');
  });
  writer.update({ lastActivityAt: 1_000, updateCounts: { tool_call: 1 } });
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.deepEqual(errors, [failure]);
  assert.equal(writer.finish()?.updateCounts.tool_call, 1);
});

test('an inactive owner suppresses queued receipts and late updates', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let active = true;
  const writer = new ExternalActivityWriter(undefined, () => active);
  const write = t.mock.fn();
  writer.publish(write);
  writer.update({ lastActivityAt: 1000, updateCounts: { tool_call: 1 } });
  active = false;
  writer.update({ lastActivityAt: 2000, updateCounts: { tool_call: 2 } });
  t.mock.timers.tick(30_000);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(writer.finish()?.lastActivityAt, 1000);
});
