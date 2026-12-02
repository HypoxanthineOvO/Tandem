// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusBoard } from '../src/client/status-board/status-board.js';
import { createStatusT, statusZh } from '../src/client/status-board/locales.js';
import { buildQuotaRows, buildStatusQuotaRows, arrangeQuotaRows, arrangeQuotaCards } from '../src/client/status-board/quota-view.js';
import { buildModelRows, groupModelRows, sortModelRows, DEFAULT_MODEL_SORT } from '../src/client/status-board/model-view.js';
import { sourceLabel } from '../src/client/status-board/source-name.js';
import { hourlyTrend } from '../src/client/status-board/success.js';
import { sourceDisplayName } from '../src/source-display-name.js';
import { CatalogOperations } from '../src/client/status-board/catalog-ops.js';
import { Accounts } from '../src/client/index.js';
import type { ConsoleModelView, ConsoleSourceView } from '../src/console-v3-contract.js';
import type { SourceHealthAttempt } from '../src/source-health-attempts.js';
import type { QuotaCardView } from '../src/quota-types.js';

const t = createStatusT(key => (statusZh as Record<string, string>)[key] ?? key);
const NOW = Date.UTC(2026, 10, 20, 4, 0, 0);

function card(id: string, extra: Partial<QuotaCardView>): QuotaCardView {
  return { id, bindingId: `b-${id}`, provider: id, sourceName: id, name: id, hidden: false, notificationsEnabled: false, state: 'ready', metrics: [], unbounded: [], ...extra };
}
const windows = (five: number | undefined, seven: number | undefined) => ({
  scope: 'account' as const, billingKind: 'subscription' as const, balances: [], failures: [],
  windows: [
    { id: '5h', label: '5 小时', durationSeconds: 18_000, state: five === undefined ? 'unavailable' as const : 'ready' as const, ...(five === undefined ? {} : { percent: five }), resetAt: NOW + 100 * 60_000 },
    { id: '7d', label: '7 天', durationSeconds: 604_800, state: seven === undefined ? 'unavailable' as const : 'ready' as const, ...(seven === undefined ? {} : { percent: seven }) },
  ],
});
const failedCard = card('broken', { state: 'unavailable', failure: 'forbidden', readings: { scope: 'account', billingKind: 'subscription', windows: [], balances: [], failures: [{ reason: 'forbidden' }] } });

function source(id: string, name: string, kind: ConsoleSourceView['kind'], cards: QuotaCardView[], extra: Record<string, unknown> = {}) {
  return { id, name, kind, enabled: true, accounts: [], hidden: false, modelIds: [], cards, status: 'ready', ...extra };
}
function consoleView() {
  return {
    version: 3, revision: 'rev-1', config: {}, quotaDisplay: { preferences: [], windows: {}, accounts: {} }, roles: [], pool: { models: [], expanded: [] }, migration: [], capabilities: {},
    sources: [
      source('zeta', 'Zeta 官方', 'official', [card('zeta', { readings: windows(62, 38) })]),
      source('alpha', 'Alpha 中转', 'relay', [card('alpha', { readings: windows(undefined, undefined) })]),
      source('broken', 'Broken 网关', 'pool', [failedCard], { sourceKind: 'gateway' }),
      source('empty', 'Empty 官方', 'official', [card('empty', { state: 'not-configured' })]),
    ],
    models: [
      { id: 'old-model', name: 'Old Model', vendor: 'openai', family: 'f', implementations: {}, releaseDate: '2026-01-02', currentSources: [], sources: [{ id: 'zeta', available: true, enabled: true, inPolicy: true }], efforts: ['low', 'high'] },
      { id: 'no-date', name: 'Aaa No Date', vendor: 'anthropic', family: 'f', implementations: {}, releaseDate: null, currentSources: [], sources: [{ id: 'zeta', available: true, enabled: true, inPolicy: true }], efforts: [] },
      { id: 'new-model', name: 'New Model', vendor: 'openai', family: 'f', implementations: {}, releaseDate: '2026-11-06', currentSources: [{ sessionId: 's', source: 'zeta', provider: 'p', model: 'm', modelId: 'new-model', kind: 'primary', at: NOW, returnAt: null }], sources: [{ id: 'zeta', available: true, enabled: true, inPolicy: true }], efforts: ['low'] },
    ],
  };
}

type Handler = (method: string, payload: unknown) => unknown;
function rpcWith(handler: Handler = () => undefined) {
  const view = consoleView();
  const cards = view.sources.flatMap(item => item.cards);
  const call = vi.fn(async (_channel: string, method: string, payload: unknown) => {
    const custom = handler(method, payload);
    if (custom !== undefined) return custom as { ok: boolean; value?: unknown };
    if (method === 'vsp-providers.consoleV3Read') return { ok: true, value: { ok: true, value: view } };
    if (method === 'vsp-providers.quotaCards' || method === 'vsp-providers.refreshQuota') return { ok: true, value: { revision: 1, quotaRevision: 1, preferences: {}, cards, now: NOW } };
    if (method === 'sourceHealth.read') return { ok: true, value: { ok: false, code: 'SOURCE_HEALTH_UNAVAILABLE' } };
    if (method === 'status.sources.accounts.read') return { ok: true, value: { ok: true, accounts: [], unscopedReadings: [], coverage: 'unknown', pinCapability: 'none' } };
    return { ok: false, error: { code: 'unexpected' } };
  });
  return { call };
}

