import { test } from 'node:test';
import assert from 'node:assert/strict';
// Operational config planner; no provider request or credential lookup occurs.
// @ts-expect-error The operational script is deliberately plain ESM.
import { planCpaModelInputs } from '../scripts/cpa-model-inputs.mjs';

test('CPA aliases inherit installed Opus image input while preserving account and reasoning metadata', () => {
  const models = [
    { id: 'claude-opus-5-5', input: [] },
    { id: 'cpa1/claude-opus-5-5', input: [], name: 'CPA1', reasoningEfforts: { high: 'high' }, maxTokens: 8192 },
    { id: 'cpa2/claude-opus-5-5', input: [], name: 'CPA2', contextWindow: 1000000 },
    { id: 'cpa3/claude-opus-5-5', input: [], name: 'CPA3', contextWindow: 1000000 },
    { id: 'cpa4/claude-opus-5-5', input: [], name: 'CPA4', contextWindow: 1000000 },
    { id: 'cpa5/claude-opus-5-5', input: [], name: 'CPA5', contextWindow: 1000000 },
  ];
  const before = structuredClone(models);
  const result = planCpaModelInputs(models);
  assert.deepEqual(result.changes.map((change: { id: string; input: string[] }) => [change.id, change.input]), [
    ['cpa1/claude-opus-5-5', ['text', 'image']],
    ['cpa2/claude-opus-5-5', ['text', 'image']],
    ['cpa3/claude-opus-5-5', ['text', 'image']],
    ['cpa4/claude-opus-5-5', ['text', 'image']],
    ['cpa5/claude-opus-5-5', ['text', 'image']],
  ]);
  assert.deepEqual(result.models, models.map((model, index) => index === 0 ? model : { ...model, input: ['text', 'image'] }));
  assert.deepEqual(models, before);
  assert.deepEqual(planCpaModelInputs(result.models).changes, []);
});

test('an explicit text-only base is copied without inventing image support', () => {
  const result = planCpaModelInputs([
    { id: 'restricted', input: ['text'] },
    { id: 'cpa1/restricted', input: ['text', 'image'] },
  ], [{ id: 'restricted', input: ['text', 'image'] }]);
  assert.deepEqual(result.models[1].input, ['text']);
});

test('unknown aliases fail before an actionable plan is returned; unrelated models remain unchanged', () => {
  assert.throws(() => planCpaModelInputs([{ id: 'cpa2/unknown' }], []), /Cannot resolve/);
  const unrelated = [{ id: 'other-provider-model', input: ['text'] }];
  assert.deepEqual(planCpaModelInputs(unrelated, []).models, unrelated);
});
