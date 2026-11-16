import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRuntimePage, describeRuntimeRow } from '@tandem-dsh/agent-teams-logic';
import { NOW, runtimeRow, routingRecord } from './fixtures.ts';

test('U02 without a Provider only a classified recent failure is shown, never a balance claim', () => {
  const display = describeRuntimeRow({
    row: runtimeRow({
      recentFailure: { at: NOW - 500, logical: { provider: 'alpha', model: 'model-a' }, failure: { category: 'quota-exhausted', code: 'QUOTA' } },
    }),
    providerAvailable: false,
    rpcAvailable: true,
    now: NOW,
  });
  assert.equal(display.quota, undefined);
  assert.deepEqual(display.recentFailure, { category: 'quota-exhausted', label: '最近额度不足', at: NOW - 500 });
  assert.equal(JSON.stringify(display).includes('额度充足'), false);
});

test('U02 stale Provider evidence is hidden and missing display metadata falls back to exact ids', () => {
  const stale = describeRuntimeRow({
    row: runtimeRow({ quota: { source: 'provider', observedAt: NOW - 1000, validUntil: NOW - 1, remainingPercent: 90 } }),
    providerAvailable: true,
    rpcAvailable: true,
    now: NOW,
  });
  assert.equal(stale.quota, undefined);
  const fresh = describeRuntimeRow({
    row: runtimeRow({ quota: { source: 'provider', observedAt: NOW - 1000, validUntil: NOW + 60_000, remainingPercent: 42 } }),
    providerAvailable: true,
    rpcAvailable: true,
    now: NOW,
  });
  assert.equal(fresh.quota?.remainingPercent, 42);
  const bare = describeRuntimeRow({ row: runtimeRow(), providerAvailable: false, rpcAvailable: true, now: NOW });
  assert.deepEqual(bare.actual, {
    provider: 'alpha', model: 'model-a', providerName: 'alpha', modelName: 'model-a',
  });
});

test('U02 a missing runtime RPC marks rows unavailable and clears stale actual values', () => {
  const display = describeRuntimePage({
    page: { version: 1, sessions: [runtimeRow()], offset: 0, truncated: false, revision: 'rev-1' },
    providerAvailable: true,
    rpcAvailable: false,
    now: NOW,
  });
  assert.deepEqual(display, { unavailable: true, sessions: [] });
  const row = describeRuntimeRow({ row: runtimeRow(), providerAvailable: true, rpcAvailable: false, now: NOW });
  assert.deepEqual(row, { sessionId: 'session-a', actualState: 'unavailable', isAccountSwitchOnly: false });
});

test('U02 an account switch is labelled as an account switch, not as a model fallback', () => {
  const display = describeRuntimeRow({
    row: runtimeRow({
      actualState: 'observed',
      history: [routingRecord({ kind: 'account-switch', account: { decisionId: 'decision-1', accountId: 'account-b', bindingId: 'binding-b', intent: { kind: 'automatic' }, pinRevision: 2 } as unknown as never })],
    }),
    providerAvailable: true,
    rpcAvailable: true,
    now: NOW,
  });
  assert.equal(display.lastKind, 'account-switch');
  assert.equal(display.isAccountSwitchOnly, true);
  assert.notEqual(display.lastKind, 'model-fallback');
  assert.deepEqual(display.actual?.model, 'model-a');
});
