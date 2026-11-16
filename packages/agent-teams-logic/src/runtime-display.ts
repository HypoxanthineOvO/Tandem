/**
 * Degraded runtime display projection (contract section 4.1).
 *
 * This is the pure half of the Sidebar rules: it only re-states facts already
 * present in a `RuntimeRow`. It never promotes `configured`/`assigned` into
 * `actual`, never turns a registry hit or an old success into a quota claim, and
 * hides expired Provider evidence.
 */
import type { FailureEvidence, RoutingRecord, RuntimePage, RuntimeRow, SessionId } from '@tandem-dsh/agent-teams-contracts';

export interface RuntimeDisplayInput {
  row: RuntimeRow;
  /** Provider routing service installed (quota evidence is Provider-owned). */
  providerAvailable: boolean;
  /** Runtime RPC reachable; false clears stale actual/quota values. */
  rpcAvailable: boolean;
  /** Injected clock for deterministic tests. */
  now?: number;
}

export interface RuntimeDisplayActual {
  provider: string;
  model: string;
  providerName: string;
  modelName: string;
  accountLabel?: string;
}

export interface RuntimeDisplayQuota {
  observedAt: number;
  validUntil: number;
  remainingPercent?: number;
  resetAt?: number;
}

export interface RuntimeFailureLabel {
  category: FailureEvidence['category'];
  /** Category label only; never a positive balance or connection claim. */
  label: string;
  at: number;
}

export interface RuntimeRowDisplay {
  sessionId: SessionId;
  actualState: RuntimeRow['actualState'];
  actual?: RuntimeDisplayActual;
  quota?: RuntimeDisplayQuota;
  recentFailure?: RuntimeFailureLabel;
  lastKind?: RoutingRecord['kind'];
  isAccountSwitchOnly: boolean;
}

const FAILURE_LABELS: Record<FailureEvidence['category'], string> = {
  'quota-exhausted': '最近额度不足',
  'auth-unavailable': '授权失败',
  'rate-limit': '最近限流',
  transient: '最近请求失败',
  other: '最近请求失败',
};

export function describeRuntimeRow(input: RuntimeDisplayInput): RuntimeRowDisplay {
  const { row } = input;
  if (!input.rpcAvailable) {
    return { sessionId: row.sessionId, actualState: 'unavailable', isAccountSwitchOnly: false };
  }
  const now = input.now ?? Date.now();
  const history = row.history;
  const lastKind = history.at(-1)?.kind;
  const display: RuntimeRowDisplay = {
    sessionId: row.sessionId,
    actualState: row.actualState,
    lastKind,
    isAccountSwitchOnly: lastKind === 'account-switch',
  };
  if (row.actualState === 'observed' && row.actual !== undefined) {
    display.actual = {
      provider: row.actual.logical.provider,
      model: row.actual.logical.model,
      providerName: row.actual.display?.providerName ?? row.actual.logical.provider,
      modelName: row.actual.display?.modelName ?? row.actual.logical.model,
      ...(row.actual.display?.accountLabel === undefined ? {} : { accountLabel: row.actual.display.accountLabel }),
    };
  }
  if (input.providerAvailable && row.quota !== undefined && row.quota.validUntil >= row.quota.observedAt && row.quota.validUntil > now) {
    display.quota = {
      observedAt: row.quota.observedAt,
      validUntil: row.quota.validUntil,
      ...(row.quota.remainingPercent === undefined ? {} : { remainingPercent: row.quota.remainingPercent }),
      ...(row.quota.resetAt === undefined ? {} : { resetAt: row.quota.resetAt }),
    };
  }
  if (row.recentFailure !== undefined) {
    display.recentFailure = {
      category: row.recentFailure.failure.category,
      label: FAILURE_LABELS[row.recentFailure.failure.category],
      at: row.recentFailure.at,
    };
  }
  return display;
}

export interface RuntimePageDisplay {
  /** RPC missing: callers must show unavailable and drop the previous actual values. */
  unavailable: boolean;
  sessions: readonly RuntimeRowDisplay[];
}

export function describeRuntimePage(input: {
  page?: RuntimePage;
  providerAvailable: boolean;
  rpcAvailable: boolean;
  now?: number;
}): RuntimePageDisplay {
  if (!input.rpcAvailable) return { unavailable: true, sessions: [] };
  const page = input.page;
  if (page === undefined) return { unavailable: true, sessions: [] };
  return {
    unavailable: false,
    sessions: page.sessions.map(row => describeRuntimeRow({
      row,
      providerAvailable: input.providerAvailable,
      rpcAvailable: true,
      ...(input.now === undefined ? {} : { now: input.now }),
    })),
  };
}