beforeEach(() => {
  sessionStorage.clear(); localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ state: 'idle', total: 0, safe: 0, revision: 0, hostEpoch: 'e', frozen: false }), { status: 200 })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('quota presentation model', () => {
  it('splits 5 h and 7 d windows, keeps missing values unknown and failed reads failed', () => {
    const rows = buildQuotaRows(consoleView().sources as never, undefined);
    const zeta = rows.find(row => row.id === 'zeta')!;
    expect(zeta.columns.fiveHour?.usedPercent).toBe(62);
    expect(zeta.columns.sevenDay?.usedPercent).toBe(38);
    const alpha = rows.find(row => row.id === 'alpha')!;
    expect(alpha.columns.fiveHour?.usedPercent).toBeUndefined();
    expect(alpha.state).toBe('none');
    expect(rows.find(row => row.id === 'broken')!.state).toBe('failed');
    expect(rows.find(row => row.id === 'broken')!.kind).toBe('gateway');
  });

  it('places parser window keys without start/end into the 5 h and 7 d columns', () => {
    const reading = { scope: 'account' as const, billingKind: 'subscription' as const, balances: [], failures: [],
      windows: [{ id: 'a', label: 'fiveHour', state: 'ready' as const, percent: 30 }, { id: 'b', label: 'weekly', state: 'ready' as const, percent: 10 }, { id: 'c', label: 'daily', state: 'ready' as const, percent: 5 }] };
    const [row] = buildQuotaRows([source('x', 'X', 'official', [card('x', { readings: reading })])] as never, undefined);
    expect(row!.columns.fiveHour?.usedPercent).toBe(30);
    expect(row!.columns.sevenDay?.usedPercent).toBe(10);
    expect(row!.columns.other.map(cell => cell.label)).toEqual(['daily']);
  });

  it('sorts by name, puts failed rows after data rows and folds sources without data', () => {
    const rows = buildQuotaRows(consoleView().sources as never, undefined);
    const arranged = arrangeQuotaRows(rows, 'name', { pinned: [], order: [] }, 'zh-CN');
    expect(arranged.groups.map(group => group.key)).toEqual(['official', 'gateway']);
    expect(arranged.noData.map(row => row.id).sort()).toEqual(['alpha', 'empty']);
    const pinned = arrangeQuotaRows(rows, 'name', { pinned: ['broken'], order: [] }, 'zh-CN');
    expect(pinned.groups[0]).toMatchObject({ key: 'pinned' });
  });
});

describe('configured quota sources', () => {
  const configuredCard = (id: string, sourceId: string, extra: Partial<QuotaCardView> = {}) => card(id, {
    configured: true, sourceId, sourceName: sourceId, readings: windows(10, 20), ...extra,
  });
  const preference = { pinned: [], order: [] };

  it('separates unconfigured bindings and falls back without filtering or merging when the fields are absent', () => {
    const good = configuredCard('one', 'exact');
    const missing = card('two', { sourceId: 'exact', configured: false, configuredReason: 'no-credential' });
    const placeholder = card('agy', { configured: false, configuredReason: 'no-credential' });
    const sources = [source('a', 'A', 'official', [good]), source('b', 'B', 'official', [missing]), source('agy', 'AGY', 'official', [placeholder])] as ConsoleSourceView[];
    const current = buildStatusQuotaRows(sources, undefined, []);
    expect(current.mode).toBe('configured');
    expect(current.rows.map(row => row.cardIds)).toEqual([['one']]);
    expect(current.unconfigured.map(row => [row.id, [...row.reasons]])).toEqual([
      ['source:exact', ['no-credential']], ['card:agy', ['no-credential']],
    ]);
    const legacy = buildStatusQuotaRows(sources, [card('one', { sourceId: 'exact' })], []);
    expect(legacy.mode).toBe('legacy');
    expect(legacy.rows.map(row => [row.id, row.cardIds])).toEqual([['a', ['one']], ['b', ['two']], ['agy', ['agy']]]);
    expect(legacy.unconfigured).toEqual([]);
    expect(buildStatusQuotaRows(sources, [card('one', { configured: true })], []).mode).toBe('legacy');
  });

  it('groups exact source and account ids, preferring live cards and retaining binding ids and unscoped rows', () => {
    const keyA = configuredCard('ka', 'exact', { accountId: 'a', sourceName: 'Same' });
    const keyA2 = configuredCard('ka2', 'exact', { accountId: 'a', sourceName: 'Same' });
    const keyB = configuredCard('kb', 'exact', { accountId: 'b', sourceName: 'Same' });
    const pool = configuredCard('pool', 'exact', { sourceName: 'Same', readings: { ...windows(64, 23), scope: 'group' } });
    const other = configuredCard('external', 'other', { sourceName: 'Same' });
    const sources = [source('alias-a', 'Display alias', 'relay', [keyA, keyA2, pool, other], { sourceId: 'wrong' }), source('alias-b', 'B', 'relay', [keyB, keyA])] as ConsoleSourceView[];
    const result = buildStatusQuotaRows(sources, [{ ...keyA, readings: windows(32, 11), checkedAt: NOW }], []);
    expect(result.rows.map(row => [row.id, row.name, row.accessSourceId, row.accountCount])).toEqual([['exact', 'Same', 'exact', 2], ['other', 'Same', 'other', 0]]);
    const first = result.rows[0]!;
    expect(first.columns.fiveHour?.usedPercent).toBe(64);
    expect(first.bindings?.map(row => [row.accountId, row.cards.map(item => item.card.bindingId)])).toEqual([['a', ['b-ka', 'b-ka2']], [undefined, ['b-pool']], ['b', ['b-kb']]]);
    expect(first.bindings?.[0]?.cards[0]).toMatchObject({ card: { checkedAt: NOW }, columns: { fiveHour: { usedPercent: 32 } } });
  });

  it('squeezes out missing vendors, keeps Claude cards together and respects custom order', () => {
    const row = (id: string, provider: string, kind: ConsoleSourceView['kind'] = 'official', name: string = id) => source(id, name, kind, [configuredCard(id, id, { provider, sourceName: name })]);
    const sources = [row('relay-z', 'anthropic', 'relay', 'Zulu'), row('mimo', 'xiaomi-token-plan-cn'), row('grok', 'opaque-provider', 'pool'), row('other', 'fake-claude', 'official', 'I say Claude'),
      row('claude-cpa', 'claude-cpa', 'official'), row('qwen', 'alibaba'), row('claude', 'anthropic'), row('gpt', 'openai-codex'), row('relay-a', 'xai', 'relay', 'Alpha')] as ConsoleSourceView[];
    const models = [{ vendor: 'xAI', implementations: { grok: { provider: 'opaque-provider', model: 'm' } } }] as ConsoleModelView[];
    const { rows } = buildStatusQuotaRows(sources, undefined, models);
    expect(arrangeQuotaCards(rows, 'name', preference, 'en').map(item => item.id)).toEqual(['claude', 'claude-cpa', 'gpt', 'grok', 'qwen', 'mimo', 'other', 'relay-a', 'relay-z']);
    expect(rows.find(item => item.id === 'claude-cpa')).toMatchObject({ cpa: true, vendor: 'claude', kind: 'gateway' });
    expect(rows.find(item => item.id === 'other')?.vendor).toBeUndefined();
    expect(arrangeQuotaCards(rows, 'custom', { pinned: ['relay-a'], order: ['mimo', 'gpt'] }, 'en').slice(0, 3).map(item => item.id)).toEqual(['relay-a', 'mimo', 'gpt']);
  });
});

