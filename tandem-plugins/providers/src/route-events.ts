/** Commit routing receipts to the exact native session log before any model dispatch. */
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { randomUUID } from 'node:crypto';
import type { LlmRetryEventData, LlmRetryStartedEventData, RetryId } from '@deepseek-ai/dsh-llm-retry/types';
import type { PolicySession } from './policy-session.js';
import type { PolicyAgent, PolicyRetryEvent, RecoveryState } from './provider-policy.js';
import { appendPluginRecord, type Session, SessionId } from '@deepseek-ai/dsh-session';
import { ROUTE_REASON_CODES, ROUTE_EVENT_TYPE, parseRouteEvent, projectRouteFailure, type PolicyRouteEvent } from './route-events-contract.js';

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap { 'plugin:vsp/model-route': PolicyRouteEvent }
  // Root-module augmentation is necessary for external plugin consumers of the generated session declarations.
  interface SessionEventMap { 'llm/retry': LlmRetryEventData; 'llm/retry-started': LlmRetryStartedEventData }
}
export interface RouteSessionStore { flush(session: Session): Promise<boolean>; get?(id: SessionId): Session | undefined }
export interface RouteEventWriterOptions {
  /** Resolve exact authoritative parents; cold sessions may be leased by the integration. */
  resolveParent?(id: SessionId): Promise<{ session: Session; release?(): void }> | { session: Session; release?(): void };
  /** A cold parent needs a read-only ancestry check, not a second writer. */
  observeParent?(id: SessionId): Promise<Pick<PolicySession, 'id' | 'header'> | undefined>;
}
const receiptFailures = {
  invalid: ['ROUTE_RECEIPT_INVALID', '模型路由记录校验失败，后续模型调用已停止。请检查会话路由配置后重试。'],
  ancestry: ['ROUTE_RECEIPT_ANCESTRY', '无法确认父会话的路由归属，后续模型调用已停止。请检查父会话存储后重试。'],
  append: ['ROUTE_RECEIPT_APPEND', '无法写入模型路由记录，后续模型调用已停止。请检查会话存储后重试。'],
  flush: ['ROUTE_RECEIPT_UNAVAILABLE', '模型路由记录未能持久保存，后续模型调用已停止。请检查会话存储后重试。'],
} as const;
export class RouteReceiptError extends HarnessError {
  constructor(stage: keyof typeof receiptFailures = 'flush') {
    const [code, message] = receiptFailures[stage];
    super(message, code);
    this.name = 'RouteReceiptError';
  }
}
/** Injectable append exists only for tests; production always uses the native ignorable plugin record API. */
export function createRouteEventWriter(store: RouteSessionStore, append: (session: Session, event: PolicyRouteEvent) => unknown = (session, event) => appendPluginRecord(session, ROUTE_EVENT_TYPE, event), options: RouteEventWriterOptions = {}) {
  const latest = new WeakMap<Session, string>();
  const pending = new WeakMap<Session, string>();
  return async (event: PolicyRouteEvent, agent: { session: { id: string } }): Promise<void> => {
    const receipt = parseRouteEvent(event);
    if (!receipt || receipt.sessionId !== agent.session.id) throw new RouteReceiptError('invalid');
    const session = agent.session as Session;
    const initialReason = ['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED'].includes(receipt.reasonCode);
    const signature = JSON.stringify([receipt.requested, receipt.actual, receipt.reasonCode]);
    if (initialReason && latest.get(session) === signature) return;
    const releases: (() => void)[] = [];
    try {
      const targets = [session];
      const seen = new Set([session.id]);
      let current: Pick<PolicySession, 'id' | 'header'> = session;
      try {
        while (current.header?.origin === 'subagent' && current.header.parentSession) {
          const parentId = SessionId(current.header.parentSession);
          if (seen.has(parentId)) throw new RouteReceiptError('ancestry');
          const lease = options.resolveParent ? await options.resolveParent(parentId) : undefined;
          if (lease?.release) releases.push(lease.release);
          const resident = lease?.session ?? store.get?.(parentId);
          const parent = resident ?? await options.observeParent?.(parentId);
          if (!parent || parent.id !== parentId) throw new RouteReceiptError('ancestry');
          seen.add(parentId);
          if (resident) targets.push(resident);
          current = parent;
        }
      } catch { throw new RouteReceiptError('ancestry'); }
      for (const target of targets) {
        // Leave a failed flush pending so a retry flushes that record without appending it again.
        const key = JSON.stringify([receipt.sessionId, receipt.turn, receipt.step, receipt.attempt, receipt.kind, signature]);
        if (pending.get(target) !== key) {
          try { append(target, receipt); }
          catch { throw new RouteReceiptError('append'); }
          pending.set(target, key);
        }
        try { if (!await store.flush(target)) throw new RouteReceiptError(); }
        catch { throw new RouteReceiptError(); }
        pending.delete(target);
      }
      latest.set(session, signature);
    } finally {
      for (const release of releases.reverse()) release();
    }
  };
}


/** Paired native retry records preserve accounting for failed provider attempts. */
export function createRouteEventJournal(store: RouteSessionStore, options?: RouteEventWriterOptions) {
  const writeRoute = createRouteEventWriter(store, undefined, options);
  return {
    async onRecovery(state: RecoveryState, agent: PolicyAgent): Promise<void> {
      appendPluginRecord(agent.session as Session, 'plugin:vsp/recovery-state', state);
      if (!await store.flush(agent.session as Session)) throw new RouteReceiptError();
    },
    onRoute: writeRoute,
    async onRetry(event: PolicyRetryEvent, agent: PolicyAgent): Promise<void> {
      if (event.sessionId !== agent.session.id
        || ![event.turn, event.step, event.retry, event.maxRetries].every(value => Number.isSafeInteger(value) && value >= 0)
        || event.retry < 1 || event.retry > event.maxRetries || !event.provider || event.provider.length > 128
        || !ROUTE_REASON_CODES.includes(event.reasonCode)
        || event.delayMs !== undefined && (!Number.isSafeInteger(event.delayMs) || event.delayMs < 0)) throw new RouteReceiptError();
      const session = agent.session as Session;
      try {
        const policyKey = 'vsp-provider-fallback';
        const previous = session.ownEvents().findLast(row => row.type === 'llm/retry'
          && row.data.turn === event.turn && row.data.step === event.step
          && row.data.provider === event.provider && row.data.policyKey === policyKey);
        const prior = previous?.type === 'llm/retry' ? previous.data : undefined;
        // Native retry chains belong to one provider; policy route attempts can span several.
        const retryId = prior?.retryId ?? randomUUID() as RetryId;
        const retry = (prior?.retry ?? 0) + 1;
        session.append('llm/retry', {
          retryId, turn: event.turn, step: event.step, provider: event.provider,
          mode: 'normal', policyKey, retry,
          maxRetries: Math.max(retry, event.maxRetries), delayMs: event.delayMs ?? 0,
          failure: projectRouteFailure(event.failure ?? { code: event.reasonCode }),
        });
        session.append('llm/retry-started', { retryId, turn: event.turn, step: event.step, retry });
        // These coordinates belong only to the child; parent journals receive route receipts, never retry events.
        if (!await store.flush(session)) throw new RouteReceiptError();
      } catch { throw new RouteReceiptError(); }
    },
  };
}
