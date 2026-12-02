import { cpaBaseModel, cpaModelAccount, isCpaClaudePool } from '../cpa-account.js';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { readVisibility, routeLabel, sourceLabel, changedRoute, routeFailure, routeStatusKey, durationLabel, type RouteVisibility, type VisibilitySnapshot, type VisibilityStore, type VisibilityRpc } from './route-visibility-data.js';
import type { PolicyRouteEvent } from '../route-events-contract.js';
import styles from './route-visibility.css';
import { Disclosure } from '@deepseek-ai/dsh-client-ui-primitives';
import { ModelBadge } from './model-badge.js';
import { FailureCard, CompactTurnError, type FailureDetailLoader, type FailureDetailReply } from './failure-card.js';
import { routeDefinition, RouteTimeline } from './route-visibility-timeline.js';
interface Child { id: string; mode: string; label?: string; createdAt: number }
interface Timing { settledMs: number; active?: { since: number; through: number }; lastTurnCompleted?: boolean }
interface Summary { title?: string; displayTitle?: string; running?: boolean; parentId?: string; origin?: string; projectionValues?: { subagentCatalog?: Child[]; subagentTiming?: Timing; tokenUsage?: { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } } }
interface SessionState { byId: Record<string, Summary>; projectionsBySession?: Record<string, { values?: Summary['projectionValues'] }> }
type Hook<T> = <R>(selector: (state: T) => R) => R;
interface Props { sessionId: string; useSessions: Hook<SessionState>; getStore(): VisibilityStore | undefined; rpc: VisibilityRpc; openChild(id: string, parentId: string, mode: string, aside: boolean): void; refresh(id: string): void; t(key: string): string }
export const routeVisibilityZh = { copy: '复制', copied: '已复制', agents: '子代理', running: '执行中', completed: '已完成', failed: '执行失败', cancelled: '已取消', blocked: '已暂停', interrupted: '已中断', maxTokens: '输出达上限', inactive: '待命', external: '外部代理', loading: '正在读取运行记录…', error: '运行记录读取失败', retry: '重试', actual: '实际模型', actualModel: '当前实际模型', assignedModel: '分配模型', assignedUnknown: '未记录', assignedShort: '分配', notStartedShort: '未调用', progress: '进展', modelDetails: '模型与执行详情', configured: '配置模型', notStarted: '尚未请求模型', unknown: '暂无请求记录', open: '打开对话', aside: '在侧栏打开', details: '任务与执行记录', task: '任务', update: '最新进展', requests: '次请求', step: '步', tools: '最近工具', receipt: '模型路由记录', fallback: '模型已回退', redirected: '模型路由已调整', childrenEmpty: '暂无子代理', stop: '关闭', unavailable: '暂不可打开', accountAllocation: '按额度重新分配账号', POLICY_PRIMARY: '首选模型', POLICY_REDIRECT: '路由策略', CPA_ACCOUNT_SELECTED: 'CPA 账号调度', CPA_UNAVAILABLE: '当前 CPA 账号未通过可用性检查', MODEL_UNAVAILABLE: '模型不可用', EMPTY_RESPONSE: '上游返回空内容', PROVIDER_FAILURE: '服务商请求失败', RATE_LIMIT: '请求限流', QUOTA_EXHAUSTED: '额度耗尽', AUTH_UNAVAILABLE: '登录或授权失效', NETWORK_UNAVAILABLE: '网络连接失败', STICKY_FALLBACK: '继续使用已固定的备用', sameRouteRetry: '同模型同渠道重试', accountSwitch: 'CPA 已换卡（模型不变）', channelFallback: '同型号已换渠道', sticky: '当前仍在使用备用', routeStopped: '调用已停止', failureStopped: '本轮已停止', failureCode: '错误码', rawDetails: '原始记录', routeDetails: '切换详情', failureInterrupted: '运行已中断', failureSignedOut: '账号已退出，请重新登录', failureUpstreamTls: '服务商连接上游时 TLS 握手中断', failureConnectTimeout: '建立连接超时', failureSubscription: '订阅暂不可用', failureQuota: '可用额度不足', failureLimited: '服务商暂时限流', failureContentTimeout: '等待模型内容超时', failureAuth: '账号授权不可用', failureConnection: '连接中断', failureEmpty: '未收到模型答案', failureInvalidRequest: '请求参数被拒绝', failureRouteReceiptInvalid: '路由记录校验失败', failureRouteReceiptAncestry: '无法读取父会话的路由归属', failureRouteReceiptStorage: '路由记录无法保存，请检查会话存储后重试', failureProvider: '服务商请求失败', failureServer: '服务商内部错误', failureUpstreamStatus: '上游返回 HTTP {status}', failureHeadlineChild: '{name}：{route} 请求失败，已停止', failureRecoveredChild: '{name}：第 {step} 步曾失败，已恢复', failureStep: '第 {step} 步' };
export const routeVisibilityEn = { copy: 'Copy', copied: 'Copied', agents: 'Subagents', running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', blocked: 'Paused', interrupted: 'Interrupted', maxTokens: 'Output limit reached', inactive: 'Idle', external: 'External agent', loading: 'Loading execution records…', error: 'Could not load execution records', retry: 'Retry', actual: 'Actual model', actualModel: 'Current actual model', assignedModel: 'Assigned model', assignedUnknown: 'Not recorded', assignedShort: 'Assigned', notStartedShort: 'Not called', progress: 'Progress', modelDetails: 'Model and execution details', configured: 'Configured model', notStarted: 'No model request yet', unknown: 'No request record', open: 'Open conversation', aside: 'Open in sidebar', details: 'Task and execution records', task: 'Task', update: 'Latest update', requests: 'requests', step: 'step', tools: 'Latest tool', receipt: 'Model routing records', fallback: 'Model fallback', redirected: 'Model route changed', childrenEmpty: 'No subagents', stop: 'Close', unavailable: 'Cannot open yet', POLICY_PRIMARY: 'Primary model', POLICY_REDIRECT: 'Routing policy', CPA_ACCOUNT_SELECTED: 'CPA account selection', CPA_UNAVAILABLE: 'Current CPA account failed its availability check', MODEL_UNAVAILABLE: 'Model unavailable', EMPTY_RESPONSE: 'Provider returned no content', PROVIDER_FAILURE: 'Provider request failed', RATE_LIMIT: 'Rate limited', QUOTA_EXHAUSTED: 'Quota exhausted', AUTH_UNAVAILABLE: 'Authentication unavailable', NETWORK_UNAVAILABLE: 'Network unavailable', STICKY_FALLBACK: 'Continuing pinned fallback', sameRouteRetry: 'Retry same model and channel', accountSwitch: 'CPA card switched (same model)', accountAllocation: 'Account reallocated by quota', channelFallback: 'Channel failover (same model)', sticky: 'Still using fallback', routeStopped: 'Request stopped', failureStopped: 'Turn stopped', failureCode: 'Error code', rawDetails: 'Raw record', routeDetails: 'Switch details', failureInterrupted: 'Run interrupted', failureSignedOut: 'Signed out; sign in again', failureUpstreamTls: 'TLS handshake with the upstream service failed', failureConnectTimeout: 'Connection timed out', failureSubscription: 'Subscription unavailable', failureQuota: 'Usage allowance exhausted', failureLimited: 'Provider temporarily rate limited', failureContentTimeout: 'Timed out waiting for model content', failureAuth: 'Account authorization unavailable', failureConnection: 'Connection interrupted', failureEmpty: 'No model answer received', failureInvalidRequest: 'Request parameters rejected', failureRouteReceiptInvalid: 'Route record validation failed', failureRouteReceiptAncestry: 'Could not verify the parent session route', failureRouteReceiptStorage: 'Could not save the route record. Check session storage and retry.', failureProvider: 'Provider request failed', failureServer: 'Provider internal error', failureUpstreamStatus: 'Upstream returned HTTP {status}', failureHeadlineChild: '{name}: {route} request failed and stopped', failureRecoveredChild: '{name}: step {step} failed earlier and recovered', failureStep: 'Step {step}' };
const emptySnapshot: VisibilitySnapshot = { state: 'loading' };
const idleObserver = { getSnapshot: () => emptySnapshot, subscribe: () => () => {} };
const subscribeVisible = (listener: () => void) => {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
};
const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
function useVisibility(store: VisibilityStore | undefined, sessionId: string) {
  const visible = useSyncExternalStore(subscribeVisible, isVisible, () => false);
  const observer = useMemo(() => visible && store ? store.observe({ kind: 'vsp.routeVisibility', scope: sessionId }) : idleObserver, [visible, store, sessionId]);
  return { visible, snapshot: useSyncExternalStore(observer.subscribe, observer.getSnapshot, idleObserver.getSnapshot) };
}
function useVisibilityDetail(rpc: VisibilityRpc | undefined, sessionId: string, enabled: boolean) {
  const [result, setResult] = useState<RouteVisibility>();
  useEffect(() => {
    setResult(undefined);
    if (!enabled || !rpc) return;
    let active = true;
    void readVisibility(rpc, sessionId).then(row => { if (active) setResult(row); });
    return () => { active = false; };
  }, [rpc, sessionId, enabled]);
  return enabled && result?.sessionId === sessionId ? result : undefined;
}
function mergeRoute(live: RouteVisibility | undefined, detail: RouteVisibility | undefined) {
  if (!live) return detail;
  if (!detail || detail.unavailable) return live;
  const { actual, configured, prepared, dispatched, execution } = live;
  return { ...detail, ...live, actual, configured, prepared, dispatched, execution, history: detail.history };
}
function Receipt({ event, t }: { event: PolicyRouteEvent; t: Props['t'] }) {
  return <li className="vsp-route-receipt"><time>{new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time><div><strong>{routeLabel(event.previous)} → {routeLabel(event.actual)}</strong><span>{t(routeStatusKey(event))} · {t(event.reasonCode)} · {t('step')} {event.step}</span>{event.failure && <FailureCard message={event.failure.message ?? ''} code={event.failure.code} title={t('routeDetails')} t={t} />}{event.hint && <span>{event.hint}</span>}</div></li>;
}
export function SubagentRuntimeCard({ child, parentId, summary, route, now, openChild, t, rpc, detailEnabled }: { rpc?: VisibilityRpc; detailEnabled?: boolean; child: Child; parentId: string; summary?: Summary; route?: RouteVisibility; now: number; openChild: Props['openChild']; t: Props['t'] }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detail = useVisibilityDetail(rpc, child.id, detailsOpen && detailEnabled === true);
  route = mergeRoute(route, detail);
  const timing = summary?.projectionValues?.subagentTiming;
  const activity = child.mode === 'external' ? 'external' : summary?.running ? 'running'
    : route?.status === 'error' ? 'failed' : route?.status === 'cancelled' ? 'cancelled'
      : route?.status === 'blocked' ? 'blocked' : route?.status === 'interrupted' ? 'interrupted' : route?.status === 'max-tokens' ? 'maxTokens'
      : route?.status === 'completed' || timing?.lastTurnCompleted ? 'completed' : route?.status === 'running' ? 'running' : 'inactive';
  const elapsed = timing === undefined ? undefined : timing.settledMs + (timing.active ? Math.max(0, (summary?.running ? now : timing.active.through) - timing.active.since) : 0);
  const disabled = child.mode === 'external';
  const readable = route?.unavailable !== true;
  const history = readable ? route?.history.filter(event => event.sessionId === child.id && event.kind !== 'sticky' && changedRoute(event)) ?? [] : [];
  const usage = route?.tokenUsage;
  const tokens = usage && usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const sameCpaPool = Boolean(route?.assigned && route.actual && isCpaClaudePool(route.assigned.provider) && isCpaClaudePool(route.actual.provider));
  const actualModel = route?.assigned && isCpaClaudePool(route.assigned.provider) && !Boolean(cpaModelAccount(route.assigned.model)) ? (route.actual ? cpaBaseModel(route.actual.model) : undefined) : route?.actual?.model;
  const differs = route?.assigned && route.actual && ((!sameCpaPool && route.assigned.provider !== route.actual.provider) || route.assigned.model !== actualModel || route.assigned.reasoningEffort !== route.actual.reasoningEffort);
  return <article className="vsp-agent-card" data-session-id={child.id}>
    <header><span className={`vsp-agent-dot vsp-agent-${activity}`} /><strong title={child.label ?? summary?.title ?? summary?.displayTitle ?? child.id}>{child.label ?? summary?.title ?? summary?.displayTitle ?? child.id}</strong><span className="vsp-agent-state">{t(activity)}</span></header>
    {route?.unavailable ? <div className="vsp-agent-warning" role="alert">{t('error')}</div> : <>
      <div className="vsp-agent-model-summary"><div className="vsp-agent-assigned"><span>{t('assignedShort')}</span><span>{route?.assigned ? routeLabel(route.assigned) : t('assignedUnknown')}</span></div><ModelBadge actual={route?.actual} assigned={route?.assigned} changed={!!differs} t={t} /></div>
      {route?.lastUpdate && <p className="vsp-agent-progress-line">{route.lastUpdate}</p>}
    </>}
    {readable && <Disclosure className="vsp-agent-details" rowClassName="vsp-disclosure-row" open={detailsOpen} onOpenChange={setDetailsOpen} label={t('details')} meta={elapsed !== undefined ? <span className="vsp-agent-detail-time">{durationLabel(elapsed)}</span> : undefined}><div className="vsp-agent-details-body">
      <div className="vsp-agent-metrics">{elapsed !== undefined && <span>{durationLabel(elapsed)}</span>}{route?.requestCount !== undefined && <span>{route.requestCount} {t('requests')}</span>}{route?.step !== undefined && <span>{t('step')} {route.step}</span>}{tokens !== undefined && <span>{new Intl.NumberFormat(undefined, { notation: 'compact' }).format(tokens)} tokens</span>}</div>
      {route?.role && <div className="vsp-agent-muted">{route.role.label || route.role.id}{route.role.tier && ` / ${route.role.tier}`}</div>}
      {route?.lastTool && <div className="vsp-agent-tool"><span>{t('tools')}</span><code>{route.lastTool.name}</code><span>{route.lastTool.status}</span></div>}
      {route?.lastUpdate && <div className="vsp-agent-detail-section"><strong>{t('progress')}</strong><p>{route.lastUpdate}</p></div>}
      {route?.task && <div className="vsp-agent-detail-section"><strong>{t('task')}</strong><p className="vsp-agent-task">{route.task}</p></div>}
      {history.length > 0 && <ol className="vsp-route-history">{history.map((event, index) => <Receipt key={`${event.at}-${event.step}-${index}`} event={event} t={t} />)}</ol>}
    </div></Disclosure>}
    <footer><button type="button" disabled={disabled} onClick={() => openChild(child.id, parentId, child.mode, false)}>{t('open')} ↗</button><button type="button" disabled={disabled} onClick={() => openChild(child.id, parentId, child.mode, true)}>{t('aside')}</button></footer>
  </article>;
}
function AgentPanel(props: Props & { close(): void }) {
  const state = props.useSessions(value => value);
  const store = props.getStore();
  const { visible, snapshot } = useVisibility(store, props.sessionId);
  const allowed = visible && snapshot.state !== 'forbidden';
  const rows = snapshot.state === 'ready' ? new Map(snapshot.value?.sessions.map(row => [row.sessionId, row])) : new Map<string, RouteVisibility>();
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [now, setNow] = useState(Date.now());
  const box = useRef<HTMLDialogElement>(null);
  const childEntries = (id: string) => state.projectionsBySession?.[id]?.values?.subagentCatalog ?? state.byId[id]?.projectionValues?.subagentCatalog ?? [];
  const ids: string[] = [];
  const visit = (parentId: string, depth = 0): React.ReactNode => childEntries(parentId).map(child => {
    if (ids.includes(child.id)) return null;
    ids.push(child.id);
    const isExpanded = expanded.has(child.id); const descendants = childEntries(child.id); const childCatalogKnown = state.projectionsBySession?.[child.id]?.values?.subagentCatalog !== undefined || state.byId[child.id]?.projectionValues?.subagentCatalog !== undefined;
    return <div key={child.id} className="vsp-agent-branch" style={{ marginInlineStart: depth ? 12 : 0 }}><SubagentRuntimeCard child={child} parentId={parentId} summary={state.byId[child.id]} route={rows.get(child.id)} rpc={props.rpc} detailEnabled={allowed} now={now} openChild={(...args) => { props.openChild(...args); props.close(); }} t={props.t} />{child.mode !== 'external' && (descendants.length > 0 || !childCatalogKnown) && <button className="vsp-agent-expand" type="button" aria-expanded={isExpanded} onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(child.id)) next.delete(child.id); else { next.add(child.id); props.refresh(child.id); } return next; })}>{isExpanded ? '⌄' : '›'} {props.t('agents')} · {descendants.length}</button>}{isExpanded && visit(child.id, depth + 1)}</div>;
  });
  const cards = visit(props.sessionId);
  const idsKey = JSON.stringify(ids);
  useEffect(() => { for (const id of JSON.parse(idsKey) as string[]) props.refresh(id); }, [idsKey, props.refresh]);
  useEffect(() => { props.refresh(props.sessionId); box.current?.showModal(); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [props.sessionId, props.refresh]);
  return <dialog ref={box} className="vsp-agent-dialog" onCancel={props.close} onClick={event => { if (event.target === box.current) props.close(); }}><div className="vsp-agent-dialog-head"><strong>{props.t('agents')} · {ids.length}</strong><button aria-label={props.t('stop')} onClick={props.close}>×</button></div>{snapshot.state === 'error' && snapshot.code !== 'unavailable' && <div role="alert" className="vsp-agent-warning">{props.t('error')} <button onClick={() => store?.retry({ kind: 'vsp.routeVisibility', scope: props.sessionId })}>{props.t('retry')}</button></div>}{store && snapshot.state === 'loading' && <div role="status">{props.t('loading')}</div>}<div className="vsp-agent-cards">{ids.length === 0 ? <p>{props.t('childrenEmpty')}</p> : cards}</div></dialog>;
}
function AgentAction(props: Props) {
  const children = props.useSessions(state => state.projectionsBySession?.[props.sessionId]?.values?.subagentCatalog ?? state.byId[props.sessionId]?.projectionValues?.subagentCatalog ?? []);
  const isChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent');
  const [open, setOpen] = useState(false);
  if (isChild) return null;
  return <><button className="vsp-agent-trigger" type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{props.t('agents')} {children.length > 0 && <span>{children.length}</span>}</button>{open && <AgentPanel {...props} close={() => setOpen(false)} />}</>;
}
function RouteBadge(props: Props) {
  const store = props.getStore();
  const { visible, snapshot } = useVisibility(store, props.sessionId);
  const [open, setOpen] = useState(false);
  const allowed = visible && snapshot.state !== 'forbidden';
  const detail = useVisibilityDetail(props.rpc, props.sessionId, allowed && (open || !store || snapshot.code === 'unavailable'));
  if (snapshot.state === 'forbidden') return null;
  const live = snapshot.state === 'ready' ? snapshot.value?.sessions.find(row => row.sessionId === props.sessionId) : undefined;
  const route = mergeRoute(live, detail);
  if (!route) return <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>{props.t(open ? 'loading' : 'receipt')}</button>;
  if (route.unavailable) return <span className="vsp-agent-warning" role="status">{props.t('error')}</span>;
  const changes = route.history.filter(event => event.sessionId === props.sessionId && event.kind !== 'sticky' && changedRoute(event));
  return <div className="vsp-runtime-model"><button type="button" className={changes.length ? 'vsp-runtime-changed' : ''} onClick={() => setOpen(!open)} aria-expanded={open} title={props.t(route.actual ? 'actual' : 'configured')}>{route.actual ? routeLabel(route.actual) : route.configured ? `${props.t('configured')} · ${routeLabel(route.configured)}` : props.t('unknown')}{changes.length > 0 && ' ⚠'}</button>{open && <div className="vsp-runtime-detail"><strong>{props.t('receipt')}</strong><p>{props.t(route.assigned ? 'assignedModel' : 'configured')}: {route.assigned ? routeLabel(route.assigned) : route.configured ? routeLabel(route.configured) : props.t('assignedUnknown')}</p><p>{props.t('actual')}: {route.actual ? routeLabel(route.actual) : props.t('notStarted')}</p><ol className="vsp-route-history">{changes.map((event, index) => <Receipt key={`${event.at}-${index}`} event={event} t={props.t} />)}</ol></div>}</div>;
}
function FixedSidebarChatView(props: { renderSlot(name: string, owner: unknown): React.ReactNode }) {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>;
}
/** Keep the native embedded Conversation factory and add its actual route above the transcript. */
function SidebarRouteConversation(props: Props & { useSession: Hook<{ blank: boolean; awaitingFirstTurn: boolean; running: boolean; promptAttempted: boolean; openState: string; subagent?: { address: { mode: string }; parentAvailable?: boolean } }>; useConversation: Hook<{ activeTargets: ReadonlySet<string> }>; renderFactorySlot(name: string, owner: unknown, options: unknown): React.ReactNode }) {
  const session = props.useSession(value => value);
  const active = props.useConversation(value => value.activeTargets.size > 0) || (!session.blank && !session.awaitingFirstTurn) || session.running;
  const shellPhase = active ? 'active' : session.promptAttempted ? 'engaging' : 'blank';
  const summaryBlank = props.useSessions(state => (state.byId[props.sessionId] as Summary & { blank?: boolean } | undefined)?.blank);
  const parentPending = session.subagent?.address.mode === 'continuable' && session.subagent.parentAvailable === undefined;
  const settling = shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true || parentPending;
  const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true);
  return <div className="vsp-sidebar-route-conversation"><div className="vsp-sidebar-route-head"><RouteBadge {...props} /></div><div className="vsp-sidebar-route-body">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: settling ? 'settling' : hero ? 'hero' : 'active', hero }, { slots: { views: FixedSidebarChatView } })}</div></div>;
}
/** Automatic retry events remain available in the log without a chat row. */
function SilentModelRetry() { return null; }
export interface RouteVisibilityContext { effect(setup: () => (() => void), label?: string): void; get(name: string): unknown; inject(deps: string[], setup: (scope: any) => void): unknown; slots: { inject(name: string, setup: () => unknown): void; register(options: unknown, component: React.ComponentType<any>): unknown } }
export function installRouteVisibility(ctx: RouteVisibilityContext): void {
  const rpc = (ctx.get('connection') as { rpc: VisibilityRpc }).rpc;
  const locale = ctx.get('locale') as { register(ns: string, values: unknown): () => void; bind(ns: string): Props['t'] };
  ctx.effect(() => locale.register('vsp.route', { zh: routeVisibilityZh, en: routeVisibilityEn }), 'VSP: model route copy');
  const providerNames = new Map<string, string>();
  const providerName = (id: string): string => providerNames.get(id) ?? sourceLabel(id);
  ctx.effect(() => {
    let active = true;
    const remote = ctx.get('remote') as { session?: { modelCatalog(): Promise<{ ok: boolean; value?: { groups: readonly { id: string; name: string }[] } }> }; $on?(name: string, listener: () => void): () => void } | undefined;
    const load = () => { void remote?.session?.modelCatalog().then(response => {
      if (!active || !response.ok || !response.value) return;
      providerNames.clear();
      for (const group of response.value.groups) if (group.name && group.name !== group.id) providerNames.set(group.id, group.name);
    }, () => { /* Bundled source labels stay in use. */ }); };
    load();
    const offs = ['llm/adapters-updated', 'settings/document-updated'].map(name => remote?.$on?.(name, load));
    return () => { active = false; for (const off of offs) off?.(); };
  }, 'VSP: provider display names');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'vsp-route'; style.textContent = styles; document.head.append(style); return () => style.remove(); }, 'VSP: model route styles');
  ctx.inject(['sessions', 'uiWorkspace', 'sidebarRight', 'uiConversation'], scope => {
    scope.effect(() => scope.uiConversation.events.register(routeDefinition), 'VSP: durable model routing timeline');
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({ name: 'conversation.chat.node', key: 'model-retry', priority: -20 }, SilentModelRetry));
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({ name: 'conversation.chat.node', key: 'turn-error', priority: -20, inject: () => ({ t: locale.bind('vsp.route') }) }, CompactTurnError));
    // Stop cards name the provider as configured and read the failing Session's own record on demand.
    const loadFailure: FailureDetailLoader = async input => {
      const response = await rpc.call('/api', 'vsp-providers.failureDetail', input);
      return response.ok ? response.value as FailureDetailReply : undefined;
    };
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({ name: 'conversation.chat.node', key: 'vsp-model-route', inject: () => ({ t: locale.bind('vsp.route'), loadFailure, providerName }) }, RouteTimeline));
    const refresh = (id: string) => { void scope.sessions.refreshProjections(id); };
    const openChild = (id: string, parentId: string, mode: string, aside: boolean) => { const address = { parentSessionId: parentId, childSessionId: id, mode }; if (aside) scope.sidebarRight.openResource(`dsh-resource://subagentchat/session/${encodeURIComponent(id)}?parent=${encodeURIComponent(parentId)}&mode=${encodeURIComponent(mode)}`, { kind: 'subagentchat', preferNewPane: true }); else scope.uiWorkspace.openSession(address); };
    const inject = () => ({ getStore: () => scope.get('hostStateStore') as VisibilityStore | undefined, rpc, refresh, openChild, t: locale.bind('vsp.route') });
    scope.slots.inject('sidebar.chat.conversation', () => scope.slots.register({ name: 'sidebar.chat.conversation', priority: -20, inject }, SidebarRouteConversation));
    scope.effect(() => {
      let active = true;
      void rpc.call('/api', 'vsp-providers.clientConfig', {}).then(response => {
        if (!active) return;
        const value = response.ok ? response.value as { agentTrigger?: boolean } | undefined : undefined;
        if (value?.agentTrigger !== false) scope.slots.inject('conversation.session.header.actions', () => scope.slots.register({ name: 'conversation.session.header.actions', id: 'subagent-catalog', priority: -20, order: 10, inject }, AgentAction));
      }).catch(() => {
        if (active) scope.slots.inject('conversation.session.header.actions', () => scope.slots.register({ name: 'conversation.session.header.actions', id: 'subagent-catalog', priority: -20, order: 10, inject }, AgentAction));
      });
      return () => { active = false; };
    }, 'VSP: optional subagent action');
    // The conversation header no longer shows the model route (spec C-03): the model appears once, in the composer.
  });
}