describe('sources without a quota query', () => {
  const failing = (id: string, reason: 'not-configured' | 'unsupported' | 'account-unmatched') => card(id, { configured: true, sourceId: id, sourceName: id, state: 'unavailable', failure: reason,
    readings: { scope: 'account', billingKind: 'unknown', windows: [], balances: [], failures: [{ reason }] } });

  it('keeps no-query sources neutral, sorted after real failures, and names configured rows by provider brand', () => {
    const sources = [source('sampleRelay', 'example-relay · Gemini', 'relay', [failing('sampleRelay', 'not-configured')]), source('xi', 'xi', 'official', [failing('xi', 'unsupported')]),
      source('gateway', 'Codex · Example Gateway', 'relay', [failing('gateway', 'account-unmatched')]), source('minimax-cn', 'minimax-cn', 'official', [card('mm', { configured: true, sourceId: 'legacy:source:minimax-cn', provider: 'minimax-cn', sourceName: 'minimax-cn', readings: windows(5, 6) })])] as ConsoleSourceView[];
    const { rows } = buildStatusQuotaRows(sources, undefined, []);
    expect(Object.fromEntries(rows.map(row => [row.id, row.state]))).toEqual({ sampleRelay: 'unsupported', xi: 'unsupported', gateway: 'failed', 'legacy:source:minimax-cn': 'data' });
    expect(rows.find(row => row.id === 'legacy:source:minimax-cn')?.name).toBe('MiniMax · API');
    const relays = arrangeQuotaRows(rows, 'name', { pinned: [], order: [] }, 'zh-CN').groups.find(group => group.key === 'relay')!;
    expect(relays.rows.map(row => row.id)).toEqual(['gateway', 'sampleRelay']);
  });

  it('builds per-channel hourly trend cells from 24 h row counts', () => {
    const frame = Array.from({ length: 24 }, (_, i) => ({ startedCount: 0, successCount: 0, failureCount: 0, cancelledCount: 0, inFlightCount: 0, unknownCount: 0, knownOutcomeCount: 0, lowSample: false, latencySampleCount: 0, bucketStart: i * 3_600_000, bucketEnd: (i + 1) * 3_600_000, complete: i !== 23 }));
    const hourly = (cells: Record<number, [number, number, number]>) => Array.from({ length: 24 }, (_, i): [number, number, number] => cells[i] ?? [0, 0, 0]);
    const row = (cells: Record<number, [number, number, number]>) => ({ ...frame[0]!, sourceId: 's', canonicalModelId: 'm', hourly: hourly(cells) });
    const trend = hourlyTrend([row({ 3: [2, 1, 1] }), row({ 3: [1, 1, 0], 5: [4, 4, 0] })], frame)!;
    expect(trend[3]).toMatchObject({ startedCount: 3, successCount: 2, failureCount: 1, successRate: 2 / 3, lowSample: false, bucketStart: 3 * 3_600_000 });
    expect(trend[5]?.successRate).toBe(1);
    expect(trend[0]?.successRate).toBeUndefined();
    expect(hourlyTrend([{ ...frame[0]!, sourceId: 's' }], frame)).toBeUndefined();
  });

  it('shows a neutral tag for no-query rows and the failure reason for failed rows', async () => {
    const sampleRelay = card('sampleRelay', { configured: true, sourceId: 'sampleRelay', sourceName: 'example-relay · Gemini', state: 'unavailable', failure: 'not-configured',
      readings: { scope: 'account', billingKind: 'unknown', windows: [], balances: [], failures: [{ reason: 'not-configured' }] } });
    const gateway = card('gateway', { configured: true, sourceId: 'gateway', sourceName: 'Codex · Example Gateway', state: 'unavailable', failure: 'account-unmatched',
      readings: { scope: 'account', billingKind: 'subscription', windows: [], balances: [], failures: [{ reason: 'account-unmatched' }] } });
    const rpc = rpcWith(method => {
      if (method === 'vsp-providers.consoleV3Read') return { ok: true, value: { ok: true, value: { ...consoleView(), sources: [source('sampleRelay', 'example-relay · Gemini', 'relay', [sampleRelay]), source('gateway', 'Codex · Example Gateway', 'relay', [gateway])] } } };
      if (method === 'vsp-providers.quotaCards') return { ok: true, value: { revision: 1, quotaRevision: 1, preferences: {}, cards: [sampleRelay, gateway], now: NOW } };
      return undefined;
    });
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    expect(await screen.findByText('查询失败：无法对应到账号')).toBeTruthy();
    expect(screen.getByText('未配置查询')).toBeTruthy();
    expect(screen.queryByText('查询失败 · 详情')).toBeNull();
  });
});

describe('source labels', () => {
  it('keeps configured capitalization and skips names that only repeat an identifier', () => {
    expect(sourceLabel({ id: 'openai-codex', displayName: 'ChatGPT · Codex', name: 'openai-codex' })).toBe('ChatGPT · Codex');
    expect(sourceLabel({ id: 'openai-codex', displayName: 'openai-codex' })).toBe('ChatGPT · Codex');
    expect(sourceLabel({ id: 'example-codex-gateway', name: 'example-codex-gateway', cards: [{ sourceName: 'Codex · Example Gateway' }] })).toBe('Codex · Example Gateway');
    expect(sourceLabel({ id: 'deepseek-official', displayName: 'deepseek-official', cards: [{ sourceName: 'deepseek' }] })).toBe('DeepSeek · API');
    expect(sourceLabel({ id: 'anthropic', name: 'anthropic', cards: [{ sourceName: 'CPA 1' }, { sourceName: 'CPA 2' }] })).toBe('Anthropic');
  });

  it('resolves a Host source label from routing, then the provider with the same id, then the one provider used', () => {
    const routing = { models: { m: { implementations: { relay: { provider: 'relay-provider', model: 'm' }, mixed: { provider: 'a', model: 'm' } } }, n: { implementations: { mixed: { provider: 'b', model: 'n' } } } } } as never;
    const names: Record<string, string> = { 'openai-codex': 'ChatGPT · Codex', 'relay-provider': 'Relay · Pro', a: 'A', b: 'B' };
    const provider = (id: string) => names[id];
    expect(sourceDisplayName({ id: 'x', name: 'Explicit' }, routing, provider)).toBe('Explicit');
    expect(sourceDisplayName({ id: 'openai-codex', name: 'openai-codex' }, routing, provider)).toBe('ChatGPT · Codex');
    expect(sourceDisplayName({ id: 'relay', name: 'relay' }, routing, provider)).toBe('Relay · Pro');
    expect(sourceDisplayName({ id: 'mixed', name: 'mixed' }, routing, provider)).toBeUndefined();
    expect(sourceDisplayName({ id: 'openai-codex', name: 'openai-codex' }, routing)).toBeUndefined();
  });
});

