import assert from 'node:assert/strict';
import test from 'node:test';
import { accountA, accountB, provider, request, routeA } from './fixtures.ts';

test('I01 Provider-only: an automatic logical alias is selected on the same logical model', async () => {
  const fake = provider();
  const result = await fake.selectAccount(request(), new AbortController().signal);
  assert.equal(result.kind, 'selected');
  if (result.kind !== 'selected') return;
  const decision = result.decision;
  assert.equal(decision.logical.provider, routeA.provider);
  assert.equal(decision.logical.model, routeA.model);
  assert.equal(decision.physical.dispatch.provider, routeA.provider);
  assert.equal(decision.physical.dispatch.model, routeA.model);
  assert.equal(decision.reason, 'initial');
  assert.equal(fake.validateBinding(routeA, decision.physical), true);
  assert.equal(fake.debug.receipts().length, 1);
  assert.equal(fake.debug.receipts()[0]!.phase, 'admitted');
  assert.deepEqual(fake.debug.receipts()[0]!.decision, decision);
});

test('I01 fixed card results are explicit and a new explicit selection replaces the pin', async () => {
  const fake = provider();
  const signal = new AbortController().signal;
  const first = await fake.selectAccount(request({ operationId: 'op-1', intent: { kind: 'explicit-account', accountId: accountB.accountId as unknown as never }, failover: 'never' }), signal);
  assert.equal(first.kind, 'selected');
  if (first.kind !== 'selected') return;
  assert.equal(first.decision.reason, 'explicit-pin');
  assert.equal(first.decision.physical.accountId, 'account-b');
  const keep = await fake.selectAccount(request({ operationId: 'op-2', intent: { kind: 'explicit-account', accountId: accountB.accountId as unknown as never }, failover: 'never', current: first.decision.physical }), signal);
  assert.equal(keep.kind, 'selected');
  if (keep.kind !== 'selected') return;
  assert.equal(keep.decision.reason, 'keep-pin');
  assert.equal(keep.decision.pinRevision, first.decision.pinRevision);
  const replace = await fake.selectAccount(request({ operationId: 'op-3', intent: { kind: 'explicit-account', accountId: accountA.accountId as unknown as never }, failover: 'never', current: first.decision.physical }), signal);
  assert.equal(replace.kind, 'selected');
  if (replace.kind !== 'selected') return;
  assert.equal(replace.decision.reason, 'explicit-pin');
  assert.equal(replace.decision.physical.accountId, 'account-a');
  assert.ok(replace.decision.pinRevision > first.decision.pinRevision);
});

test('I01 unavailable results carry no physical route and never fabricate a decision', async () => {
  const fake = provider();
  const unknown = await fake.selectAccount(request({ intent: { kind: 'explicit-account', accountId: 'missing-account' as unknown as never }, failover: 'never' }), new AbortController().signal);
  assert.deepEqual(unknown, { kind: 'unavailable', reason: 'fixed-account-unavailable' });
  const notManaged = await fake.selectAccount(request({ logical: { provider: 'delta', model: 'model-d' } }), new AbortController().signal);
  assert.deepEqual(notManaged, { kind: 'not-managed' });
  assert.equal(fake.debug.pins().size, 0);
  assert.equal(fake.debug.receipts().length, 0);
});

test('I01 the Provider surface has no generic model fallback, expert RPC or sub-pool write', () => {
  const fake = provider();
  const keys = Object.keys(fake).sort();
  assert.deepEqual(keys, [
    'apiVersion', 'capacityHints', 'classifyFailure', 'debug', 'expandChannels', 'generation',
    'metadata', 'resolveAccountPolicy', 'selectAccount', 'validateBinding',
  ]);
  for (const key of keys) assert.doesNotMatch(key, /fallback|expert|subpool|capacitypool|write/iu);
  assert.equal(fake.generation, 1);
});
