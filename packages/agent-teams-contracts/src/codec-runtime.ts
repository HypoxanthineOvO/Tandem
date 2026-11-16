/** Strict decoders for runtime RPC inputs/outputs (contract section 4.1). */
import type { OperationId, SessionId } from './ids.ts';
import { ROLE_IDS, type RoleId } from './routing.ts';
import { type RuntimePage, type RuntimeQuery, type RuntimeRow, type RuntimeRoute } from './runtime.ts';
import { ContractDecodeError } from './errors.ts';
import {
  arrayOf, booleanOf, enumOf, idOf, integerOf, numberOf, optionalOf, optionalRecordOf, recordOf,
  requireKeys, textOf, tokenOf,
} from './codec-helpers.ts';
import { decodeFailureEvidence, decodeRoutingRecord } from './codec-provider.ts';
import { decodeRoute } from './codec-routing.ts';

export function decodeRuntimeQuery(value: unknown, path = 'query'): RuntimeQuery {
  const record = recordOf(value, path);
  requireKeys(record, path, ['viewerSessionId'], ['sessionIds', 'offset', 'limit']);
  const sessionIds = optionalOf(record, 'sessionIds', path, (item, itemPath) => {
    const ids = arrayOf(item, itemPath, (entry, entryPath) => idOf<'session'>(entry, entryPath) as SessionId, { max: 64 });
    if (new Set(ids).size !== ids.length) throw new ContractDecodeError(itemPath, 'unique session ids');
    return ids;
  });
  const offset = optionalOf(record, 'offset', path, (item, itemPath) => integerOf(item, itemPath, 0));
  const limit = optionalOf(record, 'limit', path, (item, itemPath) => integerOf(item, itemPath, 1, 64));
  return {
    viewerSessionId: idOf<'session'>(record.viewerSessionId, `${path}.viewerSessionId`) as SessionId,
    ...(sessionIds === undefined ? {} : { sessionIds }),
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function decodeRuntimeRoute(value: unknown, path: string): RuntimeRoute {
  const record = recordOf(value, path);
  requireKeys(record, path, ['logical', 'dispatch'], ['display']);
  const display = optionalRecordOf(record, 'display', path, [], ['providerName', 'modelName', 'accountLabel']);
  return {
    logical: decodeRoute(record.logical, `${path}.logical`),
    dispatch: decodeRoute(record.dispatch, `${path}.dispatch`),
    ...(display === undefined ? {} : {
      display: {
        ...(display.providerName === undefined ? {} : { providerName: textOf(display.providerName, `${path}.display.providerName`) }),
        ...(display.modelName === undefined ? {} : { modelName: textOf(display.modelName, `${path}.display.modelName`) }),
        ...(display.accountLabel === undefined ? {} : { accountLabel: textOf(display.accountLabel, `${path}.display.accountLabel`) }),
      },
    }),
  };
}

export function decodeRuntimeRow(value: unknown, path = 'row'): RuntimeRow {
  const record = recordOf(value, path);
  requireKeys(record, path,
    ['sessionId', 'actualState', 'history', 'historyCount', 'historyTruncated'],
    ['assigned', 'configured', 'actual', 'evidence', 'role', 'status', 'lastTool', 'lastUpdate', 'requestCount', 'tokenUsage', 'recentFailure', 'quota']);
  const assigned = optionalOf(record, 'assigned', path, decodeRoute);
  const configured = optionalOf(record, 'configured', path, decodeRoute);
  const actual = optionalOf(record, 'actual', path, decodeRuntimeRoute);
  const evidence = optionalRecordOf(record, 'evidence', path, ['eventType', 'seq', 'at'], ['operationId']);
  const role = optionalRecordOf(record, 'role', path, ['id', 'label', 'source']);
  const lastTool = optionalRecordOf(record, 'lastTool', path, ['name', 'status'], ['at']);
  const tokenUsage = optionalRecordOf(record, 'tokenUsage', path, ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']);
  const recentFailure = optionalRecordOf(record, 'recentFailure', path, ['at', 'logical', 'failure']);
  const quota = optionalRecordOf(record, 'quota', path, ['source', 'observedAt', 'validUntil'], ['remainingPercent', 'resetAt']);
  return {
    sessionId: idOf<'session'>(record.sessionId, `${path}.sessionId`) as SessionId,
    ...(assigned === undefined ? {} : { assigned }),
    ...(configured === undefined ? {} : { configured }),
    ...(actual === undefined ? {} : { actual }),
    actualState: enumOf(record.actualState, `${path}.actualState`, ['observed', 'not-requested', 'unavailable'] as const),
    ...(evidence === undefined ? {} : {
      evidence: {
        eventType: enumOf(evidence.eventType, `${path}.evidence.eventType`, ['request/header', 'request/context', 'account-dispatch'] as const),
        seq: integerOf(evidence.seq, `${path}.evidence.seq`, 0),
        at: numberOf(evidence.at, `${path}.evidence.at`, 0),
        ...(evidence.operationId === undefined ? {} : { operationId: idOf<'operation'>(evidence.operationId, `${path}.evidence.operationId`) as OperationId }),
      },
    }),
    ...(role === undefined ? {} : {
      role: {
        id: role.id === 'manager' ? 'manager' as const : enumOf(role.id, `${path}.role.id`, ROLE_IDS) as RoleId,
        label: textOf(role.label, `${path}.role.label`),
        source: tokenOf(role.source, `${path}.role.source`),
      },
    }),
    ...(record.status === undefined ? {} : { status: textOf(record.status, `${path}.status`) }),
    ...(lastTool === undefined ? {} : {
      lastTool: {
        name: tokenOf(lastTool.name, `${path}.lastTool.name`),
        status: tokenOf(lastTool.status, `${path}.lastTool.status`),
        ...(lastTool.at === undefined ? {} : { at: numberOf(lastTool.at, `${path}.lastTool.at`, 0) }),
      },
    }),
    ...(record.lastUpdate === undefined ? {} : { lastUpdate: textOf(record.lastUpdate, `${path}.lastUpdate`) }),
    ...(record.requestCount === undefined ? {} : { requestCount: integerOf(record.requestCount, `${path}.requestCount`, 0) }),
    ...(tokenUsage === undefined ? {} : {
      tokenUsage: {
        uncachedInputTokens: integerOf(tokenUsage.uncachedInputTokens, `${path}.tokenUsage.uncachedInputTokens`, 0),
        cacheReadTokens: integerOf(tokenUsage.cacheReadTokens, `${path}.tokenUsage.cacheReadTokens`, 0),
        cacheWriteTokens: integerOf(tokenUsage.cacheWriteTokens, `${path}.tokenUsage.cacheWriteTokens`, 0),
        outputTokens: integerOf(tokenUsage.outputTokens, `${path}.tokenUsage.outputTokens`, 0),
      },
    }),
    ...(recentFailure === undefined ? {} : {
      recentFailure: {
        at: numberOf(recentFailure.at, `${path}.recentFailure.at`, 0),
        logical: decodeRoute(recentFailure.logical, `${path}.recentFailure.logical`),
        failure: decodeFailureEvidence(recentFailure.failure, `${path}.recentFailure.failure`),
      },
    }),
    ...(quota === undefined ? {} : {
      quota: {
        source: enumOf(quota.source, `${path}.quota.source`, ['provider'] as const),
        observedAt: numberOf(quota.observedAt, `${path}.quota.observedAt`, 0),
        validUntil: numberOf(quota.validUntil, `${path}.quota.validUntil`, 0),
        ...(quota.remainingPercent === undefined ? {} : { remainingPercent: numberOf(quota.remainingPercent, `${path}.quota.remainingPercent`, 0) }),
        ...(quota.resetAt === undefined ? {} : { resetAt: numberOf(quota.resetAt, `${path}.quota.resetAt`, 0) }),
      },
    }),
    history: arrayOf(record.history, `${path}.history`, decodeRoutingRecord, { max: 256 }),
    historyCount: integerOf(record.historyCount, `${path}.historyCount`, 0),
    historyTruncated: booleanOf(record.historyTruncated, `${path}.historyTruncated`),
  };
}

export function decodeRuntimePage(value: unknown, path = 'page'): RuntimePage {
  const record = recordOf(value, path);
  requireKeys(record, path, ['version', 'sessions', 'offset', 'truncated', 'revision'], ['nextOffset']);
  if (record.version !== 1) throw new ContractDecodeError(`${path}.version`, '1 for a runtime page');
  const offset = integerOf(record.offset, `${path}.offset`, 0);
  const nextOffset = optionalOf(record, 'nextOffset', path, (item, itemPath) => integerOf(item, itemPath, 0));
  if (nextOffset !== undefined && nextOffset <= offset) throw new ContractDecodeError(`${path}.nextOffset`, 'an offset after this page', 'nextOffset must advance');
  return {
    version: 1,
    sessions: arrayOf(record.sessions, `${path}.sessions`, decodeRuntimeRow, { max: 64 }),
    offset,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    truncated: booleanOf(record.truncated, `${path}.truncated`),
    revision: tokenOf(record.revision, `${path}.revision`),
  };
}
