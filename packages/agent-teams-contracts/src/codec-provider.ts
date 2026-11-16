/** Strict decoders for Provider service inputs and route journals (contract section 3). */
import type { AccountId, DecisionId, OperationId, SessionId } from './ids.ts';
import {
  type AccountDecision, type AccountReceipt, type AccountSelectionRequest, type AccountSelectionResult,
  type EffectiveAccountPolicy, type FailureEvidence, type PhysicalRoute, type QuotaEvidence,
  type RecoveryRecord, type RoutingRecord, type SelectionIntent,
} from './provider.ts';
import { ContractDecodeError } from './errors.ts';
import {
  arrayOf, booleanOf, enumOf, idOf, integerOf, numberOf, optionalOf, optionalRecordOf,
  recordOf, requireKeys, summaryOf, tokenOf,
} from './codec-helpers.ts';
import { decodePrimaryAuthority, decodeRoute } from './codec-routing.ts';

export function decodeEffectiveAccountPolicy(value: unknown, path = 'policy'): EffectiveAccountPolicy {
  const record = recordOf(value, path);
  requireKeys(record, path, ['failover', 'source', 'revision', 'rebalance', 'preferResetOrder']);
  return {
    failover: enumOf(record.failover, `${path}.failover`, ['never', 'unavailable', 'always'] as const),
    source: enumOf(record.source, `${path}.source`, ['task', 'inherited', 'provider-config', 'default'] as const),
    revision: tokenOf(record.revision, `${path}.revision`),
    rebalance: enumOf(record.rebalance, `${path}.rebalance`, ['off', 'new-turn'] as const),
    preferResetOrder: booleanOf(record.preferResetOrder, `${path}.preferResetOrder`),
  };
}

export function decodeSelectionIntent(value: unknown, path = 'intent'): SelectionIntent {
  const record = recordOf(value, path);
  const kind = enumOf(record.kind, `${path}.kind`, ['automatic', 'explicit-account'] as const);
  if (kind === 'automatic') {
    requireKeys(record, path, ['kind']);
    return { kind };
  }
  requireKeys(record, path, ['kind', 'accountId']);
  return { kind, accountId: idOf<'public-account'>(record.accountId, `${path}.accountId`) as AccountId };
}

