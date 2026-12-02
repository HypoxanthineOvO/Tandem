import { isCpaClaudePool } from './cpa-account.js';
import type { DispatchReceipt } from './dispatch-receipts.js';
import { cpaBaseModel } from './cpa-account.js';
/** Append-only, durable fallback handoff notices; raw provider diagnostics never enter the prompt. */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { systemNotice } from './system-notice.js';
import { pluginRecordOf, type Session } from '@deepseek-ai/dsh-session';
import { parseRouteEvent, redactRouteText, type PolicyRouteEvent, type RouteReasonCode } from './route-events-contract.js';

interface FallbackNoticeSource {
  kind: 'vsp-fallback'; requested: string; actual: string; selection: number; reset: number;
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'vsp-fallback': FallbackNoticeSource }
}
const routeKey = (target: { provider: string; model: string }) => JSON.stringify([target.provider, target.model]);
const reasons: Record<RouteReasonCode, string> = {
  POLICY_PRIMARY: '选择首选路线', POLICY_REDIRECT: '渠道策略调整', CPA_ACCOUNT_SELECTED: '选择 CPA 账号',
  CPA_UNAVAILABLE: 'CPA 账号不可用', MODEL_UNAVAILABLE: '模型不可用', PROVIDER_FAILURE: '提供方调用失败',
  EMPTY_RESPONSE: '响应为空', RATE_LIMIT: '限流', QUOTA_EXHAUSTED: '额度不可用', AUTH_UNAVAILABLE: '授权不可用',
  NETWORK_UNAVAILABLE: '网络不可用', STICKY_FALLBACK: '沿用已记录的备用路线',
};

/**
 * Append one notice per model/channel transition, including after reload, without rewriting system messages.
 * @param session - exact own Session whose request the route receipt admits.
 * @param event - already persisted and sanitized own route receipt.
 * @returns whether a new user-role notice was appended and needs flushing.
 */
export function appendFallbackNotice(session: Session, event: PolicyRouteEvent): boolean {
  const sameCpaModel = isCpaClaudePool(event.requested.provider) && isCpaClaudePool(event.actual.provider)
    && cpaBaseModel(event.requested.model) === cpaBaseModel(event.actual.model);
  if (!['model-fallback', 'channel-fallback', 'sticky'].includes(event.kind ?? '')
    || routeKey(event.actual) === routeKey(event.requested) || sameCpaModel) return false;
  const events = session.ownEvents();
  const lastIndex = events.findLastIndex(row => row.type === 'user/message' && row.data.source.kind === 'vsp-fallback');
  const last = events[lastIndex];
  const source = last?.type === 'user/message' && last.data.source.kind === 'vsp-fallback' ? last.data.source : undefined;
  const requested = routeKey(event.requested), actual = routeKey(event.actual);
  const selection = event.stickyEpoch?.selection ?? 0, reset = event.stickyEpoch?.reset ?? 0;
  const switchedAway = events.slice(lastIndex + 1).some(row => {
    const record = pluginRecordOf(row);
    if (record?.type !== 'plugin:vsp/request-execution' || !record.data || typeof record.data !== 'object') return false;
    const data = record.data as Partial<DispatchReceipt>;
    return data.sessionId === session.id && data.phase === 'firstOutput' && !!data.route && routeKey(data.route) !== actual;
  });
  if (source?.requested === requested && source.actual === actual && source.selection === selection && source.reset === reset && !switchedAway) return false;
  const trigger = event.reasonCode === 'STICKY_FALLBACK'
    ? events.flatMap(row => {
      const record = pluginRecordOf(row);
      const receipt = record?.type === 'plugin:vsp/model-route' ? parseRouteEvent(record.data) : undefined;
      return receipt?.sessionId === session.id && receipt.reasonCode !== 'STICKY_FALLBACK' && routeKey(receipt.actual) === actual ? [receipt] : [];
    }).at(-1) ?? event : event;
  const label = (target: { provider: string; model: string }) => redactRouteText(`${target.provider}/${target.model}`, 384);
  session.append('user/message', createUserMessage({
    source: { kind: 'vsp-fallback', requested, actual, selection, reset },
    ...systemNotice(`[备用接手：原首选 ${label(event.requested)}；当前 ${label(event.actual)}；原因：${reasons[trigger.reasonCode]}（${trigger.reasonCode}）。当前为备用模型，遇到不确定的事先问用户。]`, session.id, '来源调度'),
  }), { surfaceOp: 'append' });
  return true;
}
