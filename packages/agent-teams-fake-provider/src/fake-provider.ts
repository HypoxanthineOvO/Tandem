/**
 * In-memory Provider account-selection service (contract section 3).
 *
 * It exists so AgentTeams, Provider and Sidebar work can proceed in parallel:
 * it implements exactly `ProviderRoutingV1` semantics, keeps pins in memory,
 * writes receipts only through the injected sink, and never sleeps, calls a
 * model, starts a generic fallback or retries recursively.
 *
 * Behaviour that the contract leaves implicit is recorded in OPEN-QUESTIONS.md
 * (`metadata(Route)` cannot identify an account, the exact classifier mapping,
 * and how retries of a failed receipt are observed).
 */
import {
  ContractDecodeError, decodeAccountSelectionRequest, decodeRoute,
  routeKey, sameRoute,
  type AccountDecision, type AccountId, type AccountReceipt, type AccountReceiptSink,
  type AccountSelectionRequest, type AccountSelectionResult, type EffectiveAccountPolicy,
  type FailureEvidence, type PhysicalRoute, type ProviderRoutingV1, type QuotaEvidence,
  type Route, type SelectionIntent,
} from '@tandem-dsh/agent-teams-contracts';
import { classifyProviderFailure } from './classify.ts';

export class FakeProviderError extends Error {
  readonly code = 'fake-provider-misuse' as const;

  constructor(message: string) {
    super(message);
    this.name = 'FakeProviderError';
  }
}

export interface FakeProviderAccount {
  accountId: string;
  /** Provider registry binding to the exact logical route. */
  bindingId: string;
  /** Logical provider this account can serve. */
  provider: string;
  /** Optional model restriction; omitted means every model of the provider. */
  model?: string;
  providerName?: string;
  modelName?: string;
  accountLabel?: string;
  /** Per-account binding generation; defaults to the service generation. */
  generation?: number;
}

export interface FakePin {
  accountId: AccountId;
  pinRevision: number;
}

export interface FakeProviderOptions {
  generation?: number;
  accounts: readonly FakeProviderAccount[];
  /** Logical routes the Provider owns; any other logical route returns `not-managed`. */
  managedRoutes: readonly { provider: string; model: string }[];
  providerConfig?: Partial<EffectiveAccountPolicy>;
  /** Creation-time inherited account-policy snapshots, keyed by session id. */
  inheritedPolicies?: Readonly<Record<string, Partial<EffectiveAccountPolicy>>>;
  /** Channel expansion input; keys are `${provider}/${model}`. */
  channels?: Readonly<Record<string, readonly Route[]>>;
  capacityPools?: readonly { id: string; providers: readonly string[]; maxConcurrent: number; revision: string }[];
  receiptSink?: AccountReceiptSink;
  /** Simulate a pin write that did not land (`not-committed`) or is unknown. */
  pinWriteFailure?: 'not-committed' | 'unknown';
  /** Simulate the service being absent between requests. */
  detached?: boolean;
  clock?: () => number;
  /** Awaitable step before selection; tests use it to cancel a queued call. */
  beforeSelect?: (input: AccountSelectionRequest, signal: AbortSignal) => Promise<void>;
}

export interface FakeProviderDebug {
  pins(): ReadonlyMap<string, FakePin>;
  decisions(): readonly AccountDecision[];
  receipts(): readonly AccountReceipt[];
}

export interface FakeProvider extends ProviderRoutingV1 {
  /** Test-only inspection surface; not part of the Provider protocol. */
  debug: FakeProviderDebug;
}

type Unavailable = Extract<AccountSelectionResult, { kind: 'unavailable' }>;

interface Choice {
  account: FakeProviderAccount;
  reason: AccountDecision['reason'];
  switchedFrom?: AccountId;
  evidence?: QuotaEvidence;
}

interface OperationRecord {
  hash: string;
  decision: AccountDecision;
  receiptFlushed: boolean;
}

