import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeOwnUsage } from '../src/route-visibility-usage.ts';
const usage = (inputTokens: number, outputTokens = 2, cacheReadTokens = 3, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: 1 });
const attempt = (sample: unknown, turn = 1, step = 1) => ({ type: 'assistant/attempt', data: { turn, step, stream: [{ type: 'chunk', time: 0, chunk: { type: 'usage', usage: sample } }] } });
const message = (sample: unknown, turn = 1, step = 1) => ({ type: 'assistant/message', data: { turn, step, usage: sample, stream: [] } });
const retry = (turn = 1, step = 1) => ({ type: 'llm/retry-started', data: { turn, step } });
const buckets = (uncachedInputTokens: number, outputTokens = 2, cacheReadTokens = 3, cacheWriteTokens = 0) => ({ uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

test('unknown own usage stays unavailable while provider-reported zero is retained', () => {
  assert.equal(summarizeOwnUsage([]), undefined);
  assert.equal(summarizeOwnUsage([{ type: 'assistant/message', data: { stream: [] } }]), undefined);
  assert.deepEqual(summarizeOwnUsage([message(usage(0, 0, 0))]), buckets(0, 0, 0));
});
test('stream samples and final settlement replace rather than double-count same attempt', () => {
  assert.deepEqual(summarizeOwnUsage([attempt(usage(10)), message(usage(10))]), buckets(10));
  assert.deepEqual(summarizeOwnUsage([attempt(usage(10)), message(usage(14, 5, 8, 1))]), buckets(14, 5, 8, 1));
});
test('retry-started preserves failed-attempt usage then opens a new replacing slot', () => {
  assert.deepEqual(summarizeOwnUsage([attempt(usage(10)), retry(), attempt(usage(12, 4, 6)), message(usage(14, 5, 8, 1))]), buckets(24, 7, 11, 1));
  assert.deepEqual(summarizeOwnUsage([attempt(usage(10)), retry(1, 9), message(usage(14))]), buckets(14));
});
test('different steps and turns accumulate disjoint buckets without counting reasoning twice', () => {
  assert.deepEqual(summarizeOwnUsage([message(usage(10), 1, 1), message(usage(20), 1, 2), message(usage(30), 2, 1)]), buckets(60, 6, 9));
});
test('own suffix excludes large inherited parent usage before folding', () => {
  const full = [message(usage(100000)), message(usage(11), 2, 1)];
  assert.deepEqual(summarizeOwnUsage(full.slice(1)), buckets(11));
});
test('settlement data.usage wins over stream, whose last usage sample wins over earlier samples', () => {
  const mixed = attempt(usage(10));
  mixed.data.stream.push({ type: 'chunk', time: 1, chunk: { type: 'usage', usage: usage(20) } });
  assert.deepEqual(summarizeOwnUsage([mixed]), buckets(20));
  assert.deepEqual(summarizeOwnUsage([{ ...message(usage(30)), data: { ...message(usage(30)).data, stream: mixed.data.stream } }]), buckets(30));
});
test('invalid provider counters never become misleading partial or negative totals', () => {
  for (const invalid of [usage(-1), usage(NaN), usage(1.5), usage(Infinity), { inputTokens: 10 }, null]) {
    assert.equal(summarizeOwnUsage([message(usage(10)), message(invalid, 1, 2)]), undefined);
  }
  assert.equal(summarizeOwnUsage([message(usage(Number.MAX_SAFE_INTEGER)), message(usage(1), 1, 2)]), undefined);
});

test('own-suffix fold matches installed native token-meter projection across replacement and retry sequences', async () => {
  // Development-only reference: the native package root intentionally has no runtime projection export.
  const referencePath = '@deepseek-ai/dsh-token-meter/src/usage-projection.ts';
  const { tokenUsageProjectionDefinition: native } = await import(referencePath);
  const fixtures = [
    [attempt(usage(10)), message(usage(14, 5, 8, 1))],
    [attempt(usage(10)), retry(), attempt(usage(12, 4, 6)), message(usage(14, 5, 8, 1))],
    [attempt(usage(10)), retry(9, 9), message(usage(11)), message(usage(22), 2, 1)],
    [message(usage(0, 0, 0))],
  ];
  for (const events of fixtures) {
    let state = native.init();
    for (const event of events) state = native.apply(state, event);
    assert.deepEqual(summarizeOwnUsage(events), native.wire.view(state));
  }
});