describe('model presentation model', () => {
  it('collapses per-source aliases of one model into one row with every source', () => {
    const model = (id: string, vendor: string, sources: string[], efforts: string[]) => ({ id, name: 'Kimi K3', vendor, family: 'f', implementations: {}, currentSources: [], efforts,
      sources: sources.map(source => ({ id: source, available: true, enabled: true, inPolicy: true })) });
    const sources = [source('example-alt-relay', 'example-alt-relay', 'relay', []), source('kimi', 'Kimi Code', 'official', [])];
    const rows = groupModelRows(buildModelRows([model('local/example-alt-relay/k3', 'other', ['example-alt-relay'], ['high']), model('k3', 'moonshot', ['kimi', 'example-alt-relay'], ['low', 'high'])] as never, sources as never));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'k3', ids: ['local/example-alt-relay/k3', 'k3'], vendorName: 'Moonshot', efforts: ['high', 'low'] });
    expect(rows[0]!.sources.map(item => item.name)).toEqual(['Example Alt Relay', 'Kimi Code']);
  });


  it('sorts by release date new to old with unknown dates last', () => {
    const view = consoleView();
    const rows = sortModelRows(buildModelRows(view.models as never, view.sources as never), DEFAULT_MODEL_SORT, 'zh-CN');
    expect(rows.map(row => row.id)).toEqual(['new-model', 'old-model', 'no-date']);
    expect(rows[0]!.currentSourceNames).toEqual(['Zeta 官方']);
  });
});

