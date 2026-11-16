import assert from 'node:assert/strict';
import test from 'node:test';
import { accountA, provider, request, routeA } from './fixtures.ts';

const signal = (): AbortSignal => new AbortController().signal;
const currentA = { dispatch: { provider: 'alpha', model: 'model-a' }, accountId: accountA.accountId, bindingId: accountA.bindingId, generation: 1 } as unknown as never;

test('P03 always switches only after a bounded budget is exhausted', async () => {
  const fake = provider();
  const exhausted = await fake.selectAccount(request({
    failover: 'always',
    current: currentA,
    retry: { exhausted: true },
    failure: { category: 'transient', code: 'TIMEOUT' },
  }), signal());
  assert.equal(exhausted.kind, 'selected');
  if (exhausted.kind !== 'selected') return;
  assert.equal(exhausted.decision.reason, 'retry-exhausted');
  assert.equal(exhausted.decision.physical.accountId, 'account-b');
  // The logical route never changes across an account switch.
  assert.deepEqual(exhausted.decision.logical, routeA);
  assert.deepEqual(exhausted.decision.physical.dispatch, routeA);
});

test('P03 until-cancelled never fabricates an exhausted budget and committed output is not replayed', async () => {
  const fake = provider();
  const untilCancelled = await fake.selectAccount(request({
    failover: 'always',
    current: currentA,
    retry: { exhausted: false, committedOutput: false },
    failure: { category: 'transient', code: 'TIMEOUT' },
  }), signal());
  assert.equal(untilCancelled.kind, 'unavailable');
  if (untilCancelled.kind !== 'unavailable') return;
  assert.equal(untilCancelled.reason, 'no-eligible-account');
  const committed = await fake.selectAccount(request({
    operationId: 'op-2',
    failover: 'always',
    current: currentA,
    retry: { exhausted: true, committedOutput: true },
    failure: { category: 'transient', code: 'TIMEOUT' },
  }), signal());
  assert.equal(committed.kind, 'unavailable');
  if (committed.kind !== 'unavailable') return;
  assert.equal(committed.reason, 'no-eligible-account');
});
