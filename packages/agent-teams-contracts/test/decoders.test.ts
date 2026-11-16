import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractDecodeError, decodeAccountReceipt, decodeAccountSelectionRequest, decodeAccountSelectionResult,
  decodeExpertRoutingInput, decodeExpertRoutingV1, decodeExpertRoutingV3, decodeFailureEvidence,
  decodeRecoveryRecord, decodeRoute, decodeRouteAuthority, decodeRoutingEditDraft, decodeRoutingRecord,
  decodeRuntimePage, decodeRuntimeQuery, decodeSettingsOwner, routeKey,
} from '../src/index.ts';
import {
  accountReceipt, emptyRouting, routeAuthority, routingRecord, runtimeRow, selectionDecision, selectionRequest,
} from './fixtures.ts';

function rejects(run: () => unknown, expectedPath: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ContractDecodeError, 'decoder throws ContractDecodeError');
    assert.equal(error.path, expectedPath);
    assert.match(error.message, /^invalid-contract-input at /u);
    return true;
  });
}

test('V3 routing decoder accepts the all-inherit draft and rejects format errors with a path', () => {
  const routing = emptyRouting();
  assert.deepEqual(decodeExpertRoutingV3(routing), routing);
  const missing = structuredClone(routing) as any;
  delete missing.roles.mentor;
  rejects(() => decodeExpertRoutingV3(missing), 'routing.roles.mentor');
  const unknown = structuredClone(routing) as any;
  unknown.roles.mentor.extra = true;
  rejects(() => decodeExpertRoutingV3(unknown), 'routing.roles.mentor.extra');
  const exact = structuredClone(routing) as any;
  exact.roles.executor = { kind: 'exact', primary: { provider: 'alpha', model: 'model-a' }, fallback: [], onUnavailable: 'stop' };
  assert.equal(decodeExpertRoutingV3(exact).roles.executor.kind, 'exact');
});

test('fallback chains reject effort, duplicates, more than three hops and a repeat of the primary', () => {
  const build = (fallback: unknown, primary = { provider: 'alpha', model: 'model-a' }) => {
    const routing = emptyRouting() as any;
    routing.roles.executor = { kind: 'exact', primary, fallback, onUnavailable: 'stop' };
    return routing;
  };
  rejects(() => decodeExpertRoutingV3(build([{ provider: 'beta', model: 'b', effort: 'high' }])), 'routing.roles.executor.fallback[0].effort');
  rejects(() => decodeExpertRoutingV3(build([{ provider: 'beta', model: 'b' }, { provider: 'beta', model: 'b' }])), 'routing.roles.executor.fallback[1]');
  rejects(() => decodeExpertRoutingV3(build([
    { provider: 'a1', model: 'm' }, { provider: 'a2', model: 'm' }, { provider: 'a3', model: 'm' }, { provider: 'a4', model: 'm' },
  ])), 'routing.roles.executor.fallback');
  rejects(() => decodeExpertRoutingV3(build([{ provider: 'alpha', model: 'model-a' }])), 'routing.roles.executor.fallback[0]');
  const three = build([{ provider: 'b1', model: 'm' }, { provider: 'b2', model: 'm' }, { provider: 'b3', model: 'm' }]);
  assert.equal(decodeExpertRoutingV3(three).roles.executor.fallback.length, 3);
});

test('route and id decoders reject empty, whitespace and over-long values', () => {
  rejects(() => decodeRoute({ provider: '', model: 'm' }), 'route.provider');
  rejects(() => decodeRoute({ provider: 'p', model: 'has space' }), 'route.model');
  rejects(() => decodeRoute({ provider: 'p', model: 'm', effort: 'x'.repeat(65) }), 'route.effort');
  rejects(() => decodeRoute({ provider: 'p', model: 'm', extra: 1 }), 'route.extra');
  const request = selectionRequest() as any;
  request.sessionId = '';
  rejects(() => decodeAccountSelectionRequest(request), 'request.sessionId');
});

test('versioned import decoder dispatches only on 1, 2 and 3', () => {
  const v2 = { version: 2, roles: {}, extraModels: [] };
  rejects(() => decodeExpertRoutingInput(v2), 'routing.roles.executor-light');
  const v1 = { version: 1, roles: {} };
  rejects(() => decodeExpertRoutingV1(v1), 'routing.roles.explore');
  rejects(() => decodeExpertRoutingInput({ version: 4 }), 'routing.version');
});