describe('status board', () => {
  it('opens on the quota tab with a table, shows failure instead of zero and folds sources without data', async () => {
    const rpc = rpcWith();
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    expect(await screen.findByRole('tab', { name: '额度', selected: true })).toBeTruthy();
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Zeta 官方')).toBeTruthy();
    expect(within(table).getByText('已用 62%')).toBeTruthy();
    expect(within(table).getByText('查询失败：服务商拒绝了额度查询')).toBeTruthy();
    expect(within(table).queryByText('已用 0%')).toBeNull();
    expect(within(table).getByText('另有 2 个来源无额度数据')).toBeTruthy();
    expect(rpc.call.mock.calls.filter(call => call[1] === 'vsp-providers.consoleV3Read')).toHaveLength(1);
  });

  it('opens the source detail with the failure reason and closes it', async () => {
    render(<StatusBoard rpc={rpcWith()} t={t} navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '查看 Broken 网关 详情' }));
    const panel = await screen.findByRole('complementary', { name: 'Broken 网关' });
    expect(within(panel).getByText('服务商拒绝了额度查询')).toBeTruthy();
    expect(within(panel).getByText('未知 · 由网关分配')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('switches to cards and keeps the view choice', async () => {
    render(<StatusBoard rpc={rpcWith()} t={t} navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: '卡片' }));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getAllByText('Zeta 官方').length).toBeGreaterThan(0);
    expect(sessionStorage.getItem('vsp-providers.status.quota-view.v1')).toContain('cards');
  });

  it('explains a disabled success-rate board instead of showing zeros', async () => {
    render(<StatusBoard rpc={rpcWith()} t={t} navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: '成功率' }));
    expect(await screen.findByText(statusZh.boardDisabled)).toBeTruthy();
    expect(screen.queryByText('0%')).toBeNull();
  });

  it('renders success rows from sourceHealth.read with active counts and low-sample rates uncolored', async () => {
    const totals = (rate: number | undefined, started: number, low = false) => ({ startedCount: started, successCount: 0, failureCount: 0, cancelledCount: 0, inFlightCount: 0, unknownCount: 0, knownOutcomeCount: started, lowSample: low, latencySampleCount: 0, ...(rate === undefined ? {} : { successRate: rate }), bucketStart: 0, bucketEnd: 1, complete: true });
    const rpc = rpcWith((method, payload) => method === 'sourceHealth.read' ? { ok: true, value: { ok: true, asOf: NOW, windowStart: 0, windowEnd: 1, coverage: { state: 'observed' },
      rows: [{ sourceId: 'zeta', canonicalModelId: 'new-model', ...totals((payload as { window: string }).window === '1h' ? 0.5 : 0.8, 40) }, { sourceId: 'alpha', canonicalModelId: 'old-model', ...totals(1, 3, true) }],
      buckets: Array.from({ length: 24 }, (_, i) => ({ ...totals(undefined, 0), bucketStart: NOW + i * 3_600_000, bucketEnd: NOW + (i + 1) * 3_600_000 })),
      active: [{ sourceId: 'zeta', canonicalModelId: 'new-model', plannedCount: 0, queuedCount: 2, admittedCount: 0, dispatchedCount: 1 }], activeCoverage: 'observed' } } : undefined);
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: '成功率' }));
    const row = await screen.findByRole('row', { name: '查看 Zeta 官方 · New Model 详情' });
    expect(within(row).getByText('50%')).toBeTruthy();
    expect(within(row).getByText('排队中 2')).toBeTruthy();
    const low = screen.getByRole('row', { name: '查看 Alpha 中转 · Old Model 详情' });
    expect(low.querySelector('[data-tone="none"]')).not.toBeNull();
    expect(screen.getByText(statusZh.successScope)).toBeTruthy();
  });

  it('discloses unconfigured reasons and opens the grouped relay with the card source id', async () => {
    const first = card('relay-1', { configured: true, sourceId: 'exact-relay', sourceName: 'Relay', name: 'First key', accountId: 'acct-1', readings: windows(72, 34) });
    const second = card('relay-2', { configured: true, sourceId: 'exact-relay', sourceName: 'Relay', name: 'Second key', accountId: 'acct-2', state: 'unavailable', failure: 'forbidden' });
    const reasons = ['source-disabled', 'connector-disabled', 'no-credential', 'pairing-pending'] as const;
    const unconfigured = reasons.map(reason => card(reason, { configured: false, configuredReason: reason }));
    const rpc = rpcWith(method => {
      if (method === 'vsp-providers.consoleV3Read') return { ok: true, value: { ok: true, value: { ...consoleView(), sources: [source('relay', 'Alias', 'relay', [first, second, ...unconfigured], { sourceId: 'routing-alias' })] } } };
      if (method === 'vsp-providers.quotaCards') return { ok: true, value: { cards: [first, second, ...unconfigured], quotaRevision: 1, now: NOW } };
      return undefined;
    });
    render(<StatusBoard rpc={rpc} t={t} />);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('button', { name: '查看 Relay 详情' })).toHaveLength(1);
    fireEvent.click(within(table).getByRole('button', { name: '展开 Relay 额度' }));
    expect(within(table).getByText('First key')).toBeTruthy();
    expect(within(table).getByText('Second key')).toBeTruthy();
    expect(within(table).getByText(statusZh.fail_forbidden)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '显示未配置来源（4）' }));
    for (const reason of [statusZh.quotaSourceDisabled, statusZh.quotaConnectorDisabled, statusZh.quotaNoCredential, statusZh.quotaPairingPending]) expect(screen.getByText(reason)).toBeTruthy();
    fireEvent.click(within(table).getByRole('button', { name: '查看 Relay 详情' }));
    expect(await screen.findByRole('complementary', { name: 'Relay' })).toBeTruthy();
    expect(rpc.call.mock.calls.filter(([, method]) => method === 'status.sources.accounts.read')).toEqual([['/api', 'status.sources.accounts.read', { sourceId: 'exact-relay' }]]);
  });

  it('loads attempts by cursor, resets an expired page and opens separate route rows', async () => {
    const attempt = (id: string, outcome: SourceHealthAttempt['outcome'], offset = 0) => ({ attemptId: id, logicalRequestId: id, sessionId: 'session', at: NOW + offset, phases: {}, outcome });
    const health = { sourceId: 'zeta', canonicalModelId: 'new-model', startedCount: 3, successRate: 0.5 };
    let initial = true;
    const rpc = rpcWith((method, payload) => {
      if (method === 'sourceHealth.read') return { ok: true, value: { ok: true, rows: [health], coverage: { state: 'observed' } } };
      if (method !== 'sourceHealth.attempts') return undefined;
      const { cursor } = payload as { cursor?: string };
      if (cursor === 'expired') return { ok: true, value: { ok: false, code: 'SOURCE_HEALTH_STALE_CURSOR' } };
      if (cursor === 'next') return { ok: true, value: { ok: true, rows: [attempt('past', 'error', -60_000)], coverage: 'partial', nextCursor: 'expired' } };
      if (initial) {
        initial = false;
        return { ok: true, value: { ok: true, coverage: 'observed', nextCursor: 'next', rows: [attempt('ok', 'success')] } };
      }
      return { ok: true, value: { ok: true, coverage: 'lagging', rows: [{ ...attempt('cancel', 'cancelled'), configured: { provider: 'intended', model: 'claude' }, prepared: { provider: 'ready', model: 'claude', reasoningEffort: 'high' } }] } };
    });
    render(<StatusBoard rpc={rpc} t={t} />);
    fireEvent.click(await screen.findByRole('tab', { name: '成功率' }));
    fireEvent.click(await screen.findByRole('row', { name: '查看 Zeta 官方 · New Model 详情' }));
    const recent = await screen.findByRole('complementary', { name: '最近请求' });
    expect(await within(recent).findByRole('button', { name: /请求 · 成功/ })).toBeTruthy();
    fireEvent.click(within(recent).getByRole('button', { name: '加载更多' }));
    expect(await within(recent).findByRole('button', { name: /请求 · 失败/ })).toBeTruthy();
    expect(within(recent).getByText('数据可能不完整')).toBeTruthy();
    expect(within(recent).getByRole('button', { name: /请求 · 成功/ })).toBeTruthy();
    fireEvent.click(within(recent).getByRole('button', { name: '加载更多' }));
    fireEvent.click(await within(recent).findByRole('button', { name: /请求 · 已取消/ }));
    const detail = await screen.findByRole('complementary', { name: '请求详情' });
    expect(within(detail).getAllByRole('term').map(node => node.textContent)).toEqual(['配置', '准备', '已派发', '实际']);
    expect(within(detail).getAllByRole('definition').map(node => node.textContent)).toEqual(['Intended · Claude', 'Ready · Claude · high', '—', '—']);
    fireEvent.click(within(detail).getByRole('button', { name: '返回最近请求' }));
    expect(within(recent).getByText('数据可能不完整')).toBeTruthy();
    expect(within(recent).queryByRole('button', { name: /请求 · (成功|失败)/ })).toBeNull();
    expect(within(recent).queryByRole('button', { name: '加载更多' })).toBeNull();
    const base = { sourceId: 'zeta', canonicalModelId: 'new-model', window: '24h' };
    expect(rpc.call.mock.calls.filter(([, method]) => method === 'sourceHealth.attempts').map(([, , payload]) => payload)).toEqual([base, { ...base, cursor: 'next' }, { ...base, cursor: 'expired' }, base]);
  });

  it('lists models by release date and opens a detail with the current source', async () => {
    render(<StatusBoard rpc={rpcWith()} t={t} navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: '模型' }));
    const rows = await screen.findAllByRole('row', { name: /^查看 / });
    expect(rows.map(row => row.getAttribute('aria-label'))).toEqual(['查看 New Model 详情', '查看 Old Model 详情', '查看 Aaa No Date 详情']);
    expect(within(rows[2]!).getByText('日期未知')).toBeTruthy();
    fireEvent.click(rows[0]!);
    expect(within(await screen.findByRole('complementary')).getByText('Zeta 官方', { selector: '.vst-chip' })).toBeTruthy();
  });

  it('groups one model served by several sources into one success row with per-source rows underneath', async () => {
    const totals = (success: number, failure: number, latency?: number) => ({ startedCount: success + failure, successCount: success, failureCount: failure, cancelledCount: 0, inFlightCount: 0, unknownCount: 0, knownOutcomeCount: success + failure, lowSample: false, latencySampleCount: 1, successRate: success / (success + failure), ...(latency === undefined ? {} : { latencyMsP50: latency }), bucketStart: 0, bucketEnd: 1, complete: true });
    const rpc = rpcWith(method => method === 'sourceHealth.read' ? { ok: true, value: { ok: true, asOf: NOW, windowStart: 0, windowEnd: 1, coverage: { state: 'observed' },
      rows: [{ sourceId: 'zeta', canonicalModelId: 'new-model', ...totals(90, 10, 2000) }, { sourceId: 'alpha', canonicalModelId: 'new-model', ...totals(30, 0, 4000) }, { sourceId: 'zeta', canonicalModelId: 'old-model', ...totals(50, 0, 1000) }],
      buckets: [], active: [], activeCoverage: 'observed' } } : undefined);
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: '成功率' }));
    // Every source × model channel is visible without a click; the group can still collapse.
    const group = await screen.findByRole('row', { name: '收起 New Model 的来源' });
    expect(within(group).getByText('2 个来源')).toBeTruthy();
    expect(within(group).getAllByText('92.3%').length).toBe(2);
    const source = screen.getByRole('row', { name: '查看 Alpha 中转 · New Model 详情' });
    expect(within(source).getAllByText('100%').length).toBe(2);
    const single = screen.getByRole('row', { name: '查看 Zeta 官方 · Old Model 详情' });
    expect(within(single).getByText('Zeta 官方')).toBeTruthy();
    fireEvent.click(group);
    expect(screen.queryByRole('row', { name: '查看 Alpha 中转 · New Model 详情' })).toBeNull();
    expect(screen.getByRole('row', { name: '展开 New Model 的来源' })).toBeTruthy();
  });

  it('reads source health once on entry so the success tab opens without waiting, and reuses it on the next visit', async () => {
    const health = { ok: true, value: { ok: true, asOf: NOW, windowStart: 0, windowEnd: 1, coverage: { state: 'observed' }, rows: [], buckets: [], active: [], activeCoverage: 'observed' } };
    const rpc = rpcWith(method => method === 'sourceHealth.read' ? health : undefined);
    const first = render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    await screen.findByRole('table');
    await waitFor(() => expect(rpc.call.mock.calls.filter(call => call[1] === 'sourceHealth.read')).toHaveLength(2));
    fireEvent.click(screen.getByRole('tab', { name: '成功率' }));
    expect(await screen.findByText(statusZh.emptySuccess)).toBeTruthy();
    expect(rpc.call.mock.calls.filter(call => call[1] === 'sourceHealth.read')).toHaveLength(2);
    first.unmount();
    const slow = rpcWith(method => method === 'sourceHealth.read' ? new Promise(() => {}) : undefined);
    render(<StatusBoard rpc={slow} t={t} navigate={() => {}} />);
    expect(await screen.findByText(statusZh.emptySuccess)).toBeTruthy();
  });

  it('falls back to one lifecycle GET without the maintenance service and hides the menu entry', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ state: 'draining', total: 9, safe: 7, revision: 3, hostEpoch: 'e', frozen: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    render(<StatusBoard rpc={rpcWith()} t={t} navigate={() => {}} />);
    expect(await screen.findByText('维护挂起中 · 已就绪 7/9 个会话')).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    expect(await screen.findByRole('menuitem', { name: '去设置修改模型与来源' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '维护挂起…' })).toBeNull();
  });

  it('reads maintenance status from the settings service and opens its flow from the menu', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', fetcher);
    let snapshot: unknown = { state: 'ready', value: { state: 'ready', total: 4, safe: 4, revision: 1, hostEpoch: 'e', frozen: true } };
    const listeners = new Set<() => void>();
    const service = { open: vi.fn(), status: { getSnapshot: () => snapshot, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } } };
    render(<StatusBoard rpc={rpcWith()} t={t} navigate={() => {}} maintenance={() => service} />);
    expect(await screen.findByText(/维护挂起已就绪 · 4\/4/)).toBeTruthy();
    act(() => { snapshot = { value: { state: 'idle', total: 0, safe: 0, revision: 2, hostEpoch: 'e', frozen: false } }; for (const listener of listeners) listener(); });
    expect(screen.queryByText(/维护挂起已就绪/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '维护挂起…' }));
    expect(service.open).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports a failed console read with details and no demo rows', async () => {
    render(<StatusBoard rpc={rpcWith(method => method === 'vsp-providers.consoleV3Read' ? { ok: false, error: { code: 'unknownMethod' } } : undefined)} t={t} navigate={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain(statusZh.readFailed);
    expect(screen.queryByRole('table')).toBeNull();
  });
});

