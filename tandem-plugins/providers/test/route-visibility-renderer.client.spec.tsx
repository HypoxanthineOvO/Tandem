// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubagentRuntimeCard, routeVisibilityZh } from '../src/client/route-visibility.js';
import { RouteTimeline, routeDefinition } from '../src/client/route-visibility-timeline.js';
import { FailureCard } from '../src/client/failure-card.js';
import { ModelBadge } from '../src/client/model-badge.js';
import type { VisibilitySnapshot } from '../src/client/route-visibility-data.js';
import type { PolicyRouteEvent } from '../src/route-events-contract.js';
vi.mock('../src/client/route-visibility.css', () => ({ default: '' }));
afterEach(cleanup);
const t = (key: string) => routeVisibilityZh[key as keyof typeof routeVisibilityZh] ?? key;
const fallback: PolicyRouteEvent = { version: 1, sessionId: 'child', requested: { provider: 'anthropic', model: 'claude-opus-5-5' }, previous: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' }, actual: { provider: 'kimi-coding', model: 'kimi-k3.1-pro', reasoningEffort: 'high' }, reasonCode: 'RATE_LIMIT', at: 10000, turn: 2, step: 3, attempt: 1 };

/** Expand every collapsed Disclosure (they render their content only while open). */
function openAll(scope = '.vsp-agent-details, .vsp-model-chip, .vsp-route-timeline, .vsp-failure-card'): void {
  for (let round = 0; round < 4; round += 1) {
    const closed = [...document.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')]
      .filter(button => button.closest(scope) !== null)
    if (closed.length === 0) return
    for (const button of closed) fireEvent.click(button)
  }
}

describe('subagent runtime cards', () => {
  it('shows actual model instead of configured one, activity and tool; opens correct direct-parent address', () => {
    const openChild = vi.fn();
    render(<SubagentRuntimeCard child={{ id: 'child', label: '制作视频', mode: 'continuable', createdAt: 1000 }} parentId="main" now={12000} summary={{ running: true, projectionValues: { subagentTiming: { settledMs: 2000, active: { since: 5000, through: 8000 } } } }} route={{ sessionId: 'child', assigned: fallback.requested, configured: { provider: 'devin', model: 'gpt-configured' }, actual: fallback.actual, history: [fallback], requestCount: 3, step: 3, task: '为配音添加字幕', lastUpdate: '字幕已导出，开始合成视频。', lastTool: { name: 'exec_command', status: 'running' } }} openChild={openChild} t={t} />);
    openAll();
    expect(screen.getByText('Kimi K3.1 Pro · Moonshot · Kimi Coding · high')).toBeTruthy();
    expect(screen.getByText('执行中')).toBeTruthy(); expect(document.querySelector('.vsp-agent-detail-time')?.textContent).toBe('9s');
    expect(screen.getByText('exec_command')).toBeTruthy(); expect(screen.queryByText('gpt-configured')).toBeNull();
    expect(screen.getByText('为配音添加字幕')).toBeTruthy(); expect(document.querySelector('.vsp-agent-progress-line')?.textContent).toBe('字幕已导出，开始合成视频。');
    fireEvent.click(screen.getByRole('button', { name: '在侧栏打开' }));
    expect(openChild).toHaveBeenCalledWith('child', 'main', 'continuable', true);
  });
  it('does not pretend an unstarted agent has requested its configured model', () => {
    render(<SubagentRuntimeCard child={{ id: 'child', mode: 'one-shot', createdAt: 1 }} parentId="main" now={10} route={{ sessionId: 'child', assigned: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' }, configured: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' }, requestCount: 0, history: [] }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.getByText('分配')).toBeTruthy(); expect(screen.getByText('未调用')).toBeTruthy(); expect(screen.queryByText('最近请求')).toBeNull();
    expect(screen.getByText('Claude Opus 5.5 · CPA2')).toBeTruthy();
  });
  it.each([['error', '执行失败'], ['cancelled', '已取消'], ['completed', '已完成'], ['blocked', '已暂停'], ['interrupted', '已中断'], ['max-tokens', '输出达上限']])('shows authoritative %s status without calling a finished task idle', (status, label) => {
    render(<SubagentRuntimeCard child={{ id: 'child', mode: 'one-shot', createdAt: 1 }} parentId="main" now={10} summary={{ running: false, projectionValues: { subagentTiming: { settledMs: 1000, lastTurnCompleted: false } } }} route={{ sessionId: 'child', history: [], status: status as 'error' | 'cancelled' | 'completed' | 'blocked' | 'interrupted' | 'max-tokens' }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.getByText(label)).toBeTruthy(); expect(screen.queryByText('待命')).toBeNull();
  });
  it('a live authoritative running state takes priority over a previous settled receipt', () => {
    render(<SubagentRuntimeCard child={{ id: 'child', mode: 'continuable', createdAt: 1 }} parentId="main" now={10} summary={{ running: true }} route={{ sessionId: 'child', history: [], status: 'error' }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.getByText('执行中')).toBeTruthy(); expect(screen.queryByText('执行失败')).toBeNull();
  });
  it('shows only the own-session token usage supplied by the route reader', () => {
    render(<SubagentRuntimeCard child={{ id: 'child', mode: 'one-shot', createdAt: 1 }} parentId="main" now={10} summary={{ projectionValues: { tokenUsage: { uncachedInputTokens: 999999, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } }} route={{ sessionId: 'child', history: [], tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.getByText('150 tokens')).toBeTruthy(); expect(screen.queryByText(/100万 tokens|1M tokens/)).toBeNull();
  });
  it('never uses a fork-inherited native token projection when own usage is absent', () => {
    render(<SubagentRuntimeCard child={{ id: 'child', mode: 'one-shot', createdAt: 1 }} parentId="main" now={10} summary={{ projectionValues: { tokenUsage: { uncachedInputTokens: 999999, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } }} route={{ sessionId: 'child', history: [] }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.queryByText(/tokens/)).toBeNull();
  });
  it('unavailable receipt does not display a stale actual model or claim it has not started', () => {
    render(<SubagentRuntimeCard child={{ id: 'child', mode: 'one-shot', createdAt: 1 }} parentId="main" now={10} route={{ sessionId: 'child', actual: { provider: 'anthropic', model: 'cpa2/stale-model' }, unavailable: true, history: [], requestCount: 0 }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.getByRole('alert').textContent).toBe('运行记录读取失败'); expect(screen.queryByText(/stale-model/)).toBeNull(); expect(screen.queryByText('尚未请求模型')).toBeNull();
  });
  it('external agent is visible and cannot be opened through local navigation', () => {
    render(<SubagentRuntimeCard child={{ id: 'remote', mode: 'external', createdAt: 1 }} parentId="main" now={1} openChild={vi.fn()} t={t} />);
    openAll();
    expect(screen.getByText('外部代理')).toBeTruthy(); expect(screen.getByRole('button', { name: '打开对话 ↗' }).hasAttribute('disabled')).toBe(true);
  });
});
describe('durable fallback timeline', () => {
  it('labels a mirrored child fallback in the parent conversation', () => {
    render(<RouteTimeline sessionId="main" node={{ data: fallback }} t={t} useSessions={selector => selector({ byId: { child: { title: '制作视频' } } })} />);
    openAll();
    expect(screen.getByRole('note').textContent).toContain('模型已回退 · 子代理 · 制作视频');
    expect(screen.getByRole('note').textContent).toContain('CPA2'); expect(screen.getByRole('note').textContent).toContain('Moonshot · Kimi Coding'); expect(screen.getByRole('note').textContent).toContain('请求限流');
  });
  it('uses the parent catalog task label before a child summary is loaded', () => {
    render(<RouteTimeline sessionId="main" node={{ data: fallback }} t={t} useSessions={selector => selector({ byId: {}, projectionsBySession: { main: { values: { subagentCatalog: [{ id: 'child', label: '资料交叉核对' }] } } } })} />);
    openAll();
    expect(screen.getByRole('note').textContent).toContain('模型已回退 · 子代理 · 资料交叉核对');
    expect(screen.getByRole('note').textContent).not.toContain(' · child');
  });
  it('reconstructs visible routing nodes from durable receipts and skips unchanged primary records', () => {
    const event = { type: 'plugin:vsp/model-route', seq: 77, time: 10000, data: fallback, ignorable: true };
    const match = routeDefinition.match(event as any); expect(match).toEqual({ id: JSON.stringify(['child', 2, 3]), role: 'start' });
    expect(routeDefinition.match({ ...event, data: { ...fallback, previous: fallback.actual } } as any)).toBeNull();
    const context = { key: 'route:77', id: '77', start: { event, location: { turn: 2, step: 3 } }, matches: [], state: fallback };
    const node = routeDefinition.buildViewNode!(context as any) as any;
    expect(node.visibility).toBe('visible'); expect(node.groupTree).toBe('turn'); expect(node.anchorSeq).toBe(77); expect(node.data).toEqual(fallback);
  });
});

describe('automatic retries remain in backend records', () => {
  const retry: PolicyRouteEvent = { ...fallback, kind: 'retry', previous: fallback.requested, actual: fallback.requested, reasonCode: 'NETWORK_UNAVAILABLE', failure: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' } };
  it('does not build a timeline notice for a durable retry receipt', () => {
    expect(routeDefinition.match({ type: 'plugin:vsp/model-route', seq: 78, time: retry.at, data: retry, ignorable: true } as any)).toBeNull();
  });
  it('hides an already-built retry node when the presentation reloads', () => {
    const view = render(<RouteTimeline sessionId="main" node={{ data: retry }} t={t} useSessions={selector => selector({ byId: {} })} />);
    openAll();
    expect(view.container.textContent).toBe('');
  });
  it('does not add retry warnings or receipts to a child card', () => {
    const view = render(<SubagentRuntimeCard child={{ id: 'child', mode: 'continuable', createdAt: 1 }} parentId="main" now={10000} route={{ sessionId: 'child', actual: retry.actual, history: [retry], requestCount: 1 }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(view.container.querySelector('.vsp-agent-warning')).toBeNull();
    expect(view.container.querySelector('.vsp-route-receipt')).toBeNull();
    expect(view.container.textContent).not.toContain('同模型同渠道重试');
  });
  it('keeps actual fallback visible alongside an otherwise hidden retry', () => {
    const view = render(<SubagentRuntimeCard child={{ id: 'child', mode: 'continuable', createdAt: 1 }} parentId="main" now={10000} route={{ sessionId: 'child', actual: fallback.actual, history: [retry, fallback], requestCount: 2 }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(view.container.querySelectorAll('.vsp-route-receipt')).toHaveLength(1);
    expect(view.container.querySelector('.vsp-route-receipt')?.textContent).toContain('模型已回退'); expect(view.container.querySelector('.vsp-agent-warning')).toBeNull();
  });
});

describe('native header slot integration', () => {
  it.each([['default', undefined, true], ['disabled', false, false]] as const)('%s: respects host configuration and keeps the model route out of the header', async (_label, agentTrigger, enabled) => {
    const { SlotTestRuntime } = await import('@deepseek-ai/dsh-client-test-runtime');
    const { LocaleRuntime } = await import('@deepseek-ai/dsh-client-locale/client');
    const { SessionId } = await import('@deepseek-ai/dsh-session/types');
    const { installRouteVisibility } = await import('../src/client/route-visibility.js');
    const { waitFor } = await import('@testing-library/react');
    const runtime = await SlotTestRuntime.create();
    try {
      const sessionId = SessionId('runtime-root');
      const childId = SessionId('fixture-child');
      await runtime.sessions.add({ id: sessionId });
      const session = runtime.sessions.retainFor(runtime.ctx, sessionId);
      const locale = new LocaleRuntime(runtime.ctx); locale.setLocale('zh'); runtime.ctx.provide('locale', locale);
      const call = vi.fn(async (_channel: string, method: string) => method === 'vsp-providers.clientConfig'
        ? { ok: true, value: { agentTrigger } }
        : { ok: true, value: { sessions: [{ sessionId, configured: { provider: 'anthropic', model: 'claude-opus-5-5' }, actual: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', account: 'cpa2' }, requestCount: 3, history: [] }] } });
      runtime.ctx.provide('connection', { rpc: { call } });
      let snapshot: VisibilitySnapshot = { state: 'ready', value: { count: 1, truncated: false, sessions: [{ sessionId: childId, actual: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' }, history: [] }] } };
      const listeners = new Set<() => void>();
      if (enabled) runtime.ctx.reflect.provide('hostStateStore', { observe: vi.fn(() => ({ getSnapshot: () => snapshot, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } })) });
      runtime.ctx.provide('uiWorkspace', { openSession: vi.fn() }); runtime.ctx.provide('sidebarRight', { openResource: vi.fn() });
      runtime.ctx.provide('uiConversation', { events: { register: vi.fn(() => () => {}) } });
      await runtime.root.declare({ 'conversation.session.header.actions': { kind: 'list', scope: 'session' }, 'conversation.chat.node': { kind: 'keyed', scope: 'session' } }, ({ renderSlot, SessionProvider }) => <SessionProvider session={session}>{renderSlot('conversation.session.header.actions', {})}{renderSlot('conversation.chat.node', {}, { entryKey: 'model-retry' })}{renderSlot('conversation.chat.node', { node: { data: { message: 'connection reset', code: 'TRANSPORT' } } }, { entryKey: 'turn-error' })}</SessionProvider>);
      await runtime.mount({ inject: ['slots'], apply(ctx) { ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'model-retry' }, () => <span>Native automatic retry</span>)); ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'turn-error' }, () => <span>Final request failure</span>)); ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({ name: 'conversation.session.header.actions', id: 'subagent-catalog', order: 10 }, () => <button>Original catalog</button>)); } });
      const view = runtime.renderRoot(); expect(screen.getByRole('button', { name: 'Original catalog' })).toBeTruthy(); expect(screen.getByText('Native automatic retry')).toBeTruthy();
      const plugin = await runtime.mount({ inject: ['slots', 'locale', 'connection'], apply(ctx) { installRouteVisibility(ctx); } });
      await waitFor(() => expect(call).toHaveBeenCalledWith('/api', 'vsp-providers.clientConfig', {}));
      await waitFor(() => expect(!!view.container.querySelector('.vsp-agent-trigger')).toBe(enabled));
      expect(!!screen.queryByText('Original catalog')).toBe(!enabled); expect(screen.queryByText('Native automatic retry')).toBeNull(); expect(screen.getByText('本轮已停止')).toBeTruthy();
      expect(screen.queryByText('Claude Opus 5.5 · CPA2')).toBeNull();
      if (enabled) {
        act(() => runtime.sessions.list.update(draft => {
          draft.projectionsBySession = { [sessionId]: { state: 'ready', error: null, values: { subagentCatalog: [{ id: childId, mode: 'continuable', createdAt: 1, label: 'Fixture worker' }] } } };
        }));
        const prototype = HTMLDialogElement.prototype;
        const showModal = Object.getOwnPropertyDescriptor(prototype, 'showModal');
        Object.defineProperty(prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
        try { fireEvent.click(view.container.querySelector<HTMLButtonElement>('.vsp-agent-trigger')!); }
        finally { if (showModal) Object.defineProperty(prototype, 'showModal', showModal); else Reflect.deleteProperty(prototype, 'showModal'); }
        await waitFor(() => { openAll('.vsp-model-chip'); expect(screen.getByText('Claude Opus 5.5 · CPA2')).toBeTruthy(); });
        const routeReads = () => call.mock.calls.filter(([,method]) => method === 'vsp-providers.routeVisibility').length;
        expect(routeReads()).toBe(0);
        vi.useFakeTimers();
        try {
          await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
          expect(routeReads()).toBe(0);
          await act(async () => { await vi.advanceTimersByTimeAsync(270_000); });
          expect(routeReads()).toBe(0);
          act(() => { snapshot = { state: 'forbidden' }; for (const update of listeners) update(); });
          expect(screen.queryByText('Claude Opus 5.5 · CPA2')).toBeNull();
          expect(routeReads()).toBe(0);
        } finally { vi.useRealTimers(); }
      }
      await plugin.dispose(); expect(screen.getByText('Original catalog')).toBeTruthy(); expect(screen.getByText('Native automatic retry')).toBeTruthy();
    } finally { await runtime.dispose(); }
  }, 60000);
});

describe('native conversation pipeline for ignorable receipts', () => {
  it('keeps a receipt with no surface nodes visible through cold replay and live append', async () => {
    const { ConversationNodeAssembler } = await import('@deepseek-ai/dsh-client-ui-conversation/client');
    const { chatViewDefinition } = await import('@dsh-source/packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts');
    const { assertSessionWireEvent } = await import('@dsh-source/packages/api/session-controller/src/client/session-wire-event.ts');
    const { SessionSeq } = await import('@deepseek-ai/dsh-session/types');
    const receipt = { type: 'plugin:vsp/model-route', ignorable: true, seq: SessionSeq(3), time: 10000, data: fallback };
    assertSessionWireEvent(receipt);
    const opening = [{ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 2 } } }, { type: 'event', event: { type: 'step/start', seq: SessionSeq(2), time: 2, data: { turn: 2, step: 3 } } }];
    const assembler = new ConversationNodeAssembler({ entries: () => [routeDefinition], fallbackEntry: () => undefined }, { entries: () => [chatViewDefinition] });
    assembler.replaceWindow([...opening, { type: 'event', event: receipt }] as any, false); assembler.activateTarget('chat'); assembler.flush();
    const snapshot = assembler.snapshot('chat') as any;
    const node = snapshot.nodes.values().find((node: any) => node.kind === 'vsp-model-route');
    expect(node).toBeTruthy(); expect(node.data.actual.provider).toBe('kimi-coding');
    assembler.append({ type: 'event', event: { ...receipt, seq: SessionSeq(4), data: { ...fallback, at: 11000 } } } as any); assembler.flush();
    expect((assembler.snapshot('chat') as any).nodes.values().filter((item: any) => item.kind === 'vsp-model-route')).toHaveLength(1);
    assembler.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(5), time: 12000, data: { turn: 2, reason: { kind: 'completed' } } } } as any);
    assembler.append({ type: 'event', event: { ...receipt, seq: SessionSeq(6), time: 13000, data: { ...fallback, at: 13000 } } } as any); assembler.flush();
    const afterEnd = assembler.snapshot('chat') as any;
    const late = afterEnd.nodes.values().find((item: any) => item.kind === 'vsp-model-route');
    expect(late.anchorSeq).toBe(3); expect(late.data.at).toBe(13000);
    expect(late).toBeTruthy(); expect(late.visibility).toBe('visible'); expect(late.groupTree).toBe('turn'); expect(afterEnd.order).toContain(late.key);
    assembler.replaceWindow([...opening, { type: 'event', event: { type: 'turn/end', seq: SessionSeq(5), time: 12000, data: { turn: 2, reason: { kind: 'completed' } } } }, { type: 'event', event: { ...receipt, seq: SessionSeq(6), time: 13000 } }] as any, false); assembler.flush();
    const replay = assembler.snapshot('chat') as any; expect(replay.order).toContain(late.key);
  }, 60000);
});

describe('compact model and failure details', () => {
  it('preserves assignment while the actual model badge follows fallback', () => {
    const assigned = { provider: 'openai-codex', model: 'gpt-6.1-terra', reasoningEffort: 'high' };
    const view = render(<SubagentRuntimeCard child={{ id: 'child', label: '实现测试', mode: 'continuable', createdAt: 1 }} parentId="main" now={10000} route={{ sessionId: 'child', assigned, configured: fallback.actual, actual: fallback.actual, history: [], requestCount: 1 }} openChild={vi.fn()} t={t} />);
    expect(view.container.querySelector('.vsp-agent-assigned')?.textContent).toContain('gpt-6.1-terra · ChatGPT · Codex · high');
    expect(view.container.querySelector('.vsp-model-chip [data-model-chip-label]')?.textContent).toBe('Kimi K3.1 Pro');
    expect(view.container.querySelector('.vsp-agent-details button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelector('.vsp-agent-model')).toBeNull();
    const chip = view.container.querySelector<HTMLButtonElement>('.vsp-model-chip button[aria-expanded]')!;
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
  });
  it('treats cpa-claude and anthropic pool card selection as unchanged assignment', () => {
    for (const [assignedProvider, actualProvider] of [['cpa-claude', 'cpa-claude'], ['anthropic', 'cpa-claude'], ['cpa-claude', 'anthropic']] as const) {
      const view = render(<SubagentRuntimeCard child={{ id: 'child', mode: 'continuable', createdAt: 1 }} parentId="main" now={10000}
        route={{ sessionId: 'child', assigned: { provider: assignedProvider, model: 'claude-opus-5-5', reasoningEffort: 'high' }, actual: { provider: actualProvider, model: 'cpa3/claude-opus-5-5', reasoningEffort: 'high' }, history: [], requestCount: 1 }} openChild={vi.fn()} t={t} />);
      expect(view.container.querySelector('[data-model-chip-changed="true"]')).toBeNull();
      cleanup();
    }
  });
  it('does not present a later configuration as the missing initial assignment', () => {
    const view = render(<SubagentRuntimeCard child={{ id: 'child', mode: 'continuable', createdAt: 1 }} parentId="main" now={10000} route={{ sessionId: 'child', configured: fallback.actual, actual: fallback.actual, history: [] }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(view.container.querySelector('.vsp-agent-assigned')?.textContent).toBe('分配未记录');
  });
  it('shows a failure as one left-aligned block: what happened, why, and the raw record below on request', () => {
    const message = '500 {"error":{"type":"api_error","message":"Post upstream: claude tls: handshake upstream: EOF"}}';
    const view = render(<FailureCard message={message} code="SERVER" t={t} />);
    expect(view.container.querySelector('details')).toBeNull();
    const block = view.container.querySelector('[data-failure-card]')!;
    expect(block.querySelector('.vsp-fcard-head')?.textContent).toBe('本轮已停止SERVER');
    expect(block.querySelector('.vsp-fcard-reason')?.textContent).toBe('上游返回 HTTP 500：服务商连接上游时 TLS 握手中断');
    expect(block.textContent).not.toContain('{');
    const toggle = block.querySelector<HTMLButtonElement>('.vsp-fcard-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    // The raw record opens inside the same block, below the summary.
    expect(block.querySelector('.vsp-fcard-raw')?.textContent).toContain('handshake upstream: EOF');
  });
  it('a stopped child names the configured provider, reads its own record, and folds once it recovered', async () => {
    const stop: PolicyRouteEvent = { ...fallback, sessionId: 'child', actual: { provider: 'example-codex-gateway', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, reasonCode: 'PROVIDER_FAILURE', kind: 'stop', turn: 3, step: 40, failure: { code: 'PROVIDER_FAILURE', message: 'The operation failed. Check the host diagnostics before retrying.' } };
    const useSessions = (selector: (state: { byId: Record<string, { title?: string }> }) => unknown) => selector({ byId: { child: { title: '子代理浏览器方案' } } }) as never;
    const raw = 'example-codex-gateway API error (500): {"message":"utls: TLS handshake: EOF"}';
    const providerName = (id: string) => id === 'example-codex-gateway' ? 'CPA · Codex' : id;
    const open = vi.fn(async () => ({ message: raw, status: 500, cause: 'tls-handshake' as const, recovered: false }));
    const view = render(<RouteTimeline sessionId="main" node={{ data: stop }} t={t} useSessions={useSessions} loadFailure={open} providerName={providerName} />);
    await act(async () => {});
    expect(open).toHaveBeenCalledWith({ sessionId: 'child', turn: 3, step: 40 });
    const block = view.container.querySelector('[data-failure-card="open"]')!;
    expect(block.querySelector('strong')?.textContent).toBe('子代理浏览器方案：CPA · Codex 请求失败，已停止');
    expect(block.querySelector('.vsp-fcard-code')?.textContent).toBe('PROVIDER_FAILURE');
    expect(block.querySelector('.vsp-fcard-when')?.textContent).toMatch(/^第 40 步 · /);
    expect(block.querySelector('.vsp-fcard-reason')?.textContent).toBe('上游返回 HTTP 500：服务商连接上游时 TLS 握手中断');
    expect(block.textContent).not.toContain('Check the host diagnostics');
    cleanup();
    const recovered = vi.fn(async () => ({ message: raw, status: 500, cause: 'tls-handshake' as const, recovered: true }));
    const later = render(<RouteTimeline sessionId="main" node={{ data: stop }} t={t} useSessions={useSessions} loadFailure={recovered} providerName={providerName} />);
    await act(async () => {});
    const line = later.container.querySelector('[data-failure-card="recovered"]')!;
    expect(line.textContent).toContain('子代理浏览器方案：第 40 步曾失败，已恢复');
    expect(line.querySelector('.vsp-fcard-reason')).toBeNull();
    fireEvent.click(line.querySelector('button')!);
    expect(later.container.querySelector('[data-failure-card="recovered-open"] .vsp-fcard-reason')?.textContent).toBe('上游返回 HTTP 500：服务商连接上游时 TLS 握手中断');
  });
  it('keeps sticky continuation out of the timeline', () => {
    const sticky = { ...fallback, kind: 'sticky' as const, reasonCode: 'STICKY_FALLBACK' as const };
    expect(routeDefinition.match({ type: 'plugin:vsp/model-route', seq: 99, time: sticky.at, data: sticky, ignorable: true } as any)).toBeNull();
    const view = render(<RouteTimeline sessionId="main" node={{ data: sticky }} t={t} useSessions={selector => selector({ byId: {} })} />);
    openAll();
    expect(view.container.textContent).toBe('');
  });
});


describe('one timeline row per model recovery chain', () => {
  it('uses the originating request identity rather than each mirrored receipt sequence', () => {
    const first = { type: 'plugin:vsp/model-route', seq: 119, time: fallback.at, data: { ...fallback, kind: 'model-fallback' }, ignorable: true };
    const second = { ...first, seq: 125, data: { ...first.data, kind: 'channel-fallback', previous: first.data.actual, actual: { provider: 'example-alt-relay', model: 'kimi-k3.1-pro' } } };
    expect(routeDefinition.match(first as any)?.id).toBe(routeDefinition.match(second as any)?.id);
    expect(routeDefinition.match({ ...second, data: { ...second.data, sessionId: 'other-child' } } as any)?.id).not.toBe(routeDefinition.match(first as any)?.id);
    expect(routeDefinition.match({ ...second, data: { ...second.data, step: fallback.step + 1 } } as any)?.id).not.toBe(routeDefinition.match(first as any)?.id);
    expect(routeDefinition.match({ ...second, data: { ...second.data, turn: fallback.turn + 1 } } as any)?.id).not.toBe(routeDefinition.match(first as any)?.id);
  });
  it('updates the existing row to the final model while retaining intermediate receipts in details', async () => {
    const { ConversationNodeAssembler } = await import('@deepseek-ai/dsh-client-ui-conversation/client');
    const { chatViewDefinition } = await import('@dsh-source/packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts');
    const { SessionSeq } = await import('@deepseek-ai/dsh-session/types');
    const first: PolicyRouteEvent = { ...fallback, kind: 'model-fallback', previous: { provider: 'openai-codex', model: 'gpt-6.1-sol' }, actual: { provider: 'kimi-coding', model: 'kimi-for-coding' } };
    const second: PolicyRouteEvent = { ...first, kind: 'channel-fallback', previous: first.actual, actual: { provider: 'example-alt-relay', model: 'kimi-for-coding' }, at: first.at + 1000, reasonCode: 'AUTH_UNAVAILABLE', failure: { code: 'AUTH', message: 'Subscription expired' } };
    const entries = [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 2 } } },
      { type: 'event', event: { type: 'step/start', seq: SessionSeq(2), time: 2, data: { turn: 2, step: 3 } } },
      { type: 'event', event: { type: 'plugin:vsp/model-route', seq: SessionSeq(3), time: first.at, data: first, ignorable: true } },
    ];
    const later = { type: 'event', event: { type: 'plugin:vsp/model-route', seq: SessionSeq(4), time: second.at, data: second, ignorable: true } };
    const assembler = new ConversationNodeAssembler({ entries: () => [routeDefinition], fallbackEntry: () => undefined }, { entries: () => [chatViewDefinition] });
    assembler.replaceWindow(entries as any, false); assembler.activateTarget('chat'); assembler.flush();
    const initial = (assembler.snapshot('chat') as any).nodes.values().find((node: any) => node.kind === 'vsp-model-route');
    assembler.append(later as any); assembler.flush();
    const nodes = (assembler.snapshot('chat') as any).nodes.values().filter((node: any) => node.kind === 'vsp-model-route');
    expect(nodes).toHaveLength(1);
    expect(nodes[0].key).toBe(initial.key); expect(nodes[0].anchorSeq).toBe(3);
    expect(nodes[0].data.actual).toEqual(second.actual);
    expect(nodes[0].data.previous).toEqual(first.previous);
    expect(nodes[0].data.transitions).toEqual([first, { ...second, failure: { code: 'AUTH_UNAVAILABLE', message: 'The operation failed. Check the host diagnostics before retrying.' } }]);
    const view = render(<RouteTimeline sessionId="main" node={nodes[0]} t={t} useSessions={selector => selector({ byId: {} })} />);
    openAll();
    const summary = view.container.querySelector('.vsp-route-timeline button[aria-expanded]')!;
    expect(summary.textContent).toContain('example-alt-relay'); expect(summary.textContent).not.toContain('Moonshot · Kimi Coding');
    expect(view.container.querySelectorAll('.vsp-route-timeline')).toHaveLength(1);
    expect(view.container.querySelectorAll('.vsp-route-transition')).toHaveLength(2);
    assembler.replaceWindow([...entries, later] as any, false); assembler.flush();
    const replay = (assembler.snapshot('chat') as any).nodes.values().filter((node: any) => node.kind === 'vsp-model-route');
    expect(replay).toHaveLength(1); expect(replay[0].data.actual).toEqual(second.actual);
  });
});


describe('shared model display identity', () => {
  it.each([
    ['anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 'Anthropic'],
    ['cpa-claude', 'claude-opus-5-5', 'Claude Opus 5.5', 'CPA · Claude'],
    ['anthropic', 'cpa1/claude-opus-5-5', 'Claude Opus 5.5', 'CPA1'],
    ['anthropic', 'cpa5/claude-opus-5-5', 'Claude Opus 5.5', 'CPA5'],
    ['example-relay', 'gemini-4-argon-medium', 'Gemini 4 Argon', 'example-relay'],
    ['custom', 'unknown_Model.v2', 'unknown_Model.v2', 'custom'],
  ])('uses the shared name for %s/%s in badge and route details', (provider, model, name, source) => {
    const actual = { provider, model, reasoningEffort: 'medium' };
    const view = render(<ModelBadge actual={actual} assigned={actual} t={t} />);
    expect(view.container.querySelector('[data-model-chip-label]')?.textContent).toBe(name);
    expect(view.container.querySelector('[data-model-chip-label]')?.getAttribute('aria-label')).toBe(`${t('actualModel')}: ${name} · ${source} · medium`);
    openAll('.vsp-model-chip');
    expect(view.container.querySelector('.vsp-model-chip-detail > strong')?.textContent).toBe(`${name} · ${source} · medium`);
  });
  it('retains the existing compact GPT badge', () => {
    const view = render(<ModelBadge actual={{ provider: 'openai-codex', model: 'gpt-6.1-sol' }} t={t} />);
    expect(view.container.querySelector('[data-model-chip-label]')?.textContent).toBe('Sol 6.1');
  });
});

describe('CPA3 model presentation', () => {
  it('keeps the automatic Claude assignment label while identifying the third actual account', () => {
    const assigned = { provider: 'anthropic', model: 'claude-opus-5-5' };
    const actual = { provider: 'anthropic', model: 'cpa3/claude-opus-5-5', account: 'cpa3' };
    const view = render(<SubagentRuntimeCard child={{ id: 'third', mode: 'continuable', createdAt: 1 }} parentId="main" now={10000} route={{ sessionId: 'third', assigned, actual, history: [], requestCount: 1 }} openChild={vi.fn()} t={t} />);
    openAll();
    expect(view.container.querySelector('.vsp-model-chip [data-model-chip-label]')?.textContent).toBe('Claude Opus 5.5');
    expect(view.container.querySelector('.vsp-model-chip [data-model-chip-label]')?.getAttribute('aria-label')).toContain('CPA3');
    expect(view.container.querySelector('.vsp-model-chip[data-changed]')).toBeNull();
  });
});
