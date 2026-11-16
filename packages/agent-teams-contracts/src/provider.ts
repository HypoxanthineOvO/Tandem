/** Provider account selection service, contract section 3.1 and 3.4. */
import type { AccountId, DecisionId, OperationId, SessionId } from './ids.ts';
import type { PrimaryAuthority, Route } from './routing.ts';

export type AccountFailover = 'never' | 'unavailable' | 'always';
export interface EffectiveAccountPolicy {
  failover: AccountFailover;
  source: 'task' | 'inherited' | 'provider-config' | 'default';
  revision: string;
  rebalance: 'off' | 'new-turn';
  preferResetOrder: boolean;
}
export type SelectionIntent =
  | { kind: 'automatic' }
  | { kind: 'explicit-account'; accountId: AccountId };
export interface FailureEvidence {
  category: 'transient' | 'rate-limit' | 'auth-unavailable' | 'quota-exhausted' | 'other';
  code: string;
  status?: number;
  retryAfterMs?: number;
  /** Only bounded, redacted diagnostic text; no raw error object. */
  summary?: string;
}
export interface QuotaEvidence {
  accountId: AccountId;
  state: 'eligible' | 'quota-exhausted' | 'auth-unavailable' | 'unknown';
  observedAt: number;
  validUntil: number;
  source: 'provider-response' | 'quota-snapshot';
  evidenceId: string;
}
export interface PhysicalRoute {
  dispatch: Route;
  accountId: AccountId;
  /** Provider registry binding to the exact logical route. */
  bindingId: string;
  generation: number;
}
export interface AccountSelectionRequest {
  apiVersion: 1;
  /** One native attempt; retries get new ids. */
  operationId: OperationId;
  sessionId: SessionId;
  logical: Route;
  policy: EffectiveAccountPolicy;
  /** From durable user choice, never guessed from last header. */
  intent: SelectionIntent;
  current?: PhysicalRoute;
  failed: readonly { accountId: AccountId; failure: FailureEvidence }[];
  excluded: readonly AccountId[];
  boundary: { turn: number; step: number; attempt: number; reason: 'initial' | 'new-turn' | 'retry' | 'resume' };
  retry: { exhausted: boolean; committedOutput: boolean };
  failure?: FailureEvidence;
  quotaEvidence: readonly QuotaEvidence[];
  epoch: { selectionSeq: number; resetSeq: number };
}
export interface AccountDecision {
  decisionId: DecisionId;
  logical: Route;
  physical: PhysicalRoute;
  intent: SelectionIntent;
  policyRevision: string;
  reason: 'initial' | 'explicit-pin' | 'keep-pin' | 'auth' | 'quota' | 'retry-exhausted' | 'rebalance';
  pinRevision: number;
  switchedFrom?: AccountId;
  evidence?: QuotaEvidence;
}
export type AccountSelectionResult =
  | { kind: 'selected'; decision: AccountDecision }
  /** Not a Provider-owned logical alias; direct native route. */
  | { kind: 'not-managed' }
  | {
    kind: 'unavailable';
    reason: 'no-eligible-account' | 'fixed-account-unavailable' | 'evidence-unavailable' | 'all-excluded' | 'provider-detached';
    failure?: FailureEvidence;
    retryAfterMs?: number;
  }
  | { kind: 'cancelled' }
  | { kind: 'persistence-failed'; phase: 'pin' | 'receipt'; outcome: 'not-committed' | 'unknown' };
export interface AccountReceipt {
  version: 1;
  operationId: OperationId;
  sessionId: SessionId;
  at: number;
  turn: number;
  step: number;
  attempt: number;
  decision: AccountDecision;
  phase: 'admitted' | 'dispatched' | 'failed';
  failure?: FailureEvidence;
}
export interface AccountReceiptSink {
  appendAndFlush(receipt: AccountReceipt, signal: AbortSignal): Promise<void>;
}
export interface ProviderRoutingV1 {
  apiVersion: 1;
  generation: number;
  resolveAccountPolicy(input: {
    sessionId: SessionId;
    logical: Route;
    intent: SelectionIntent;
    task?: Partial<EffectiveAccountPolicy>;
  }): EffectiveAccountPolicy;
  selectAccount(input: AccountSelectionRequest, signal: AbortSignal): Promise<AccountSelectionResult>;
  /** Checks registered binding + generation, not visual route equality. */
  validateBinding(logical: Route, physical: PhysicalRoute): boolean;
  expandChannels(logical: Route, signal: AbortSignal): Promise<readonly Route[]>;
  classifyFailure(input: FailureEvidence, evidence: readonly QuotaEvidence[]): FailureEvidence;
  capacityHints(): readonly { id: string; providers: readonly string[]; maxConcurrent: number; revision: string }[];
  metadata(physical: Route): { providerName?: string; modelName?: string; accountLabel?: string } | undefined;
}

export interface RoutingRecord {
  version: 2;
  eventId: string;
  operationId: OperationId;
  sessionId: SessionId;
  at: number;
  turn: number;
  step: number;
  attempt: number;
  /** User/inherited primary, logical. */
  requested: Route;
  /** Authorized candidate for this attempt. */
  logical: Route;
  /** Absent for stop before any physical selection; never fabricate one. */
  dispatch?: Route;
  previous?: { logical: Route; dispatch: Route };
  kind: 'primary' | 'retry' | 'model-fallback' | 'channel-fallback' | 'account-switch' | 'sticky' | 'stop';
  phase: 'admitted' | 'dispatched' | 'failed';
  authority: PrimaryAuthority;
  epoch: { selectionSeq: number; resetSeq: number };
  stickySince?: number;
  account?: {
    decisionId: DecisionId;
    accountId: AccountId;
    bindingId: string;
    intent: SelectionIntent;
    pinRevision: number;
  };
  failure?: FailureEvidence;
  filteredHops?: readonly { route: Route; reason: 'outside-child-pool' | 'selection-disabled' | 'unregistered' }[];
}
export interface RecoveryRecord {
  version: 1;
  sessionId: SessionId;
  turn: number;
  step: number;
  requested: Route;
  logical: Route;
  dispatch: Route;
  retryPolicyKey: string;
  retries: number;
  totalRetries: number;
  startedAt?: number;
  epoch: { selectionSeq: number; resetSeq: number };
  excludedAccounts: readonly AccountId[];
  mode: 'bounded' | 'until-cancelled';
}