describe('catalog operations', () => {
  const catalog = (revision: string, discovery = 'none') => ({ ok: true, value: { ok: true, revision, sourceId: 'zeta', discoveryCapability: discovery, suppression: [],
    rows: [{ implementationId: '["p","m1"]', providerId: 'p', wireModelId: 'm1', displayName: 'Model One', origin: 'configured', suppressed: false, enabled: true }] } });
  const preview = (base: string) => ({ ok: true, value: { ok: true, previewId: `pv-${base}`, baseRevision: base, expiresAt: NOW + 300_000,
    changes: { add: [], update: [], remove: [{ implementationId: '["p","m1"]', providerId: 'p', wireModelId: 'm1', origin: 'manual', suppressed: false, enabled: true }], unchangedCount: 0 }, recommendationChanges: [], warnings: [] } });

  it('disables pulling when the source has no discovery adapter and explains why', async () => {
    const rpc = rpcWith(method => method === 'settings.models.catalog.read' ? catalog('r1') : undefined);
    render(<CatalogOperations rpc={rpc} t={t} sources={[{ id: 'zeta', name: 'Zeta 官方' }]} sourceId="zeta" />);
    const pull = await screen.findByRole('button', { name: '从来源拉取列表' });
    await waitFor(() => expect((pull as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getAllByText(statusZh.discoveryUnsupported).length).toBeGreaterThan(0);
  });

  it('re-reads and re-previews after an expired preview, and never resends a failed apply', async () => {
    let reads = 0, applies = 0;
    const rpc = rpcWith((method, payload) => {
      if (method === 'settings.models.catalog.read') { reads++; return catalog(reads === 1 ? 'r1' : 'r2'); }
      if (method === 'settings.models.catalog.preview') return (payload as { expectedRevision: string }).expectedRevision === 'r1' ? { ok: true, value: { ok: false, code: 'CATALOG_REVISION_CONFLICT' } } : preview('r2');
      if (method === 'settings.models.catalog.apply') { applies++; return { ok: true, value: { ok: false, code: 'CATALOG_WRITE_FAILED' } }; }
      return undefined;
    });
    render(<CatalogOperations rpc={rpc} t={t} sources={[{ id: 'zeta', name: 'Zeta 官方' }]} sourceId="zeta" />);
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: '检查新版本' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(statusZh.contentChanged)).toBeTruthy();
    expect(within(dialog).getByText('将删除或隐藏 1 个')).toBeTruthy();
    expect(within(dialog).getByText('手动')).toBeTruthy();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '应用' })); });
    await waitFor(() => expect(within(dialog).getByText(statusZh.applyUnknown)).toBeTruthy());
    expect(applies).toBe(1);
    expect(reads).toBe(3);
  });
});

it('does not flash the static Argon effort example in Settings before accounts resolve', async () => {
  const text = (key: string) => key;
  const rpc = { call: async (_channel: string, method: string) => method === 'vsp-providers.status' ? { ok: true, value: [] } : { ok: false } };
  const { container } = render(<Accounts rpc={rpc} t={text as never} />);
  expect(container.querySelector('[aria-label="effortPreview"]')).toBeNull();
  expect(container.textContent).not.toMatch(/gemini-4-argon/);
  await act(async () => {});
});

