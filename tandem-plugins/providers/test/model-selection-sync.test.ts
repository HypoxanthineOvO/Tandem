import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelSelectionReconciler, refreshModelSelection, selectWithReadback, type SelectionFrame } from '../src/client/model-selection-sync.js';

test('accepted selection completes before delayed projection readback', async () => {
  const order: string[] = []; const frames: SelectionFrame[] = [];
  let finishRead!: (reply: { ok: boolean; value: { kind: string; asOfSeq: number; values: Record<string, unknown> } }) => void;
  const accepted = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' };
  const result = await selectWithReadback(async () => { order.push('accepted'); return { ok: true }; }, () => refreshModelSelection('session', () => {
    order.push('read'); return new Promise(resolve => { finishRead = resolve; });
  }, frame => { order.push('apply'); frames.push(frame); }));
  assert.equal(result.ok, true); assert.deepEqual(order, ['accepted', 'read']);
  finishRead({ ok: true, value: { kind: 'sequenced', asOfSeq: 42, values: { modelSelection: { lastUsed: null, next: accepted } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['accepted', 'read', 'apply']);
  assert.deepEqual(frames[0], { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { lastUsed: null, next: accepted }, seq: 42 });
});
test('accepted selection also returns before delayed preference persistence', async () => {
  let finishSave!: () => void;
  let saved = false;
  const result = await selectWithReadback(async () => ({ ok: true }), async () => {}, () => new Promise<void>(resolve => {
    finishSave = () => { saved = true; resolve(); };
  }));
  assert.equal(result.ok, true);
  assert.equal(saved, false);
  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved, true);
});

test('a refused selection does not issue readback or hide its original failure', async () => {
  const refused = { ok: false, error: { code: 'session/model-unavailable' } };
  assert.equal(await selectWithReadback(async () => refused, async () => { assert.fail('unexpected readback'); }), refused);
});
test('readback failure does not delay or reject an accepted change', async () => {
  let writes = 0;
  const result = await selectWithReadback(async () => { writes++; return { ok: true }; }, async () => { throw new Error('offline'); });
  assert.equal(result.ok, true);
  assert.equal(writes, 1);
});
test('late A projection cannot replace accepted B before B projection arrives', () => {
  const reconciler = new ModelSelectionReconciler();
  const a = { provider: 'devin', model: 'model-a' };
  const b = { provider: 'openai-codex', model: 'model-b' };
  let projected = a;
  const show = (generation: number, frame: SelectionFrame) => {
    if (reconciler.applyProjection(generation, frame)) projected = (frame.value as { next: typeof a }).next;
  };
  show(0, { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { next: a }, seq: 10 });
  const generationA = reconciler.accept(a);
  const generationB = reconciler.accept(b);
  show(generationA, { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { next: a }, seq: 11 });
  assert.deepEqual(reconciler.current(projected), b);
  show(generationB, { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { next: b }, seq: 12 });
  assert.deepEqual(reconciler.current(projected), b);
});

test('a projection from older selection generation cannot roll B back after calibration', () => {
  const reconciler = new ModelSelectionReconciler();
  const a = { provider: 'devin', model: 'model-a' };
  const b = { provider: 'openai-codex', model: 'model-b' };
  let projected = a;
  const show = (generation: number, frame: SelectionFrame) => {
    if (reconciler.applyProjection(generation, frame)) projected = (frame.value as { next: typeof a }).next;
  };
  show(0, { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { next: a }, seq: 20 });
  const generationA = reconciler.accept(a);
  const generationB = reconciler.accept(b);
  show(generationB, { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { next: b }, seq: 22 });
  show(generationA, { type: 'projection', sessionId: 'session', key: 'modelSelection', value: { next: a }, seq: 21 });
  assert.deepEqual(projected, b);
  assert.deepEqual(reconciler.current(projected), b);
});

test('an unavailable projection cannot overwrite displayed model state', async () => {
  await assert.rejects(refreshModelSelection('session', async () => ({ ok: true, value: null }), () => assert.fail('unexpected frame')), /selectionSyncFailed/);
});
