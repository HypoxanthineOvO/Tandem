import assert from 'node:assert/strict';
import test from 'node:test';
import { accountA, accountB, provider, request } from './fixtures.ts';

const signal = (): AbortSignal => new AbortController().signal;

test('P04 no accounts and all-excluded return structured unavailability with no physical route', async () => {
  const empty = provider({ accounts: [] });
  const noAccounts = await empty.selectAccount(request(), signal());
  assert.deepEqual(noAccounts, { kind: 'unavailable', reason: 'no-eligible-account' });
  const fake = provider();
  const allExcluded = await fake.selectAccount(request({ excluded: [accountA.accountId, accountB.accountId] }), signal());
  assert.deepEqual(allExcluded, { kind: 'unavailable', reason: 'all-excluded' });
  assert.equal(fake.debug.receipts().length, 0);
  assert.equal(fake.debug.decisions().length, 0);
});

test('P04 pin persistence failures are reported before any receipt or decision', async () => {
  for (const outcome of ['not-committed', 'unknown'] as const) {
    const fake = provider({ pinWriteFailure: outcome });
    const result = await fake.selectAccount(request(), signal());
    assert.deepEqual(result, { kind: 'persistence-failed', phase: 'pin', outcome });
    assert.equal(fake.debug.pins().size, 0);
    assert.equal(fake.debug.receipts().length, 0);
    assert.equal(fake.debug.decisions().length, 0);
  }
});

test('P04 a receipt failure keeps the committed pin and a retry re-reads with the same decision', async () => {
  let failures = 1;
  const sink = {
    async appendAndFlush(): Promise<void> {
      if (failures-- > 0) throw new Error('disk full');
    },
  };
  const fake = provider({ receiptSink: sink });
  const first = await fake.selectAccount(request(), signal());
  assert.deepEqual(first, { kind: 'persistence-failed', phase: 'receipt', outcome: 'unknown' });
  assert.equal(fake.debug.pins().size, 1);
  const retry = await fake.selectAccount(request(), signal());
  assert.equal(retry.kind, 'selected');
  if (retry.kind !== 'selected') return;
  assert.equal(retry.decision.reason, 'initial');
  assert.equal(fake.debug.receipts().length, 1);
  assert.equal(fake.debug.receipts()[0]!.decision.decisionId, retry.decision.decisionId);
});

test('P04 cancellation releases the wait, writes no pin or receipt, and late results are not dispatched', async () => {
  const pre = new AbortController();
  pre.abort();
  const fake = provider();
  assert.deepEqual(await fake.selectAccount(request(), pre.signal), { kind: 'cancelled' });
  assert.equal(fake.debug.pins().size, 0);
  assert.equal(fake.debug.receipts().length, 0);

  const controller = new AbortController();
  const queued = provider({ beforeSelect: async () => { controller.abort(); } });
  assert.deepEqual(await queued.selectAccount(request(), controller.signal), { kind: 'cancelled' });
  assert.equal(queued.debug.pins().size, 0);
  assert.equal(queued.debug.receipts().length, 0);
  assert.equal(queued.debug.decisions().length, 0);
});

test('P04 an operation id reused for a different request is rejected instead of reselecting', async () => {
  const fake = provider();
  await fake.selectAccount(request({ operationId: 'op-9' }), signal());
  await assert.rejects(
    fake.selectAccount(request({ operationId: 'op-9', logical: { provider: 'alpha', model: 'model-a', effort: 'low' } }), signal()),
    /operationId is reused for a different request/u,
  );
});
