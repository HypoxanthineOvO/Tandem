import assert from 'node:assert/strict';
import test from 'node:test';
import { accountA, accountB, provider, request } from './fixtures.ts';

const signal = (): AbortSignal => new AbortController().signal;

test('P01 an explicit fixed card defaults to never, persists first and never fails over', async () => {
  const fake = provider();
  const pinned = await fake.selectAccount(request({ intent: { kind: 'explicit-account', accountId: accountB.accountId as unknown as never }, failover: 'never' }), signal());
  assert.equal(pinned.kind, 'selected');
  if (pinned.kind !== 'selected') return;
  assert.equal(pinned.decision.reason, 'explicit-pin');
  assert.equal(fake.debug.pins().size, 1);
  const failed = await fake.selectAccount(request({
    operationId: 'op-2',
    failover: 'never',
    intent: { kind: 'explicit-account', accountId: accountB.accountId as unknown as never },
    current: pinned.decision.physical,
    failure: { category: 'auth-unavailable', code: 'AUTH', status: 401 },
  }), signal());
  assert.equal(failed.kind, 'unavailable');
  if (failed.kind !== 'unavailable') return;
  assert.equal(failed.reason, 'fixed-account-unavailable');
  const pin = [...fake.debug.pins().values()][0]!;
  assert.equal(pin.accountId, 'account-b');
  assert.equal(pin.pinRevision, pinned.decision.pinRevision);
  assert.equal(fake.debug.decisions().length, 1);
});

test('P01 never refuses rebalance and a new explicit choice still replaces the pin', async () => {
  const fake = provider();
  const first = await fake.selectAccount(request({ operationId: 'op-1', failover: 'never' }), signal());
  assert.equal(first.kind, 'selected');
  if (first.kind !== 'selected') return;
  const rebalanced = await fake.selectAccount(request({
    operationId: 'op-2',
    failover: 'never',
    rebalance: 'new-turn',
    boundary: { reason: 'new-turn' },
    current: first.decision.physical,
  }), signal());
  assert.equal(rebalanced.kind, 'selected');
  if (rebalanced.kind !== 'selected') return;
  assert.equal(rebalanced.decision.reason, 'keep-pin');
  assert.equal(rebalanced.decision.physical.accountId, first.decision.physical.accountId);
  const replaced = await fake.selectAccount(request({
    operationId: 'op-3',
    failover: 'never',
    intent: { kind: 'explicit-account', accountId: accountB.accountId as unknown as never },
    current: first.decision.physical,
  }), signal());
  assert.equal(replaced.kind, 'selected');
  if (replaced.kind !== 'selected') return;
  assert.equal(replaced.decision.reason, 'explicit-pin');
  assert.equal(replaced.decision.physical.accountId, 'account-b');
  assert.ok(replaced.decision.pinRevision > first.decision.pinRevision);
});
