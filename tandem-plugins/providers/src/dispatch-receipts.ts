import { isCpaClaudePool } from './cpa-account.js';
/** Execution receipts are distinct from the durable VSP routing plan. */
import { randomUUID } from 'node:crypto';
import type { GenerateOptions, LlmDispatchEvidence } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session';
import { cpaModelAccount } from './cpa-account.js';
import { ROUTE_REASON_CODES, type RouteTarget } from './route-events-contract.js';

export const DISPATCH_RECEIPT = 'plugin:vsp/request-execution' as const;
export const ATTEMPT_ERROR_CODES = [...ROUTE_REASON_CODES, 'PROVIDER_POLICY', 'PROVIDER_POLICY_MISMATCH', 'RECOVERY_DEADLINE', 'REQUEST_CANCELLED'] as const;
export type AttemptErrorCode = typeof ATTEMPT_ERROR_CODES[number];
type Outcome = 'success' | 'error' | 'cancelled' | 'unknown';
export interface DispatchReceipt {
  version: 1;
  sessionId: string;
  logicalRequestId: string;
  attemptId: string;
  /** Prepared input to the VSP stream, not evidence that the transport ran. */
  route: Omit<RouteTarget, 'account'>;
  /** Original requested route before candidate or recovery substitution, when known. */
  configured?: Omit<RouteTarget, 'account'>;
  at: number;
  phase: 'planned' | 'queued' | 'admitted' | 'dispatch' | 'firstOutput' | 'terminal';
  dispatched: boolean;
  evidence?: LlmDispatchEvidence['kind'];
  outcome?: Outcome;
  errorCode?: AttemptErrorCode;
  actual?: Omit<RouteTarget, 'account'>;
  requestedAccountId?: string;
  selectedAccountId?: string;
  actualAccountId?: string;
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap { 'plugin:vsp/request-execution': DispatchReceipt }
}

/** Persist an ignorable, owner-only fact; failures are reported by the integration, not replayed. */
export function appendDispatchReceipt(session: Session, receipt: DispatchReceipt): void {
  if (session.id !== receipt.sessionId) throw new Error('Model receipt owner mismatch');
  appendPluginRecord(session, DISPATCH_RECEIPT, receipt);
}

/** Correlates one stream with its adapter evidence by exact request object identity. */
export function createDispatchTracker(write: (record: DispatchReceipt) => void, now: () => number, isCpaPool = isCpaClaudePool) {
  const attempts = new WeakMap<GenerateOptions, (evidence: LlmDispatchEvidence) => void>();
  return {
    report(request: GenerateOptions, evidence: LlmDispatchEvidence): void { attempts.get(request)?.(evidence); },
    start(request: GenerateOptions, position?: { turn: number; step: number; requested: RouteTarget }) {
      const sessionId = request.sessionId;
      if (!sessionId) return undefined;
      const attemptId = randomUUID();
      const { provider, model, reasoningEffort } = request;
      const route = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
      const configured = position === undefined ? undefined : { provider: position.requested.provider, model: position.requested.model,
        ...(position.requested.reasoningEffort === undefined ? {} : { reasoningEffort: position.requested.reasoningEffort }) };
      const selected = isCpaPool(provider) ? cpaModelAccount(model) : undefined;
      const requested = position?.requested && isCpaPool(position.requested.provider) ? cpaModelAccount(position.requested.model) : undefined;
      const logicalRequestId = position ? `${sessionId}:${position.turn}:${position.step}` : `${sessionId}:${attemptId}`;
      let dispatched = false;
      let evidence: LlmDispatchEvidence['kind'] | undefined;
      let actual: LlmDispatchEvidence['actual'];
      let output = false;
      const publish = (phase: DispatchReceipt['phase'], outcome?: Outcome, errorCode?: AttemptErrorCode) => {
        const identity = actual && { provider: actual.provider, model: actual.model, ...(actual.reasoningEffort === undefined ? {} : { reasoningEffort: actual.reasoningEffort }) };
        write({ version: 1, sessionId, logicalRequestId, attemptId, phase, route, at: now(), dispatched,
          ...(configured && { configured }), ...(errorCode && { errorCode }),
          ...(evidence === undefined ? {} : { evidence }), ...(outcome === undefined ? {} : { outcome }),
          ...(identity === undefined ? {} : { actual: identity }),
          ...(requested === undefined ? {} : { requestedAccountId: requested }),
          ...(selected === undefined ? {} : { selectedAccountId: selected }),
          ...(actual?.accountId === undefined ? {} : { actualAccountId: actual.accountId }),
        });
      };
      attempts.set(request, value => {
        const prior = dispatched;
        dispatched = true;
        evidence ??= value.kind;
        actual ??= value.actual;
        if (!prior) publish('dispatch');
      });
      publish('planned');
      return {
        queued: () => publish('queued'),
        admitted: () => publish('admitted'),
        output() { if (dispatched && !output) { output = true; publish('firstOutput'); } },
        finish(outcome: Outcome, errorCode?: AttemptErrorCode) { attempts.delete(request); publish('terminal', outcome, errorCode); },
      };
    },
  };
}