test('routing edit draft decodes and rejects duplicate desired-pool entries', () => {
  const draft = {
    routing: emptyRouting(),
    desiredPool: [{ provider: 'alpha', model: 'model-a' }],
    sourceRevision: 'rev-1',
    poolRevision: 3,
  };
  assert.deepEqual(decodeRoutingEditDraft(draft).desiredPool, [{ provider: 'alpha', model: 'model-a' }]);
  rejects(() => decodeRoutingEditDraft({ ...draft, desiredPool: [{ provider: 'alpha', model: 'model-a' }, { provider: 'alpha', model: 'model-a' }] }), 'draft.desiredPool[1]');
  rejects(() => decodeRoutingEditDraft({ ...draft, poolRevision: -1 }), 'draft.poolRevision');
});

test('selection request decoder rejects wrong api versions, counts, keys and unbounded evidence', () => {
  const request = selectionRequest() as any;
  assert.equal(decodeAccountSelectionRequest(request).apiVersion, 1);
  const wrongVersion = { ...request, apiVersion: 2 };
  rejects(() => decodeAccountSelectionRequest(wrongVersion), 'request.apiVersion');
  const unknown = { ...request, extra: true };
  rejects(() => decodeAccountSelectionRequest(unknown), 'request.extra');
  const negative = structuredClone(request);
  negative.boundary.attempt = -1;
  rejects(() => decodeAccountSelectionRequest(negative), 'request.boundary.attempt');
  const badReason = structuredClone(request);
  badReason.boundary.reason = 'manual';
  rejects(() => decodeAccountSelectionRequest(badReason), 'request.boundary.reason');
  const oversized = structuredClone(request);
  oversized.failure = { category: 'other', code: 'X', summary: 'x'.repeat(281) };
  rejects(() => decodeAccountSelectionRequest(oversized), 'request.failure.summary');
  const newline = structuredClone(request);
  newline.failure = { category: 'other', code: 'X', summary: 'line\nbreak' };
  rejects(() => decodeAccountSelectionRequest(newline), 'request.failure.summary');
  const inverted = structuredClone(request);
  inverted.quotaEvidence = [{ accountId: 'account-a', state: 'eligible', observedAt: 10, validUntil: 5, source: 'provider-response', evidenceId: 'e1' }];
  rejects(() => decodeAccountSelectionRequest(inverted), 'request.quotaEvidence[0].validUntil');
  const valid = structuredClone(request);
  valid.failure = { category: 'rate-limit', code: 'RATE_LIMIT', status: 429, retryAfterMs: 1000, summary: 'rate limited' };
  valid.quotaEvidence = [{ accountId: 'account-a', state: 'eligible', observedAt: 10, validUntil: 20, source: 'provider-response', evidenceId: 'e1' }];
  assert.equal(decodeAccountSelectionRequest(valid).failure?.category, 'rate-limit');
});

test('failure and quota evidence decoders bound status and timestamps', () => {
  rejects(() => decodeFailureEvidence({ category: 'other', code: 'X', status: 700 }), 'failure.status');
  rejects(() => decodeFailureEvidence({ category: 'other', code: 'X', retryAfterMs: -1 }), 'failure.retryAfterMs');
  rejects(() => decodeFailureEvidence({ category: 'nope', code: 'X' }), 'failure.category');
});

test('selection results without a physical route stay route-free, and persistence failures carry phases', () => {
  assert.deepEqual(decodeAccountSelectionResult({ kind: 'cancelled' }), { kind: 'cancelled' });
  const unavailable = decodeAccountSelectionResult({ kind: 'unavailable', reason: 'all-excluded' });
  assert.equal(unavailable.kind, 'unavailable');
  assert.ok(!('decision' in unavailable) && !('physical' in unavailable));
  rejects(() => decodeAccountSelectionResult({ kind: 'unavailable' }), 'result.reason');
  const failed = decodeAccountSelectionResult({ kind: 'persistence-failed', phase: 'receipt', outcome: 'unknown' });
  assert.deepEqual(failed, { kind: 'persistence-failed', phase: 'receipt', outcome: 'unknown' });
  const selected = decodeAccountSelectionResult({ kind: 'selected', decision: selectionDecision() });
  assert.equal(selected.kind, 'selected');
  rejects(() => decodeAccountSelectionResult({ kind: 'selected', decision: { ...selectionDecision(), physical: undefined } }), 'result.decision.physical');
});

