import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeProvider } from '../src/index.ts';

const clock = (): number => 1_000_000;
const accounts = [
  { accountId: 'account-a', bindingId: 'binding-a', provider: 'alpha', accountLabel: 'Account A', providerName: 'Alpha' },
  { accountId: 'account-b', bindingId: 'binding-b', provider: 'alpha', model: 'model-b' },
];

test('classifyFailure keeps an ordinary 429 a rate limit and never upgrades quota without fresh evidence', () => {
  const fake = createFakeProvider({ accounts, managedRoutes: [{ provider: 'alpha', model: 'model-a' }], clock });
  const quotaEvidence = [{ accountId: 'account-a' as never, state: 'quota-exhausted' as const, observedAt: 1, validUntil: 2_000_000, source: 'provider-response' as const, evidenceId: 'e1' }];
  const limited = fake.classifyFailure({ category: 'other', code: 'RATE_LIMIT', status: 429 }, quotaEvidence);
  assert.equal(limited.category, 'rate-limit');
  const auth = fake.classifyFailure({ category: 'other', code: 'UNAUTHORIZED', status: 401 }, []);
  assert.equal(auth.category, 'auth-unavailable');
  const quotaCode = fake.classifyFailure({ category: 'other', code: 'INSUFFICIENT_QUOTA' }, quotaEvidence);
  assert.equal(quotaCode.category, 'quota-exhausted');
  const staleQuota = fake.classifyFailure({ category: 'other', code: 'INSUFFICIENT_QUOTA' }, [{ ...quotaEvidence[0]!, validUntil: 999 }]);
  assert.equal(staleQuota.category, 'other');
});

test('classifyFailure bounds and redacts diagnostic summaries', () => {
  const fake = createFakeProvider({ accounts, managedRoutes: [{ provider: 'alpha', model: 'model-a' }], clock });
  const result = fake.classifyFailure({ category: 'transient', code: 'TIMEOUT', summary: 'request failed api_key=abcdef123456 from https://internal.example.invalid/path?token=secret' }, []);
  assert.equal(result.summary?.includes('abcdef123456'), false);
  assert.equal(result.summary?.includes('internal.example.invalid'), false);
  assert.ok((result.summary?.length ?? 0) <= 280);
});

test('binding validation checks the registered binding and generation, not visual route equality', () => {
  const fake = createFakeProvider({ accounts, managedRoutes: [{ provider: 'alpha', model: 'model-a' }], clock, generation: 2 });
  const good = { dispatch: { provider: 'alpha', model: 'model-a' }, accountId: 'account-a' as never, bindingId: 'binding-a', generation: 2 };
  assert.equal(fake.validateBinding({ provider: 'alpha', model: 'model-a' }, good as never), true);
  assert.equal(fake.validateBinding({ provider: 'alpha', model: 'model-a' }, { ...good, generation: 1 } as never), false);
  assert.equal(fake.validateBinding({ provider: 'alpha', model: 'model-a' }, { ...good, bindingId: 'binding-b' } as never), false);
  assert.equal(fake.validateBinding({ provider: 'alpha', model: 'model-a' }, { ...good, dispatch: { provider: 'alpha', model: 'model-b' } } as never), false);
});

test('channels, metadata and capacity hints stay factual and cancellation-aware', async () => {
  const fake = createFakeProvider({
    accounts,
    managedRoutes: [{ provider: 'alpha', model: 'model-a' }],
    clock,
    channels: { 'alpha/model-a': [{ provider: 'alpha', model: 'model-a' }, { provider: 'alpha-vsp', model: 'model-a' }] },
    capacityPools: [{ id: 'pool-1', providers: ['alpha'], maxConcurrent: 2, revision: 'r1' }],
  });
  const controller = new AbortController();
  assert.equal((await fake.expandChannels({ provider: 'alpha', model: 'model-a' }, controller.signal)).length, 2);
  controller.abort();
  await assert.rejects(fake.expandChannels({ provider: 'alpha', model: 'model-a' }, controller.signal));
  assert.equal(fake.metadata({ provider: 'alpha', model: 'model-a' })?.accountLabel, 'Account A');
  assert.equal(fake.metadata({ provider: 'gamma', model: 'model-g' }), undefined);
  assert.deepEqual(fake.capacityHints(), [{ id: 'pool-1', providers: ['alpha'], maxConcurrent: 2, revision: 'r1' }]);
});

test('account policy layers resolve task > inherited > provider config > default', () => {
  const fake = createFakeProvider({
    accounts,
    managedRoutes: [{ provider: 'alpha', model: 'model-a' }],
    clock,
    providerConfig: { failover: 'always', revision: 'provider-r1' },
    inheritedPolicies: { 'session-a': { failover: 'unavailable', revision: 'inherited-r1', rebalance: 'new-turn' } },
  });
  const inherited = fake.resolveAccountPolicy({
    sessionId: 'session-a' as never,
    logical: { provider: 'alpha', model: 'model-a' },
    intent: { kind: 'automatic' },
  });
  assert.deepEqual(inherited, { failover: 'unavailable', source: 'inherited', revision: 'inherited-r1', rebalance: 'new-turn', preferResetOrder: false });
  const task = fake.resolveAccountPolicy({
    sessionId: 'session-a' as never,
    logical: { provider: 'alpha', model: 'model-a' },
    intent: { kind: 'automatic' },
    task: { failover: 'never', source: 'task', revision: 'task-r1' },
  });
  assert.equal(task.failover, 'never');
  assert.equal(task.source, 'task');
  const bare = createFakeProvider({ accounts, managedRoutes: [{ provider: 'alpha', model: 'model-a' }], clock });
  const explicitDefault = bare.resolveAccountPolicy({
    sessionId: 'session-z' as never,
    logical: { provider: 'alpha', model: 'model-a' },
    intent: { kind: 'explicit-account', accountId: 'account-a' as never },
  });
  assert.equal(explicitDefault.failover, 'never');
  assert.equal(explicitDefault.source, 'default');
});
