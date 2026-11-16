import assert from 'node:assert/strict';
import test from 'node:test';
import { accountA, accountB, NOW, provider, quota, request } from './fixtures.ts';

const signal = (): AbortSignal => new AbortController().signal;
const currentA = { dispatch: { provider: 'alpha', model: 'model-a' }, accountId: accountA.accountId, bindingId: accountA.bindingId, generation: 1 } as unknown as never;

test('P02 a plain 429 only retries the pinned card and does not change accounts', async () => {
  const fake = provider();
  const result = await fake.selectAccount(request({
    failover: 'unavailable',
    current: currentA,
    failure: { category: 'rate-limit', code: 'RATE_LIMIT', status: 429, retryAfterMs: 5000 },
  }), signal());
  assert.deepEqual(result, { kind: 'unavailable', reason: 'no-eligible-account', failure: { category: 'rate-limit', code: 'RATE_LIMIT', status: 429, retryAfterMs: 5000 }, retryAfterMs: 5000 });
  assert.equal(fake.debug.pins().size, 0);
  assert.equal(fake.debug.decisions().length, 0);
});

test('P02 stale quota evidence is ignored while fresh evidence switches with reason quota', async () => {
  const fake = provider();
  const stale = await fake.selectAccount(request({
    failover: 'unavailable',
    current: currentA,
    quotaEvidence: [quota(accountA.accountId, 'quota-exhausted', NOW - 1)],
  }), signal());
  assert.equal(stale.kind, 'selected');
  if (stale.kind !== 'selected') return;
  assert.equal(stale.decision.reason, 'keep-pin');
  const fresh = await fake.selectAccount(request({
    operationId: 'op-2',
    failover: 'unavailable',
    current: currentA,
    quotaEvidence: [quota(accountA.accountId, 'quota-exhausted')],
  }), signal());
  assert.equal(fresh.kind, 'selected');
  if (fresh.kind !== 'selected') return;
  assert.equal(fresh.decision.reason, 'quota');
  assert.equal(fresh.decision.physical.accountId, 'account-b');
  assert.equal(fresh.decision.switchedFrom, 'account-a');
  assert.equal(fresh.decision.evidence?.state, 'quota-exhausted');
});

test('P02 failed and excluded accounts are not retried in the same step', async () => {
  const fake = provider();
  const result = await fake.selectAccount(request({
    failover: 'always',
    current: currentA,
    retry: { exhausted: true },
    failed: [{ accountId: accountB.accountId, failure: { category: 'quota-exhausted', code: 'QUOTA' } }],
    quotaEvidence: [quota(accountA.accountId, 'quota-exhausted')],
  }), signal());
  assert.equal(result.kind, 'unavailable');
  if (result.kind !== 'unavailable') return;
  assert.equal(result.reason, 'no-eligible-account');
  const excluded = await fake.selectAccount(request({
    operationId: 'op-2',
    failover: 'always',
    current: currentA,
    retry: { exhausted: true },
    excluded: [accountA.accountId, accountB.accountId],
  }), signal());
  assert.equal(excluded.kind, 'unavailable');
  if (excluded.kind !== 'unavailable') return;
  assert.equal(excluded.reason, 'all-excluded');
});

test('P02 definite auth evidence is the switch trigger for unavailable', async () => {
  const fake = provider();
  const result = await fake.selectAccount(request({
    failover: 'unavailable',
    current: currentA,
    failure: { category: 'auth-unavailable', code: 'UNAUTHORIZED', status: 401 },
  }), signal());
  assert.equal(result.kind, 'selected');
  if (result.kind !== 'selected') return;
  assert.equal(result.decision.reason, 'auth');
  assert.equal(result.decision.physical.accountId, 'account-b');
});