test('account receipts and journal records decode the contract payloads', () => {
  const receipt = accountReceipt();
  assert.equal(decodeAccountReceipt(receipt).phase, 'admitted');
  const record = routingRecord();
  assert.equal(decodeRoutingRecord(record).kind, 'primary');
  const withAccount = { ...record, account: { decisionId: 'decision-1', accountId: 'account-a', bindingId: 'binding-a', intent: { kind: 'automatic' }, pinRevision: 1 } };
  assert.equal(decodeRoutingRecord(withAccount).account?.accountId, 'account-a');
  rejects(() => decodeRoutingRecord({ ...record, version: 1 }), 'record.version');
  rejects(() => decodeRoutingRecord({ ...record, kind: 'model-switch' }), 'record.kind');
  const recovery = {
    version: 1, sessionId: 'session-a', turn: 1, step: 2, requested: { provider: 'alpha', model: 'model-a' },
    logical: { provider: 'alpha', model: 'model-a' }, dispatch: { provider: 'alpha', model: 'model-a' },
    retryPolicyKey: 'bounded:1', retries: 1, totalRetries: 2, epoch: { selectionSeq: 1, resetSeq: 0 },
    excludedAccounts: ['account-a'], mode: 'bounded',
  };
  assert.equal(decodeRecoveryRecord(recovery).mode, 'bounded');
  rejects(() => decodeRecoveryRecord({ ...recovery, mode: 'forever' }), 'recovery.mode');
});

test('route authority decoder keeps authority kinds distinct and rejects unknown keys', () => {
  const authority = routeAuthority();
  assert.equal(decodeRouteAuthority(authority).primaryAuthority.kind, 'inherited');
  rejects(() => decodeRouteAuthority({ ...authority, primaryAuthority: { kind: 'main-selection' } }), 'authority.primaryAuthority.selectionSeq');
  const duplicatePool = { ...authority, childPool: { enabled: true, routes: [{ provider: 'beta', model: 'm' }, { provider: 'beta', model: 'm' }] } };
  rejects(() => decodeRouteAuthority(duplicatePool), 'authority.childPool.routes[1]');
});

test('runtime query bounds, duplicate ids and runtime pages decode strictly', () => {
  assert.equal(decodeRuntimeQuery({ viewerSessionId: 'session-a' }).limit, undefined);
  rejects(() => decodeRuntimeQuery({ viewerSessionId: 'session-a', limit: 0 }), 'query.limit');
  rejects(() => decodeRuntimeQuery({ viewerSessionId: 'session-a', limit: 65 }), 'query.limit');
  rejects(() => decodeRuntimeQuery({ viewerSessionId: 'session-a', sessionIds: ['a', 'a'] }), 'query.sessionIds');
  rejects(() => decodeRuntimeQuery({ viewerSessionId: 'session-a', sessionIds: Array.from({ length: 65 }, (_, index) => `s${index}`) }), 'query.sessionIds');
  const page = { version: 1, sessions: [runtimeRow()], offset: 0, nextOffset: 1, truncated: false, revision: 'rev-1' };
  assert.equal(decodeRuntimePage(page).sessions.length, 1);
  rejects(() => decodeRuntimePage({ ...page, nextOffset: 0 }), 'page.nextOffset');
  rejects(() => decodeRuntimePage({ ...page, sessions: [{ ...runtimeRow(), actualState: 'maybe' }] }), 'page.sessions[0].actualState');
});

test('settings owner decoder rejects capability-shaped or malformed values', () => {
  const owner = { id: 'agent-teams', namespace: 'subagent-model-selection-settings', label: '专家分工', settingsPageId: 'agent-teams.experts' };
  assert.deepEqual(decodeSettingsOwner(owner), owner);
  rejects(() => decodeSettingsOwner({ ...owner, capability: true }), 'owner.capability');
  rejects(() => decodeSettingsOwner({ ...owner, label: '' }), 'owner.label');
});

test('route keys compare provider and model only', () => {
  assert.equal(routeKey({ provider: 'a', model: 'b' }), routeKey({ provider: 'a', model: 'b', effort: 'high' } as { provider: string; model: string }));
});
