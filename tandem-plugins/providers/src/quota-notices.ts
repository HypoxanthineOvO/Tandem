/** Quota tools and notices use existing usage reads; they never start a new Agent turn. */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import { systemNotice } from './system-notice.js';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
/** Native pre-step result, expressed against this plugin's LLM peer identity. */
type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true };
import { createUserMessage, boundContextSummary } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { quotaNotice, quotaToolCards, standardQuotaNotice, standardQuotaToolCards, relevantQuota, type QuotaCard, type QuotaNoticeKey } from './quota-cards.js';
import type { QuotaCardView, QuotaPreferenceV1 } from './quota-types.js';
type NoticeCard = QuotaCard | QuotaCardView;
/** Model-scoped windows are applicable only to their exact reported wire id. */
export function quotaCardsForModel(cards: readonly NoticeCard[], route: { model: string }): NoticeCard[] {
  return cards.map(card => {
    const model = card.routeAccount && route.model.startsWith(`${card.routeAccount}/`) ? route.model.slice(card.routeAccount.length + 1) : route.model;
    if ('metrics' in card) return { ...card, metrics: card.metrics.filter(metric => metric.modelIds === undefined || metric.modelIds.includes(model)) };
    return { ...card, windows: card.windows.filter(window => window.modelIds === undefined || window.modelIds.includes(model)) };
  });
}
function noticesFor(card: NoticeCard, now: number, preferences?: readonly QuotaPreferenceV1[]) {
  const values = 'metrics' in card ? (preferences?.length ? preferences.map(p => standardQuotaNotice(card, now, [p])) : [standardQuotaNotice(card, now)]) : [quotaNotice(card, now)];
  const unique = new Set<string>();
  return values.flatMap(notice => { if (!notice) return []; const key = JSON.stringify([notice.key.id, notice.key.cycle]); if (unique.has(key)) return []; unique.add(key); return [notice]; });
}
export const QUOTA_SOURCE = 'plugin:vsp-quota' as const;
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:vsp-quota': { kind: 'plugin:vsp-quota'; form: 'notice'; summary: string; notices: QuotaNoticeKey[] };
  }
}
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
/** Own message receipts survive restart; inherited fork history never suppresses a new conversation. */
export function previousQuotaNotices(session: { ownEvents(): readonly { type: string; data: unknown }[] }): Set<string> {
  const result = new Set<string>();
  for (const event of session.ownEvents()) {
    if (event.type !== 'user/message') continue;
    const source = object(object(event.data).source);
    if (source.kind !== QUOTA_SOURCE || !Array.isArray(source.notices)) continue;
    for (const raw of source.notices) { const row = object(raw); if (typeof row.id === 'string' && typeof row.cycle === 'string') result.add(JSON.stringify([row.id, row.cycle])); }
  }
  return result;
}
export function selectedQuotaRoute(session: { id?: string; ownEvents(): readonly { type: string; data: unknown }[] }, selected?: { provider: string; model: string; account?: string }) {
  let route = selected;
  for (const event of session.ownEvents()) {
    const data = object(event.data);
    if (event.type === 'plugin:vsp/model-route' && data.sessionId === session.id) {
      const actual = object(data.actual);
      if (typeof actual.provider === 'string' && typeof actual.model === 'string') route = { provider: actual.provider, model: actual.model, ...(typeof actual.account === 'string' ? { account: actual.account } : {}) };
      continue;
    }
    if (String(event.type) !== 'model/selection' && event.type !== 'request/header') continue;
    const value = event.type === 'request/header' ? object(object(data.header).config) : data;
    if (typeof value.provider === 'string' && typeof value.model === 'string') route = { provider: value.provider, model: value.model, ...(event.type === 'request/header' && route?.provider === value.provider && route.model === value.model && route.account ? { account: route.account } : {}) };
  }
  return route;
}
export function registerQuotaNotices(ctx: Context, read: (signal: AbortSignal) => Promise<NoticeCard[]>, cached: (route: { provider: string; model: string }) => NoticeCard[], refresh: (route: { provider: string; model: string }, skipped: ReadonlySet<string>) => void = () => {}, preferences: (card: QuotaCardView) => readonly QuotaPreferenceV1[] = () => [], isCpaPool?: (provider: string | undefined) => boolean): void {
  const selections = new WeakMap<Session, { provider: string; model: string }>();
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next();
    const agent = (context as { agent?: { session: Session } }).agent;
    const { provider, model } = result.variables;
    if (agent && typeof provider === 'string' && typeof model === 'string') selections.set(agent.session, { provider, model });
    return result;
  });
  // Installed peer declarations use another Cordis identity; native runtime owns this documented waterfall.
  Reflect.apply(ctx.on, ctx, ['agent/pre-step', async ({ agent, signal, step }: { agent: { session: Session }; signal: AbortSignal; step: number }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
    const decision = await next();
    if (decision.kind === 'reject' || step !== 1 || !decision.messages.length || signal.aborted) return decision;
    const route = selectedQuotaRoute(agent.session, selections.get(agent.session));
    if (!route) return decision;
    const previous = previousQuotaNotices(agent.session), cards = quotaCardsForModel(cached(route), route);
    const skipped = new Set(cards.filter(card => { const notices = noticesFor('metrics' in card ? card : { ...card, stale: false }, Date.now(), 'metrics' in card ? preferences(card) : undefined); return notices.length && notices.every(notice => previous.has(JSON.stringify([notice.key.id, notice.key.cycle]))); }).map(card => card.id));
    const legacyIds = new Set(cards.filter(card => !('metrics' in card)).map(card => card.id));
    // After restart, a durable unexpired receipt also suppresses an unnecessary refresh.
    for (const encoded of previous) {
      const [id, cycle] = JSON.parse(encoded) as [string, string];
      if (!legacyIds.has(id)) continue;
      const reset = cycle.slice(cycle.lastIndexOf(':') + 1);
      if (reset === 'unknown' || reset === 'no-reset' || Number(reset) > Date.now()) skipped.add(id);
    }
    // No quota network or authorization work runs on the admission path.
    queueMicrotask(() => refresh(route, skipped));
    const notices = cards.filter(card => !skipped.has(card.id) && relevantQuota(card, route, isCpaPool)).flatMap(card => noticesFor(card, Date.now(), 'metrics' in card ? preferences(card) : undefined).filter(notice => !previous.has(JSON.stringify([notice.key.id, notice.key.cycle]))));
    if (!notices.length) return decision;
    return { ...decision, messages: [...decision.messages, createUserMessage({ ...systemNotice(notices.map(notice => notice.text).join('\n'), agent.session.id, '额度监测'), source: { kind: QUOTA_SOURCE, form: 'notice', summary: boundContextSummary(notices.map(notice => notice.text).join('；')), notices: notices.map(notice => notice.key) } })] };
  }]);
  ctx.inject(['tools'], scope => {
    const tool = defineTool({ name: 'quota_status', description: 'Read current quota card names, remaining usage, user thresholds and reset times. Read-only; does not edit rules, inspect credentials or make a model request.', parameters: {}, isConcurrencySafe: () => true, output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }, async execute(_args, exec) { const cards = await read(exec.signal); return JSON.stringify(cards.map(card => 'metrics' in card ? standardQuotaToolCards([card])[0] : quotaToolCards([card])[0]).filter(Boolean)); } });
    const tools = scope.get('tools') as { register(tool: import('@deepseek-ai/dsh-tools').ToolDefinition): () => void };
    scope.effect(() => tools.register(tool), 'VSP: readonly quota status tool');
  });
}