describe('0.2.13 SWR cache, cold-start loading, and CPA gateway UX', () => {
  it('shows subtle loading instead of flashing 服务商未返回额度 while initial SWR fetch is in flight', async () => {
    const coldCard = card('cpa-1', {
      configured: true,
      sourceId: 'cpa-claude',
      provider: 'cpa-claude',
      sourceName: 'CPA · Claude',
      accountId: 'cpa1',
      state: 'unavailable',
      readings: { accountId: 'cpa1', scope: 'account', billingKind: 'subscription', windows: [], balances: [], failures: [] },
    });
    const warmCard = { ...coldCard, state: 'ready' as const, checkedAt: NOW, readings: { ...windows(28, 44), accountId: 'cpa1' } };
    let warm = false;
    const rpc = rpcWith(method => {
      if (method === 'vsp-providers.consoleV3Read') {
        return { ok: true, value: { ok: true, value: { ...consoleView(), sources: [source('cpa-claude', 'CPA · Claude', 'pool', [coldCard], { sourceKind: 'gateway' })] } } };
      }
      if (method === 'vsp-providers.quotaCards' || method === 'vsp-providers.refreshQuota') {
        return { ok: true, value: { revision: 1, quotaRevision: warm ? 2 : 1, preferences: {}, cards: [warm ? warmCard : coldCard], now: NOW, refreshing: !warm } };
      }
      return undefined;
    });
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('正在加载')).toBeTruthy();
    expect(within(table).queryByText(/服务商未返回额度/)).toBeNull();
    expect(within(table).queryByText(/查询失败/)).toBeNull();
    // 1-account CPA gateway must not render an expand chevron!
    expect(within(table).queryByRole('button', { name: /展开 CPA · Claude 额度/ })).toBeNull();

    warm = true;
    expect(await within(table).findByText('已用 28%', {}, { timeout: 3000 })).toBeTruthy();
  });

  it('reuses 30s module SWR caches with 0 RPCs on remount and visibilitychange, and retains table on refresh failure', async () => {
    let fail = false;
    const hourly: Array<[number, number, number]> = Array.from({ length: 24 }, (_, i) => (i === 23 ? [10, 9, 1] : [0, 0, 0]));
    const healthView = {
      ok: true, asOf: NOW, windowStart: 0, windowEnd: 1, coverage: { state: 'observed' },
      rows: [{ sourceId: 'zeta', canonicalModelId: 'new-model', startedCount: 10, successCount: 9, failureCount: 1, cancelledCount: 0, inFlightCount: 0, unknownCount: 0, knownOutcomeCount: 10, lowSample: true, latencySampleCount: 1, successRate: 0.9, bucketStart: 0, bucketEnd: 1, complete: true, hourly }],
      buckets: Array.from({ length: 24 }, (_, i) => ({ startedCount: 0, successCount: 0, failureCount: 0, cancelledCount: 0, inFlightCount: 0, unknownCount: 0, knownOutcomeCount: 0, lowSample: false, latencySampleCount: 0, bucketStart: i * 3_600_000, bucketEnd: (i + 1) * 3_600_000, complete: i < 23 })),
      active: [], activeCoverage: 'observed',
    };
    const rpc = rpcWith(method => {
      if (fail) return { ok: false, error: { code: 'TRANSPORT_DOWN' } };
      if (method === 'sourceHealth.read') return { ok: true, value: healthView };
      if (method === 'sourceHealth.attempts') return { ok: true, value: { ok: true, coverage: 'observed', rows: [{ attemptId: 'a1', logicalRequestId: 'l1', sessionId: 's1', at: NOW, phases: {}, outcome: 'success', actual: { provider: 'cpa-claude', model: 'cpa3/claude-sonnet-5-5', reasoningEffort: 'high' } }] } };
      return undefined;
    });

    const first = render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    await screen.findByRole('table');
    await waitFor(() => expect(rpc.call.mock.calls.filter(c => c[1] === 'sourceHealth.read')).toHaveLength(2));
    const countAfterFirstMount = rpc.call.mock.calls.length;

    // Remount with same rpc + fire visibilitychange within 30s -> 0 new RPCs!
    first.unmount();
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    await screen.findByRole('table');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(rpc.call.mock.calls.length).toBe(countAfterFirstMount);

    // ChannelSummary reuses row.day.hourly without firing an extra sourceHealth.read RPC, and attempts format display names.
    fireEvent.click(screen.getByRole('tab', { name: '成功率' }));
    fireEvent.click(await screen.findByRole('row', { name: '查看 Zeta 官方 · New Model 详情' }));
    const summaryPanel = await screen.findByRole('complementary', { name: '最近请求' });
    expect(rpc.call.mock.calls.filter(c => c[1] === 'sourceHealth.read')).toHaveLength(2);
    fireEvent.click(await within(summaryPanel).findByRole('button', { name: /请求 · 成功/ }));
    const attemptDetail = await screen.findByRole('complementary', { name: '请求详情' });
    expect(within(attemptDetail).getByText('CPA · Claude · CPA 3 · Claude Sonnet 5.5 · high')).toBeTruthy();

    // Background refresh failure retains the table and renders inline warning!
    fail = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect((await screen.findAllByText(statusZh.readFailedSection)).length).toBeGreaterThan(0);
    expect(screen.getByRole('row', { name: '查看 Zeta 官方 · New Model 详情' })).toBeTruthy();
  });

  it('classifies canonical CPA gateways while leaving an unconfigured relay under its own source', () => {
    const codexCard = card('codex-1', {
      configured: true, sourceId: 'cpa-codex', provider: 'cpa-codex', sourceName: 'cpa-codex',
      accountId: 'codex-acct', readings: windows(15, 25),
    });
    const claudeCard = card('claude-1', {
      configured: true, sourceId: 'cpa-claude', provider: 'cpa-claude', sourceName: 'cpa-claude',
      accountId: 'claude-acct', readings: windows(10, 20),
    });
    const unconf = card('unconf-codex', { configured: false, configuredReason: 'no-credential', sourceId: 'example-codex-gateway', provider: 'example-codex-gateway', sourceName: 'example-codex-gateway' });
    const sources = [
      source('cpa-codex', 'cpa-codex', 'relay', [codexCard]),
      source('example-codex-gateway', 'Fixture Codex Relay', 'relay', [unconf]),
      source('cpa-claude', 'cpa-claude', 'official', [claudeCard]),
    ] as ConsoleSourceView[];
    const built = buildStatusQuotaRows(sources, undefined, []);
    const codexRow = built.rows.find(r => r.id === 'cpa-codex:b-codex-1')!;
    expect(codexRow).toMatchObject({ kind: 'gateway', cpa: true, vendor: 'gpt', cpaSection: 'cpaCodex' });
    expect(built.unconfigured[0]?.id).toBe('source:example-codex-gateway');
    expect(arrangeQuotaCards(built.rows, 'name', { pinned: [], order: [] }, 'zh-CN').map(r => r.id)).toEqual(['cpa-claude:b-claude-1', 'cpa-codex:b-codex-1']);
  });

  it('drops post-reset 83% readings in StatusBoard when quota store ages past resetAt offline', async () => {
    const resetAt = NOW + 60_000;
    const postResetCard = card('cpa-1', {
      configured: true, sourceId: 'cpa-claude', accountId: 'cpa-1', provider: 'claude-cpa', sourceName: 'CPA · Claude',
      checkedAt: NOW, state: 'ready',
      metrics: [{
        id: 'm5', connectorId: 'c', bindingId: 'b-cpa-1', metricId: 'fiveHour', scope: { kind: 'account' },
        sourceKind: 'upstream-subscription', updatedAt: NOW, fetchedAt: NOW, stale: false, provenance: 'reported',
        kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: 17, usedPercent: 83,
        window: { id: 'fiveHour', label: '5h', startAt: NOW - 17_940_000, endAt: resetAt },
        resetAt, freshUntil: resetAt, staleUntil: resetAt,
      }],
      readings: {
        accountId: 'cpa-1', scope: 'account', billingKind: 'subscription',
        windows: [{ id: 'fiveHour', label: '5h', percent: 83, resetAt, durationSeconds: 18_000, state: 'ready', unit: { unit: 'percent' } }],
        balances: [], failures: [],
      },
    });
    const baseNow = Date.now();
    let fakeNow = baseNow;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const { writeViewCache } = await import('../src/client/view-cache.js');
    // Seed cached quota-cards saved before reset, then advance clock past reset while offline.
    writeViewCache('quota-cards', { revision: 1, quotaRevision: 1, preferences: {}, cards: [postResetCard], now: NOW }, baseNow);
    fakeNow = baseNow + 120_000;

    const rpc = rpcWith(method => {
      if (method === 'vsp-providers.consoleV3Read') {
        return { ok: true, value: { ok: true, value: { ...consoleView(), sources: [source('cpa-claude', 'CPA · Claude', 'pool', [postResetCard], { sourceKind: 'gateway' })] } } };
      }
      if (method === 'vsp-providers.quotaCards') return { ok: false, error: { code: 'network' } };
      return undefined;
    });
    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    expect(await screen.findByText('CPA · Claude')).toBeTruthy();
    expect(screen.queryByText('已用 83%')).toBeNull();
  });

  it('navigates More -> Settings and read-failure Go to Settings to #/settings/models and honors #models/source:<id>', async () => {
    const navigate = vi.fn();
    render(<StatusBoard rpc={rpcWith(method => method === 'vsp-providers.consoleV3Read' ? { ok: false, error: { code: 'unknownMethod' } } : undefined)} t={t} navigate={navigate} />);
    fireEvent.click(await screen.findByRole('button', { name: statusZh.goSettings }));
    expect(navigate).toHaveBeenLastCalledWith('#/settings/models');
    cleanup();

    navigate.mockClear();
    sessionStorage.setItem('vsp-providers.status.tab.v1', 'quota');
    window.location.hash = '#models/source:alpha';
    const catalogCalls: string[] = [];
    const rpc = rpcWith((method, payload) => {
      if (method === 'settings.models.catalog.read') {
        const sourceId = (payload as { sourceId: string }).sourceId;
        catalogCalls.push(sourceId);
        return { ok: true, value: { ok: true, revision: 'r1', sourceId, discoveryCapability: 'none', suppression: [], rows: [] } };
      }
      return undefined;
    });
    render(<StatusBoard rpc={rpc} t={t} navigate={navigate} />);
    await waitFor(() => { expect(catalogCalls).toContain('alpha'); });

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: statusZh.menuSettings }));
    expect(navigate).toHaveBeenLastCalledWith('#/settings/models');

    fireEvent.click(screen.getByRole('tab', { name: statusZh.tabQuota }));
    window.location.hash = '#models/source:zeta';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => { expect(catalogCalls).toContain('zeta'); });
  });

  it('reloads console view on an already-mounted StatusBoard for #models/source:<id> hashchange and STATUS_REFRESH_EVENT', async () => {
    const { STATUS_REFRESH_EVENT } = await import('../src/client/status-board/status-board.js');
    let consoleReads = 0;
    let includeMockRelay = false;
    const rpc = rpcWith((method, payload) => {
      if (method === 'vsp-providers.consoleV3Read') {
        consoleReads++;
        const base = consoleView();
        if (includeMockRelay) {
          base.sources.push(source('mock-relay', 'Mock Relay', 'custom' as never, []));
          base.models.push({
            id: 'local/mock-relay/mock-gpt-main',
            name: 'mock-gpt-main',
            vendor: 'mock-relay',
            family: 'local/mock-relay',
            implementations: { 'mock-relay': { provider: 'mock-relay', model: 'mock-gpt-main' } },
            releaseDate: null,
            currentSources: [],
            sources: [{ id: 'mock-relay', available: true, enabled: true, inPolicy: true }],
            efforts: [],
          });
        }
        return { ok: true, value: { ok: true, value: base } };
      }
      if (method === 'settings.models.catalog.read') {
        const sourceId = (payload as { sourceId: string }).sourceId;
        return {
          ok: true,
          value: {
            ok: true,
            revision: 'r2',
            sourceId,
            discoveryCapability: 'readonly',
            suppression: [],
            rows: sourceId === 'mock-relay'
              ? [{ providerId: 'mock-relay', wireModelId: 'mock-gpt-main', displayName: 'Mock GPT Main', origin: 'configured', suppressed: false, implementationId: '["mock-relay","mock-gpt-main"]', sourceId: 'mock-relay', enabled: true, releaseDate: null }]
              : [],
          },
        };
      }
      return undefined;
    });

    render(<StatusBoard rpc={rpc} t={t} navigate={() => {}} />);
    await waitFor(() => { expect(consoleReads).toBe(1); });

    includeMockRelay = true;
    window.location.hash = '#models/source:mock-relay';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => { expect(consoleReads).toBeGreaterThanOrEqual(2); });
    expect(await screen.findByText('mock-gpt-main')).toBeTruthy();
    expect((await screen.findAllByText(/Mock Relay/)).length).toBeGreaterThan(0);

    const beforeEvent = consoleReads;
    window.dispatchEvent(new Event(STATUS_REFRESH_EVENT));
    await waitFor(() => { expect(consoleReads).toBeGreaterThan(beforeEvent); });
  });
});