const OPTIONAL_LAYERS = ['failover', 'revision', 'rebalance', 'preferResetOrder'] as const;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function unavailable(reason: Unavailable['reason'], options: { failure?: FailureEvidence; retryAfterMs?: number } = {}): Unavailable {
  return {
    kind: 'unavailable',
    reason,
    ...(options.failure === undefined ? {} : { failure: options.failure }),
    ...(options.retryAfterMs === undefined ? {} : { retryAfterMs: options.retryAfterMs }),
  };
}

export function createFakeProvider(options: FakeProviderOptions): FakeProvider {
  const generation = options.generation ?? 1;
  if (!Number.isSafeInteger(generation) || generation < 0) throw new ContractDecodeError('options.generation', 'a non-negative safe integer');
  const clock = options.clock ?? Date.now;
  const accounts = options.accounts.map((account, index) => {
    const path = `options.accounts[${index}]`;
    if (typeof account.accountId !== 'string' || account.accountId.length === 0) throw new ContractDecodeError(`${path}.accountId`, 'a non-empty account id');
    if (typeof account.bindingId !== 'string' || account.bindingId.length === 0) throw new ContractDecodeError(`${path}.bindingId`, 'a non-empty binding id');
    if (typeof account.provider !== 'string' || account.provider.length === 0) throw new ContractDecodeError(`${path}.provider`, 'a non-empty provider id');
    return account;
  });
  const accountsById = new Map(accounts.map(account => [account.accountId as AccountId, account]));
  const managed = new Set(options.managedRoutes.map(route => routeKey(route)));
  const pins = new Map<string, FakePin>();
  const operations = new Map<string, OperationRecord>();
  const decisions: AccountDecision[] = [];
  const receipts: AccountReceipt[] = [];
  let decisionCounter = 0;

  const now = (): number => clock();

  const accountServes = (account: FakeProviderAccount, logical: Route): boolean =>
    account.provider === logical.provider && (account.model === undefined || account.model === logical.model);

  const physicalOf = (account: FakeProviderAccount, logical: Route): PhysicalRoute => ({
    dispatch: logical,
    accountId: account.accountId as AccountId,
    bindingId: account.bindingId,
    generation: account.generation ?? generation,
  });

  const pinKeyOf = (request: AccountSelectionRequest): string => `${request.sessionId}\u0000${routeKey(request.logical)}`;

  const freshEvidence = (request: AccountSelectionRequest, accountId: AccountId): QuotaEvidence | undefined => {
    const stamp = now();
    return request.quotaEvidence.find(item => item.accountId === accountId
      && item.validUntil >= item.observedAt
      && item.validUntil > stamp
      && (item.state === 'quota-exhausted' || item.state === 'auth-unavailable'));
  };

  const failureFor = (request: AccountSelectionRequest, accountId: AccountId): FailureEvidence | undefined => {
    const explicit = request.failed.find(row => row.accountId === accountId);
    if (explicit !== undefined) return explicit.failure;
    const evidence = freshEvidence(request, accountId);
    if (evidence === undefined) return undefined;
    return {
      category: evidence.state === 'auth-unavailable' ? 'auth-unavailable' : 'quota-exhausted',
      code: evidence.state,
    };
  };

  const ineligible = (request: AccountSelectionRequest, accountId: AccountId): boolean =>
    request.excluded.includes(accountId) || failureFor(request, accountId) !== undefined;

  const candidatesFor = (request: AccountSelectionRequest): FakeProviderAccount[] =>
    accounts.filter(account => accountServes(account, request.logical));

  const pick = (request: AccountSelectionRequest, exclude?: AccountId): FakeProviderAccount | undefined =>
    candidatesFor(request).find(account => account.accountId !== exclude && !ineligible(request, account.accountId as AccountId));

  const allExcluded = (request: AccountSelectionRequest): boolean => {
    const candidates = candidatesFor(request);
    return candidates.length > 0 && candidates.every(account => request.excluded.includes(account.accountId as AccountId));
  };

  const canSwitch = (request: AccountSelectionRequest, failure: FailureEvidence): boolean => {
    const definite = failure.category === 'auth-unavailable' || failure.category === 'quota-exhausted';
    if (request.policy.failover === 'unavailable') return definite;
    if (request.policy.failover === 'always') {
      // `until-cancelled` never reports an exhausted temporary budget, so it cannot qualify here.
      return definite || (request.retry.exhausted && !request.retry.committedOutput);
    }
    return false;
  };

  const switchReason = (failure: FailureEvidence): AccountDecision['reason'] => {
    if (failure.category === 'auth-unavailable') return 'auth';
    if (failure.category === 'quota-exhausted') return 'quota';
    return 'retry-exhausted';
  };

  const rebalanceAllowed = (request: AccountSelectionRequest): boolean =>
    request.intent.kind === 'automatic'
    && request.policy.rebalance === 'new-turn'
    && request.policy.failover !== 'never'
    && request.boundary.step === 1
    && request.boundary.reason === 'new-turn';

  const choose = (request: AccountSelectionRequest): Choice | Unavailable => {
    const pinned = pins.get(pinKeyOf(request));
    const currentAccountId = (request.current?.accountId ?? pinned?.accountId) as AccountId | undefined;
    const currentBindingInvalid = request.current !== undefined && !validateBinding(request.logical, request.current);

    if (request.intent.kind === 'explicit-account') {
      const target = accountsById.get(request.intent.accountId);
      if (target === undefined || !accountServes(target, request.logical)) return unavailable('fixed-account-unavailable');
      const failure: FailureEvidence | undefined = currentBindingInvalid
        ? { category: 'other', code: 'BINDING_INVALID' }
        : failureFor(request, target.accountId as AccountId)
          ?? (currentAccountId === target.accountId ? request.failure : undefined);
      if (failure === undefined) {
        return { account: target, reason: currentAccountId === target.accountId ? 'keep-pin' : 'explicit-pin' };
      }
      if (!canSwitch(request, failure) || request.retry.committedOutput) {
        return unavailable('fixed-account-unavailable', { failure, ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }) });
      }
      const next = pick(request, target.accountId as AccountId);
      if (next === undefined) return unavailable(allExcluded(request) ? 'all-excluded' : 'no-eligible-account', { failure });
      const evidence = freshEvidence(request, target.accountId as AccountId);
      return { account: next, reason: switchReason(failure), switchedFrom: target.accountId as AccountId, ...(evidence === undefined ? {} : { evidence }) };
    }

    if (currentAccountId === undefined) {
      const first = pick(request);
      if (first === undefined) return unavailable(allExcluded(request) ? 'all-excluded' : 'no-eligible-account');
      return { account: first, reason: 'initial' };
    }

    let failure: FailureEvidence | undefined = currentBindingInvalid
      ? { category: 'other', code: 'BINDING_INVALID' }
      : accountsById.has(currentAccountId)
        ? failureFor(request, currentAccountId)
        : { category: 'other', code: 'BINDING_LOST' };
    // `failure` describes the failure of the current attempt; it may be absent from `failed`.
    if (failure === undefined) failure = request.failure;
    if (failure === undefined && request.excluded.includes(currentAccountId)) failure = { category: 'other', code: 'EXCLUDED' };

    if (failure === undefined) {
      if (rebalanceAllowed(request)) {
        const next = pick(request);
        if (next === undefined) return unavailable(allExcluded(request) ? 'all-excluded' : 'no-eligible-account');
        return next.accountId === currentAccountId
          ? { account: next, reason: 'keep-pin' }
          : { account: next, reason: 'rebalance', switchedFrom: currentAccountId };
      }
      const account = accountsById.get(currentAccountId);
      if (account === undefined || !accountServes(account, request.logical)) return unavailable('no-eligible-account');
      return { account, reason: 'keep-pin' };
    }

    if (request.policy.failover === 'never') {
      return unavailable('fixed-account-unavailable', { failure, ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }) });
    }
    if (!canSwitch(request, failure) || request.retry.committedOutput) {
      return unavailable('no-eligible-account', { failure, ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }) });
    }
    const next = pick(request, currentAccountId);
    if (next === undefined) return unavailable(allExcluded(request) ? 'all-excluded' : 'no-eligible-account', { failure });
    const evidence = freshEvidence(request, currentAccountId);
    return { account: next, reason: switchReason(failure), switchedFrom: currentAccountId, ...(evidence === undefined ? {} : { evidence }) };
  };

  const admittedReceipt = (request: AccountSelectionRequest, decision: AccountDecision): AccountReceipt => ({
    version: 1,
    operationId: request.operationId,
    sessionId: request.sessionId,
    at: now(),
    turn: request.boundary.turn,
    step: request.boundary.step,
    attempt: request.boundary.attempt,
    decision,
    phase: 'admitted',
  });

  const flushReceipt = async (receipt: AccountReceipt, signal: AbortSignal): Promise<'ok' | 'cancelled' | 'failed'> => {
    if (options.receiptSink === undefined) return 'ok';
    try {
      await options.receiptSink.appendAndFlush(receipt, signal);
      receipts.push(receipt);
      return 'ok';
    } catch {
      return signal.aborted ? 'cancelled' : 'failed';
    }
  };

  const resolveAccountPolicy: ProviderRoutingV1['resolveAccountPolicy'] = input => {
    const layers: [EffectiveAccountPolicy['source'], Partial<EffectiveAccountPolicy> | undefined][] = [
      ['task', input.task],
      ['inherited', options.inheritedPolicies?.[input.sessionId]],
      ['provider-config', options.providerConfig],
    ];
    const merged: Partial<EffectiveAccountPolicy> = {};
    let source: EffectiveAccountPolicy['source'] = 'default';
    let sourceAssigned = false;
    for (const [layerSource, layer] of layers) {
      if (layer === undefined) continue;
      for (const field of OPTIONAL_LAYERS) {
        const value = layer[field];
        if (value !== undefined && merged[field] === undefined) {
          (merged as Record<string, unknown>)[field] = value;
          // The source names the highest-priority layer that contributed any value.
          if (field !== 'revision' && !sourceAssigned) {
            source = layerSource;
            sourceAssigned = true;
          }
        }
      }
    }
    const failover: EffectiveAccountPolicy['failover'] = merged.failover
      ?? (input.intent.kind === 'explicit-account' ? 'never' : 'unavailable');
    return {
      failover,
      source,
      revision: merged.revision ?? `default:${source}`,
      rebalance: merged.rebalance ?? 'off',
      preferResetOrder: merged.preferResetOrder ?? false,
    };
  };

  const validateBinding: ProviderRoutingV1['validateBinding'] = (logical, physical) => {
    const account = accountsById.get(physical.accountId);
    if (account === undefined) return false;
    if (account.bindingId !== physical.bindingId) return false;
    if (!accountServes(account, logical)) return false;
    if (!sameRoute(physical.dispatch, logical)) return false;
    if (physical.generation !== (account.generation ?? generation)) return false;
    return generation === physical.generation;
  };

  const selectAccount = async (input: AccountSelectionRequest, signal: AbortSignal): Promise<AccountSelectionResult> => {
    const request = decodeAccountSelectionRequest(input);
    if (options.detached) return unavailable('provider-detached');
    if (signal.aborted) return { kind: 'cancelled' };
    if (!managed.has(routeKey(request.logical))) return { kind: 'not-managed' };
    const hash = canonical(request);
    const existing = operations.get(request.operationId);
    if (existing !== undefined) {
      if (existing.hash !== hash) throw new FakeProviderError('operationId is reused for a different request; retries must replay the same attempt');
      if (signal.aborted) return { kind: 'cancelled' };
      if (!existing.receiptFlushed) {
        const outcome = await flushReceipt(admittedReceipt(request, existing.decision), signal);
        if (outcome === 'cancelled') return { kind: 'cancelled' };
        if (outcome === 'failed') return { kind: 'persistence-failed', phase: 'receipt', outcome: 'unknown' };
        existing.receiptFlushed = true;
      }
      return { kind: 'selected', decision: existing.decision };
    }
    await options.beforeSelect?.(request, signal);
    if (signal.aborted) return { kind: 'cancelled' };
    const choice = choose(request);
    if ('kind' in choice) return choice;
    const physical = physicalOf(choice.account, request.logical);
    const previousPin = pins.get(pinKeyOf(request));
    const pinChanged = previousPin?.accountId !== physical.accountId;
    const pinRevision = pinChanged ? (previousPin?.pinRevision ?? 0) + 1 : previousPin?.pinRevision ?? 1;
    decisionCounter += 1;
    const decision: AccountDecision = {
      decisionId: `fake-decision-${decisionCounter}` as AccountDecision['decisionId'],
      logical: request.logical,
      physical,
      intent: request.intent,
      policyRevision: request.policy.revision,
      reason: choice.reason,
      pinRevision,
      ...(choice.switchedFrom === undefined ? {} : { switchedFrom: choice.switchedFrom }),
      ...(choice.evidence === undefined ? {} : { evidence: choice.evidence }),
    };
    if (pinChanged) {
      if (options.pinWriteFailure !== undefined) {
        return { kind: 'persistence-failed', phase: 'pin', outcome: options.pinWriteFailure };
      }
      pins.set(pinKeyOf(request), { accountId: physical.accountId, pinRevision });
    }
    const record: OperationRecord = { hash, decision, receiptFlushed: false };
    operations.set(request.operationId, record);
    const outcome = await flushReceipt(admittedReceipt(request, decision), signal);
    if (outcome === 'cancelled') return { kind: 'cancelled' };
    if (outcome === 'failed') return { kind: 'persistence-failed', phase: 'receipt', outcome: 'unknown' };
    record.receiptFlushed = true;
    decisions.push(decision);
    return { kind: 'selected', decision };
  };

  const expandChannels: ProviderRoutingV1['expandChannels'] = async (logical, signal) => {
    const route = decodeRoute(logical);
    signal.throwIfAborted();
    return options.channels?.[`${route.provider}/${route.model}`] ?? [route];
  };

  return {
    apiVersion: 1,
    generation,
    resolveAccountPolicy,
    selectAccount,
    validateBinding,
    expandChannels,
    classifyFailure: (input, evidence) => classifyProviderFailure(input, evidence, now()),
    capacityHints: () => [...(options.capacityPools ?? [])],
    metadata: physical => {
      const account = accounts.find(candidate => accountServes(candidate, physical));
      if (account === undefined) return undefined;
      return {
        ...(account.providerName === undefined ? {} : { providerName: account.providerName }),
        ...(account.modelName === undefined ? {} : { modelName: account.modelName }),
        ...(account.accountLabel === undefined ? {} : { accountLabel: account.accountLabel }),
      };
    },
    debug: {
      pins: () => pins,
      decisions: () => decisions,
      receipts: () => receipts,
    },
  };
}

/** Decode helper used by tests that build requests from JSON. */
export function decodeRequest(value: unknown): AccountSelectionRequest {
  return decodeAccountSelectionRequest(value);
}

/** Re-exported for callers that classify without a Provider instance. */
export { classifyProviderFailure, sanitizeFailureSummary } from './classify.ts';
export type { FailureEvidence, QuotaEvidence, SelectionIntent };
