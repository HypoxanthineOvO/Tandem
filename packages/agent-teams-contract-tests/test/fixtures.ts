/** Shared contract-matrix fixtures. Account ids, sessions and tokens are fictional. */
import type {
  AccountSelectionRequest, EffectiveAccountPolicy, FailureEvidence, QuotaEvidence, Route,
  RouteAuthority, RoutingRecord, RuntimeRow, SessionId,
} from '@tandem-dsh/agent-teams-contracts';
import { createFakeProvider, type FakeProvider, type FakeProviderAccount, type FakeProviderOptions } from '@tandem-dsh/agent-teams-fake-provider';

export const NOW = 1_000_000;

export const routeA: Route = { provider: 'alpha', model: 'model-a' };
export const routeB: Route = { provider: 'beta', model: 'model-b' };
export const routeC: Route = { provider: 'gamma', model: 'model-c' };

export const accountA: FakeProviderAccount = { accountId: 'account-a', bindingId: 'binding-a', provider: 'alpha', accountLabel: 'Account A' };
export const accountB: FakeProviderAccount = { accountId: 'account-b', bindingId: 'binding-b', provider: 'alpha', accountLabel: 'Account B' };

/** The default sink records admitted receipts so tests can assert on them. */
const recorder = { async appendAndFlush(): Promise<void> {} };

export function provider(overrides: Partial<FakeProviderOptions> = {}): FakeProvider {
  return createFakeProvider({
    accounts: [accountA, accountB],
    managedRoutes: [routeA],
    clock: () => NOW,
    receiptSink: recorder,
    ...overrides,
  });
}

export function policy(overrides: Partial<EffectiveAccountPolicy> = {}): EffectiveAccountPolicy {
  return {
    failover: 'unavailable',
    source: 'default',
    revision: 'policy-r1',
    rebalance: 'off',
    preferResetOrder: false,
    ...overrides,
  };
}

export interface RequestOptions {
  operationId?: string;
  sessionId?: string;
  logical?: Route;
  failover?: EffectiveAccountPolicy['failover'];
  rebalance?: EffectiveAccountPolicy['rebalance'];
  intent?: AccountSelectionRequest['intent'];
  current?: AccountSelectionRequest['current'];
  failed?: readonly { accountId: string; failure: FailureEvidence }[];
  excluded?: readonly string[];
  boundary?: Partial<AccountSelectionRequest['boundary']>;
  retry?: Partial<AccountSelectionRequest['retry']>;
  failure?: FailureEvidence;
  quotaEvidence?: readonly QuotaEvidence[];
  policyOverride?: Partial<EffectiveAccountPolicy>;
}

export function request(options: RequestOptions = {}): AccountSelectionRequest {
  const logical = options.logical ?? routeA;
  return {
    apiVersion: 1,
    operationId: options.operationId ?? 'op-1',
    sessionId: options.sessionId ?? 'session-a',
    logical,
    policy: policy({
      failover: options.failover ?? 'unavailable',
      ...(options.rebalance === undefined ? {} : { rebalance: options.rebalance }),
      ...options.policyOverride,
    }),
    intent: options.intent ?? { kind: 'automatic' },
    ...(options.current === undefined ? {} : { current: options.current }),
    failed: (options.failed ?? []) as unknown as AccountSelectionRequest['failed'],
    excluded: (options.excluded ?? []) as unknown as AccountSelectionRequest['excluded'],
    boundary: { turn: 1, step: 1, attempt: 0, reason: 'initial', ...options.boundary },
    retry: { exhausted: false, committedOutput: false, ...options.retry },
    ...(options.failure === undefined ? {} : { failure: options.failure }),
    quotaEvidence: options.quotaEvidence ?? [],
    epoch: { selectionSeq: 1, resetSeq: 0 },
  } as unknown as AccountSelectionRequest;
}

export function quota(accountId: string, state: QuotaEvidence['state'], validUntil = NOW + 60_000, observedAt = NOW - 1000): QuotaEvidence {
  return { accountId, state, observedAt, validUntil, source: 'provider-response', evidenceId: `evidence-${accountId}-${state}` } as unknown as QuotaEvidence;
}

export function authority(overrides: Partial<RouteAuthority> = {}): RouteAuthority {
  return {
    sessionId: 'main' as SessionId,
    primary: routeA,
    primaryAuthority: { kind: 'main-selection', selectionSeq: 1 },
    ...overrides,
  } as unknown as RouteAuthority;
}

export function childAuthority(pool: { enabled: boolean; routes: readonly Route[]; snapshotSeq?: number }, primary: Route = routeA, authorityKind: 'inherited' | 'explicit-child' = 'inherited'): RouteAuthority {
  return {
    sessionId: 'child' as SessionId,
    primary,
    primaryAuthority: authorityKind === 'inherited'
      ? { kind: 'inherited', parentId: 'manager' as SessionId, inheritedAtCreation: primary }
      : { kind: 'explicit-child', poolSnapshotSeq: pool.snapshotSeq ?? 1 },
    childPool: { enabled: pool.enabled, snapshotSeq: pool.snapshotSeq ?? 1, routes: pool.routes },
  } as unknown as RouteAuthority;
}

export function routingRecord(overrides: Partial<RoutingRecord> = {}): RoutingRecord {
  return {
    version: 2,
    eventId: 'event-1',
    operationId: 'op-1',
    sessionId: 'session-a',
    at: NOW,
    turn: 1,
    step: 1,
    attempt: 0,
    requested: routeA,
    logical: routeA,
    dispatch: routeA,
    kind: 'primary',
    phase: 'dispatched',
    authority: { kind: 'main-selection', selectionSeq: 1 },
    epoch: { selectionSeq: 1, resetSeq: 0 },
    ...overrides,
  } as unknown as RoutingRecord;
}

export function runtimeRow(overrides: Partial<RuntimeRow> = {}): RuntimeRow {
  return {
    sessionId: 'session-a',
    assigned: routeA,
    configured: routeA,
    actual: { logical: routeA, dispatch: routeA },
    actualState: 'observed',
    history: [routingRecord()],
    historyCount: 1,
    historyTruncated: false,
    ...overrides,
  } as unknown as RuntimeRow;
}
