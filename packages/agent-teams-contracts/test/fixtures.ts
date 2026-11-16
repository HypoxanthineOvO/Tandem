/** Shared valid boundary values for decoder tests. All ids and accounts are fictional. */
import type {
  AccountReceipt, AccountSelectionRequest, ExpertRoutingV3, RouteAuthority, RoutingRecord, RuntimeRow,
} from '../src/index.ts';

export function emptyRouting(): ExpertRoutingV3 {
  const roles = {} as ExpertRoutingV3['roles'];
  for (const role of ['executor-light', 'executor', 'mentor', 'reviewer', 'consultant', 'writer', 'frontend', 'media', 'computer'] as const) {
    roles[role] = { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' };
  }
  return { version: 3, roles, extraModels: [] };
}

export function selectionRequest(): AccountSelectionRequest {
  return {
    apiVersion: 1,
    operationId: 'op-1',
    sessionId: 'session-a',
    logical: { provider: 'alpha', model: 'model-a', effort: 'high' },
    policy: { failover: 'unavailable', source: 'default', revision: 'policy-r1', rebalance: 'off', preferResetOrder: false },
    intent: { kind: 'automatic' },
    current: { dispatch: { provider: 'alpha', model: 'model-a' }, accountId: 'account-a', bindingId: 'binding-a', generation: 1 },
    failed: [],
    excluded: [],
    boundary: { turn: 1, step: 1, attempt: 0, reason: 'initial' },
    retry: { exhausted: false, committedOutput: false },
    quotaEvidence: [],
    epoch: { selectionSeq: 1, resetSeq: 0 },
  } as unknown as AccountSelectionRequest;
}

export function selectionDecision() {
  return {
    decisionId: 'decision-1',
    logical: { provider: 'alpha', model: 'model-a' },
    physical: { dispatch: { provider: 'alpha', model: 'model-a' }, accountId: 'account-a', bindingId: 'binding-a', generation: 1 },
    intent: { kind: 'automatic' },
    policyRevision: 'policy-r1',
    reason: 'initial',
    pinRevision: 1,
  };
}

export function accountReceipt(): AccountReceipt {
  return {
    version: 1,
    operationId: 'op-1',
    sessionId: 'session-a',
    at: 1000,
    turn: 1,
    step: 1,
    attempt: 0,
    decision: selectionDecision(),
    phase: 'admitted',
  } as AccountReceipt;
}

export function routeAuthority(): RouteAuthority {
  return {
    sessionId: 'manager',
    primary: { provider: 'alpha', model: 'model-a' },
    primaryAuthority: { kind: 'inherited', parentId: 'main', inheritedAtCreation: { provider: 'alpha', model: 'model-a' } },
    childPool: { enabled: true, snapshotSeq: 1, routes: [{ provider: 'beta', model: 'model-b' }] },
  } as unknown as RouteAuthority;
}

export function routingRecord() {
  return {
    version: 2,
    eventId: 'event-1',
    operationId: 'op-1',
    sessionId: 'session-a',
    at: 1000,
    turn: 1,
    step: 1,
    attempt: 0,
    requested: { provider: 'alpha', model: 'model-a' },
    logical: { provider: 'alpha', model: 'model-a' },
    kind: 'primary',
    phase: 'admitted',
    authority: { kind: 'main-selection', selectionSeq: 1 },
    epoch: { selectionSeq: 1, resetSeq: 0 },
  };
}

export function runtimeRow(): RuntimeRow {
  return {
    sessionId: 'session-a',
    configured: { provider: 'alpha', model: 'model-a' },
    actual: { logical: { provider: 'alpha', model: 'model-a' }, dispatch: { provider: 'alpha', model: 'model-a' } },
    actualState: 'observed',
    history: [routingRecord()],
    historyCount: 1,
    historyTruncated: false,
  } as unknown as RuntimeRow;
}