export function decodeFailureEvidence(value: unknown, path = 'failure'): FailureEvidence {
  const record = recordOf(value, path);
  requireKeys(record, path, ['category', 'code'], ['status', 'retryAfterMs', 'summary']);
  const status = optionalOf(record, 'status', path, (item, itemPath) => integerOf(item, itemPath, 100, 599));
  const retryAfterMs = optionalOf(record, 'retryAfterMs', path, (item, itemPath) => numberOf(item, itemPath, 0));
  const summary = optionalOf(record, 'summary', path, summaryOf);
  return {
    category: enumOf(record.category, `${path}.category`, ['transient', 'rate-limit', 'auth-unavailable', 'quota-exhausted', 'other'] as const),
    code: tokenOf(record.code, `${path}.code`, 80),
    ...(status === undefined ? {} : { status }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(summary === undefined ? {} : { summary }),
  };
}

export function decodeQuotaEvidence(value: unknown, path = 'quotaEvidence'): QuotaEvidence {
  const record = recordOf(value, path);
  requireKeys(record, path, ['accountId', 'state', 'observedAt', 'validUntil', 'source', 'evidenceId']);
  const observedAt = numberOf(record.observedAt, `${path}.observedAt`, 0);
  const validUntil = numberOf(record.validUntil, `${path}.validUntil`, 0);
  if (validUntil < observedAt) throw new ContractDecodeError(`${path}.validUntil`, 'a timestamp not before observedAt', `${validUntil} < ${observedAt}`);
  return {
    accountId: idOf<'public-account'>(record.accountId, `${path}.accountId`) as AccountId,
    state: enumOf(record.state, `${path}.state`, ['eligible', 'quota-exhausted', 'auth-unavailable', 'unknown'] as const),
    observedAt,
    validUntil,
    source: enumOf(record.source, `${path}.source`, ['provider-response', 'quota-snapshot'] as const),
    evidenceId: tokenOf(record.evidenceId, `${path}.evidenceId`),
  };
}

export function decodePhysicalRoute(value: unknown, path = 'physical'): PhysicalRoute {
  const record = recordOf(value, path);
  requireKeys(record, path, ['dispatch', 'accountId', 'bindingId', 'generation']);
  return {
    dispatch: decodeRoute(record.dispatch, `${path}.dispatch`),
    accountId: idOf<'public-account'>(record.accountId, `${path}.accountId`) as AccountId,
    bindingId: tokenOf(record.bindingId, `${path}.bindingId`),
    generation: integerOf(record.generation, `${path}.generation`, 0),
  };
}

export function decodeAccountSelectionRequest(value: unknown, path = 'request'): AccountSelectionRequest {
  const record = recordOf(value, path);
  requireKeys(record, path,
    ['apiVersion', 'operationId', 'sessionId', 'logical', 'policy', 'intent', 'failed', 'excluded', 'boundary', 'retry', 'quotaEvidence', 'epoch'],
    ['current', 'failure']);
  if (record.apiVersion !== 1) throw new ContractDecodeError(`${path}.apiVersion`, '1 for the Provider routing API');
  const current = optionalOf(record, 'current', path, decodePhysicalRoute);
  const failure = optionalOf(record, 'failure', path, decodeFailureEvidence);
  const boundary = recordOf(record.boundary, `${path}.boundary`);
  requireKeys(boundary, `${path}.boundary`, ['turn', 'step', 'attempt', 'reason']);
  const retry = recordOf(record.retry, `${path}.retry`);
  requireKeys(retry, `${path}.retry`, ['exhausted', 'committedOutput']);
  const epoch = recordOf(record.epoch, `${path}.epoch`);
  requireKeys(epoch, `${path}.epoch`, ['selectionSeq', 'resetSeq']);
  return {
    apiVersion: 1,
    operationId: idOf<'operation'>(record.operationId, `${path}.operationId`) as OperationId,
    sessionId: idOf<'session'>(record.sessionId, `${path}.sessionId`) as SessionId,
    logical: decodeRoute(record.logical, `${path}.logical`),
    policy: decodeEffectiveAccountPolicy(record.policy, `${path}.policy`),
    intent: decodeSelectionIntent(record.intent, `${path}.intent`),
    ...(current === undefined ? {} : { current }),
    failed: arrayOf(record.failed, `${path}.failed`, (item, itemPath) => {
      const row = recordOf(item, itemPath);
      requireKeys(row, itemPath, ['accountId', 'failure']);
      return { accountId: idOf<'public-account'>(row.accountId, `${itemPath}.accountId`) as AccountId, failure: decodeFailureEvidence(row.failure, `${itemPath}.failure`) };
    }, { max: 16 }),
    excluded: arrayOf(record.excluded, `${path}.excluded`, (item, itemPath) => idOf<'public-account'>(item, itemPath) as AccountId, { max: 16 }),
    boundary: {
      turn: integerOf(boundary.turn, `${path}.boundary.turn`, 0),
      step: integerOf(boundary.step, `${path}.boundary.step`, 0),
      attempt: integerOf(boundary.attempt, `${path}.boundary.attempt`, 0),
      reason: enumOf(boundary.reason, `${path}.boundary.reason`, ['initial', 'new-turn', 'retry', 'resume'] as const),
    },
    retry: { exhausted: booleanOf(retry.exhausted, `${path}.retry.exhausted`), committedOutput: booleanOf(retry.committedOutput, `${path}.retry.committedOutput`) },
    ...(failure === undefined ? {} : { failure }),
    quotaEvidence: arrayOf(record.quotaEvidence, `${path}.quotaEvidence`, decodeQuotaEvidence, { max: 32 }),
    epoch: { selectionSeq: integerOf(epoch.selectionSeq, `${path}.epoch.selectionSeq`, 0), resetSeq: integerOf(epoch.resetSeq, `${path}.epoch.resetSeq`, 0) },
  };
}

export function decodeAccountDecision(value: unknown, path = 'decision'): AccountDecision {
  const record = recordOf(value, path);
  requireKeys(record, path, ['decisionId', 'logical', 'physical', 'intent', 'policyRevision', 'reason', 'pinRevision'], ['switchedFrom', 'evidence']);
  const switchedFrom = optionalOf(record, 'switchedFrom', path, (item, itemPath) => idOf<'public-account'>(item, itemPath) as AccountId);
  const evidence = optionalOf(record, 'evidence', path, decodeQuotaEvidence);
  return {
    decisionId: idOf<'account-decision'>(record.decisionId, `${path}.decisionId`) as DecisionId,
    logical: decodeRoute(record.logical, `${path}.logical`),
    physical: decodePhysicalRoute(record.physical, `${path}.physical`),
    intent: decodeSelectionIntent(record.intent, `${path}.intent`),
    policyRevision: tokenOf(record.policyRevision, `${path}.policyRevision`),
    reason: enumOf(record.reason, `${path}.reason`, ['initial', 'explicit-pin', 'keep-pin', 'auth', 'quota', 'retry-exhausted', 'rebalance'] as const),
    pinRevision: integerOf(record.pinRevision, `${path}.pinRevision`, 0),
    ...(switchedFrom === undefined ? {} : { switchedFrom }),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

export function decodeAccountReceipt(value: unknown, path = 'receipt'): AccountReceipt {
  const record = recordOf(value, path);
  requireKeys(record, path, ['version', 'operationId', 'sessionId', 'at', 'turn', 'step', 'attempt', 'decision', 'phase'], ['failure']);
  if (record.version !== 1) throw new ContractDecodeError(`${path}.version`, '1 for an account receipt');
  const failure = optionalOf(record, 'failure', path, decodeFailureEvidence);
  return {
    version: 1,
    operationId: idOf<'operation'>(record.operationId, `${path}.operationId`) as OperationId,
    sessionId: idOf<'session'>(record.sessionId, `${path}.sessionId`) as SessionId,
    at: numberOf(record.at, `${path}.at`, 0),
    turn: integerOf(record.turn, `${path}.turn`, 0),
    step: integerOf(record.step, `${path}.step`, 0),
    attempt: integerOf(record.attempt, `${path}.attempt`, 0),
    decision: decodeAccountDecision(record.decision, `${path}.decision`),
    phase: enumOf(record.phase, `${path}.phase`, ['admitted', 'dispatched', 'failed'] as const),
    ...(failure === undefined ? {} : { failure }),
  };
}

/** The result union is decoded when a caller consumes a Provider response over a boundary. */
export function decodeAccountSelectionResult(value: unknown, path = 'result'): AccountSelectionResult {
  const record = recordOf(value, path);
  const kind = enumOf(record.kind, `${path}.kind`, ['selected', 'not-managed', 'unavailable', 'cancelled', 'persistence-failed'] as const);
  if (kind === 'selected') {
    requireKeys(record, path, ['kind', 'decision']);
    return { kind, decision: decodeAccountDecision(record.decision, `${path}.decision`) };
  }
  if (kind === 'not-managed' || kind === 'cancelled') {
    requireKeys(record, path, ['kind']);
    return { kind };
  }
  if (kind === 'persistence-failed') {
    requireKeys(record, path, ['kind', 'phase', 'outcome']);
    return {
      kind,
      phase: enumOf(record.phase, `${path}.phase`, ['pin', 'receipt'] as const),
      outcome: enumOf(record.outcome, `${path}.outcome`, ['not-committed', 'unknown'] as const),
    };
  }
  requireKeys(record, path, ['kind', 'reason'], ['failure', 'retryAfterMs']);
  const failure = optionalOf(record, 'failure', path, decodeFailureEvidence);
  const retryAfterMs = optionalOf(record, 'retryAfterMs', path, (item, itemPath) => numberOf(item, itemPath, 0));
  return {
    kind: 'unavailable',
    reason: enumOf(record.reason, `${path}.reason`, ['no-eligible-account', 'fixed-account-unavailable', 'evidence-unavailable', 'all-excluded', 'provider-detached'] as const),
    ...(failure === undefined ? {} : { failure }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

export function decodeRoutingRecord(value: unknown, path = 'record'): RoutingRecord {
  const record = recordOf(value, path);
  requireKeys(record, path,
    ['version', 'eventId', 'operationId', 'sessionId', 'at', 'turn', 'step', 'attempt', 'requested', 'logical', 'kind', 'phase', 'authority', 'epoch'],
    ['dispatch', 'previous', 'stickySince', 'account', 'failure', 'filteredHops']);
  if (record.version !== 2) throw new ContractDecodeError(`${path}.version`, '2 for a routing record');
  const dispatch = optionalOf(record, 'dispatch', path, decodeRoute);
  const previous = optionalOf(record, 'previous', path, (item, itemPath) => {
    const row = recordOf(item, itemPath);
    requireKeys(row, itemPath, ['logical', 'dispatch']);
    return { logical: decodeRoute(row.logical, `${itemPath}.logical`), dispatch: decodeRoute(row.dispatch, `${itemPath}.dispatch`) };
  });
  const stickySince = optionalOf(record, 'stickySince', path, (item, itemPath) => numberOf(item, itemPath, 0));
  const account = optionalOf(record, 'account', path, (item, itemPath) => {
    const row = recordOf(item, itemPath);
    requireKeys(row, itemPath, ['decisionId', 'accountId', 'bindingId', 'intent', 'pinRevision']);
    return {
      decisionId: idOf<'account-decision'>(row.decisionId, `${itemPath}.decisionId`) as DecisionId,
      accountId: idOf<'public-account'>(row.accountId, `${itemPath}.accountId`) as AccountId,
      bindingId: tokenOf(row.bindingId, `${itemPath}.bindingId`),
      intent: decodeSelectionIntent(row.intent, `${itemPath}.intent`),
      pinRevision: integerOf(row.pinRevision, `${itemPath}.pinRevision`, 0),
    };
  });
  const failure = optionalOf(record, 'failure', path, decodeFailureEvidence);
  const filteredHops = optionalOf(record, 'filteredHops', path, (item, itemPath) => arrayOf(item, itemPath, (hop, hopPath) => {
    const row = recordOf(hop, hopPath);
    requireKeys(row, hopPath, ['route', 'reason']);
    return { route: decodeRoute(row.route, `${hopPath}.route`), reason: enumOf(row.reason, `${hopPath}.reason`, ['outside-child-pool', 'selection-disabled', 'unregistered'] as const) };
  }, { max: 64 }));
  const epoch = recordOf(record.epoch, `${path}.epoch`);
  requireKeys(epoch, `${path}.epoch`, ['selectionSeq', 'resetSeq']);
  return {
    version: 2,
    eventId: tokenOf(record.eventId, `${path}.eventId`),
    operationId: idOf<'operation'>(record.operationId, `${path}.operationId`) as OperationId,
    sessionId: idOf<'session'>(record.sessionId, `${path}.sessionId`) as SessionId,
    at: numberOf(record.at, `${path}.at`, 0),
    turn: integerOf(record.turn, `${path}.turn`, 0),
    step: integerOf(record.step, `${path}.step`, 0),
    attempt: integerOf(record.attempt, `${path}.attempt`, 0),
    requested: decodeRoute(record.requested, `${path}.requested`),
    logical: decodeRoute(record.logical, `${path}.logical`),
    ...(dispatch === undefined ? {} : { dispatch }),
    ...(previous === undefined ? {} : { previous }),
    kind: enumOf(record.kind, `${path}.kind`, ['primary', 'retry', 'model-fallback', 'channel-fallback', 'account-switch', 'sticky', 'stop'] as const),
    phase: enumOf(record.phase, `${path}.phase`, ['admitted', 'dispatched', 'failed'] as const),
    authority: decodePrimaryAuthority(record.authority, `${path}.authority`),
    epoch: { selectionSeq: integerOf(epoch.selectionSeq, `${path}.epoch.selectionSeq`, 0), resetSeq: integerOf(epoch.resetSeq, `${path}.epoch.resetSeq`, 0) },
    ...(stickySince === undefined ? {} : { stickySince }),
    ...(account === undefined ? {} : { account }),
    ...(failure === undefined ? {} : { failure }),
    ...(filteredHops === undefined ? {} : { filteredHops }),
  };
}

export function decodeRecoveryRecord(value: unknown, path = 'recovery'): RecoveryRecord {
  const record = recordOf(value, path);
  requireKeys(record, path,
    ['version', 'sessionId', 'turn', 'step', 'requested', 'logical', 'dispatch', 'retryPolicyKey', 'retries', 'totalRetries', 'epoch', 'excludedAccounts', 'mode'],
    ['startedAt']);
  if (record.version !== 1) throw new ContractDecodeError(`${path}.version`, '1 for a recovery record');
  const startedAt = optionalOf(record, 'startedAt', path, (item, itemPath) => numberOf(item, itemPath, 0));
  const epoch = recordOf(record.epoch, `${path}.epoch`);
  requireKeys(epoch, `${path}.epoch`, ['selectionSeq', 'resetSeq']);
  return {
    version: 1,
    sessionId: idOf<'session'>(record.sessionId, `${path}.sessionId`) as SessionId,
    turn: integerOf(record.turn, `${path}.turn`, 0),
    step: integerOf(record.step, `${path}.step`, 0),
    requested: decodeRoute(record.requested, `${path}.requested`),
    logical: decodeRoute(record.logical, `${path}.logical`),
    dispatch: decodeRoute(record.dispatch, `${path}.dispatch`),
    retryPolicyKey: tokenOf(record.retryPolicyKey, `${path}.retryPolicyKey`),
    retries: integerOf(record.retries, `${path}.retries`, 0),
    totalRetries: integerOf(record.totalRetries, `${path}.totalRetries`, 0),
    ...(startedAt === undefined ? {} : { startedAt }),
    epoch: { selectionSeq: integerOf(epoch.selectionSeq, `${path}.epoch.selectionSeq`, 0), resetSeq: integerOf(epoch.resetSeq, `${path}.epoch.resetSeq`, 0) },
    excludedAccounts: arrayOf(record.excludedAccounts, `${path}.excludedAccounts`, (item, itemPath) => idOf<'public-account'>(item, itemPath) as AccountId, { max: 16 }),
    mode: enumOf(record.mode, `${path}.mode`, ['bounded', 'until-cancelled'] as const),
  };
}
