// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuotaTab } from '../src/client/settings-models/QuotaTab.js';
import { SubagentTab, type SectionsEdit } from '../src/client/settings-models/SubagentTab.js';
import { modelsEn, type ModelsKey } from '../src/client/settings-models/locales.js';
import { networkApplied, writeNetwork, type ModelsRpc, type NetworkView, type SettingsRemote } from '../src/client/settings-models/rpc.js';
import type { ConsoleV3View } from '../src/console-v3-contract.js';

const t = (key: ModelsKey) => modelsEn[key];
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function rpcWith(value: unknown): ModelsRpc {
  return { call: vi.fn(async () => ({ ok: true, value })) };
}

describe('Settings › Models › Quota', () => {
  it('shows a failed card as failed and a missing reading as unknown, never as zero', async () => {
    const rpc = rpcWith({ cards: [
      { id: 'a', bindingId: 'a', provider: 'p', sourceName: 'Gateway', name: 'Codex A', hidden: false, notificationsEnabled: false, state: 'unavailable', metrics: [], unbounded: [],
        readings: { scope: 'account', billingKind: 'subscription', windows: [], balances: [], failures: [{ reason: 'unsupported' }] } },
      { id: 'b', bindingId: 'b', provider: 'p', sourceName: 'Gateway', name: 'Codex B', hidden: false, notificationsEnabled: false, state: 'ready', metrics: [], unbounded: [],
        readings: { scope: 'account', billingKind: 'subscription', windows: [{ id: 'w5', label: '5h', state: 'ready', percent: 40 }, { id: 'w7', label: '7d', state: 'unavailable' }], balances: [], failures: [] } },
      { id: 'c', bindingId: 'c', provider: 'p', sourceName: 'Hidden', name: 'Hidden', hidden: true, notificationsEnabled: false, state: 'ready', metrics: [], unbounded: [] },
    ] });
    render(<QuotaTab rpc={rpc} t={t} openStatus={() => {}} />);
    await waitFor(() => { expect(screen.getByText('Codex A')).toBeTruthy(); });
    expect(screen.getAllByText(modelsEn['quota.failure.unsupported']).length).toBeGreaterThan(0);
    expect(screen.queryByText(modelsEn['badge.quotaFailed'])).toBeNull();
    expect(screen.getByText('Used 40%')).toBeTruthy();
    expect(screen.getByText(modelsEn['quota.unknown'])).toBeTruthy();
    expect(screen.queryByText('Used 0%')).toBeNull();
    expect(screen.queryByText('Hidden')).toBeNull();
  });
});

const tierRoute = { model: 'm2', effort: null };
const reviewer = { label: 'Reviewer', access: 'read', description: '', defaultTier: 'standard',
  tiers: { fast: tierRoute, standard: tierRoute, hard: tierRoute }, onAllSourcesDown: { mode: 'stop' } } as const;
const tierView = { ...tierRoute, recommendedModelId: 'm1', sourceIds: [], issues: ['modelUnavailable'] };
const raw = {
  version: 3, revision: 'r1',
  config: {
    modelRouting: { version: 1, models: {}, sources: {}, families: {}, overrides: {}, subagentPool: { models: ['m1'] }, display: { hiddenCards: [] } },
    expertRouting: { version: 4, roles: { reviewer }, positionDefaults: { manager: { mode: 'inheritParent' } } },
  },
  models: [
    { id: 'm1', name: 'Model One', vendor: 'v', family: 'f', implementations: { s1: { provider: 'p1', model: 'm1', execution: 'native' } }, sources: ['s1'], effectiveSources: ['s1'], efforts: [], usedBy: [], currentSources: [], policy: { steps: [], returnAfterMinutes: null },
      inherited: false, available: true, replacementState: 'active', canRestore: false, descriptionSource: 'none', canRestoreDefault: false, releaseDate: null },
    { id: 'm2', name: 'Model Two', vendor: 'v', family: 'f', implementations: {}, sources: [], effectiveSources: [], efforts: ['low', 'high'], usedBy: [], currentSources: [], policy: { steps: [], returnAfterMinutes: null },
      inherited: false, available: true, replacementState: 'replaced', replacedByModelId: 'm1', canRestore: true, description: 'Reviewer', descriptionSource: 'inherited', descriptionInheritedFromModelId: 'm1', canRestoreDefault: false, releaseDate: null },
  ],
  sources: [], quotaDisplay: { preferences: [], windows: {}, accounts: {} },
  roles: [{ id: 'reviewer', ...reviewer, ...tierView, roleInheritedFromModelId: 'm2', preset: 'subagent-readonly', currentSources: [],
    tierViews: { fast: tierView, standard: tierView, hard: tierView } }],
  pool: { models: ['m1'], expanded: [] }, migration: [],
  capabilities: { triggers: [], nativeMultiAccount: false, scriptScheduling: false, readonlyExternal: 'trust-instructions' },
};
// The fixture is a plain JSON view as the Host sends it.
const view: ConsoleV3View = JSON.parse(JSON.stringify(raw));

describe('Settings › Models › Quota grouping (COMMON 22)', () => {
  it('shows only configured cards, groups by the card sourceId, and keeps cards without the field', async () => {
    const card = (id: string, extra: Record<string, unknown>) => ({ id, bindingId: id, provider: 'p', sourceName: `Name ${id}`, name: `Card ${id}`, hidden: false, notificationsEnabled: false, state: 'ready', metrics: [], unbounded: [], ...extra });
    const rpc = rpcWith({ cards: [
      card('official', { sourceId: 'anthropic', accountId: 'a1', configured: true }),
      card('cpa', { sourceId: 'claude-cpa', accountId: 'c1', configured: true }),
      card('cpa2', { sourceId: 'claude-cpa', accountId: 'c2', configured: true }),
      card('missing-cred', { sourceId: 'claude-cpa', accountId: 'c3', configured: false, configuredReason: 'no-credential' }),
      card('legacy', {}),
    ] });
    render(<QuotaTab rpc={rpc} t={t} openStatus={() => {}} />);
    await waitFor(() => { expect(screen.getByText('Card official')).toBeTruthy(); });
    expect(screen.getByText('Card cpa')).toBeTruthy();
    expect(screen.getByText('Card cpa2')).toBeTruthy();
    expect(screen.queryByText('Card missing-cred')).toBeNull();
    expect(screen.getByText('Card legacy')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent)).toEqual(['Name official', 'Name cpa', 'Name legacy']);
  });
});

describe('Settings › Models › Subagents', () => {
  it('admits models without a description and edits the pool, replacement, and role through the single writer', async () => {
    const edit = vi.fn<SectionsEdit>(async () => {});
    const sections = { modelRouting: view.config.modelRouting, expertRouting: view.config.expertRouting };
    render(<SubagentTab view={view} t={t} edit={edit} />);
    // The pool is folded below the roles until opened.
    expect(screen.queryByText(modelsEn['sub.noDescription'])).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: modelsEn['sub.poolSection'] }));
    expect(screen.getByText(modelsEn['sub.noDescription'])).toBeTruthy();
    expect(screen.getByText('Description inherited from Model One')).toBeTruthy();
    const standard = within(screen.getByRole('group', { name: `${modelsEn['sub.tier.standard']} · ${modelsEn['sub.defaultTierMark']}` }));
    expect(standard.getByText(modelsEn['sub.issue.modelUnavailable'])).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Model Two available to subagents' }));
    expect(edit.mock.calls[0]![0](sections).modelRouting?.subagentPool.models).toEqual(['m1', 'm2']);
    fireEvent.click(screen.getAllByRole('button', { name: modelsEn['sub.restoreOld'] })[0]!);
    expect(edit.mock.calls[1]![0](sections).modelRouting?.catalog?.replacementOverrides).toEqual({ m2: { disabled: true } });
    fireEvent.click(standard.getByRole('button', { name: modelsEn['sub.backToRecommended'] }));
    expect(edit.mock.calls[2]![0](sections).expertRouting?.roles.reviewer?.tiers).toEqual({
      fast: tierRoute, standard: { model: 'm1', effort: null }, hard: tierRoute,
    });
  });
});

describe('Settings › Models network writer', () => {
  it('bumps the network revision with one CAS mutation and checks the readback', async () => {
    const mutate = vi.fn(async () => ({ ok: true as const, value: { ns: 'hypo-network-transport', revision: 5, value: {} } }));
    const remote: SettingsRemote = { describe: vi.fn(), mutate };
    const network: NetworkView = { revision: 4, state: 'ready', networkRevision: 2, providerNetwork: {}, proxyGroups: [] };
    await writeNetwork(remote, network, 'p1', { mode: 'port', port: 7890, origins: ['https://api.example'] });
    expect(mutate).toHaveBeenCalledWith('hypo-network-transport', [
      { op: 'set', path: ['network', 'revision'], value: 3 },
      { op: 'set', path: ['network', 'providerNetwork', 'p1'], value: { mode: 'group', groupId: 'provider:p1', proxyPort: 7890 } },
      { op: 'set', path: ['network', 'proxyGroups', 'provider:p1'], value: { origins: ['https://api.example'], connectTimeoutMs: 30_000, members: [{ id: 'primary', proxyUrl: 'http://127.0.0.1:7890' }] } },
    ], 4);
    const read: NetworkView = { ...network, providerNetwork: { p1: { configuredNetwork: { mode: 'group', groupId: 'provider:p1', proxyPort: 7890 }, effectiveNetwork: { mode: 'group', groupId: 'provider:p1' } } } };
    expect(networkApplied(read, 'p1', { mode: 'port', port: 7890, origins: ['https://api.example'] })).toBe(true);
    expect(networkApplied(read, 'p1', { mode: 'direct' })).toBe(false);
    const refused: SettingsRemote = { describe: vi.fn(), mutate: vi.fn(async () => ({ ok: false as const, error: { message: 'NETWORK_AUTH_UNSUPPORTED: refused' } })) };
    await expect(writeNetwork(refused, network, 'p1', { mode: 'direct' })).rejects.toMatchObject({ code: 'NETWORK_AUTH_UNSUPPORTED' });
  });
});

describe('Settings › Models single write (H-9)', () => {
  it('writes once when the reply and then the readback are lost, and "Check again" only reads', async () => {
    const { ModelsPage } = await import('../src/client/settings-models/ModelsPage.js');
    const routing = { version: 1, models: {}, sources: { s1: { name: 'Synthetic one', enabled: true } }, families: {}, overrides: {}, subagentPool: { models: [] }, display: { hiddenCards: [] } };
    const page = JSON.parse(JSON.stringify({ ...raw, revision: 'r1', models: [], roles: [], config: { ...raw.config, modelRouting: routing },
      sources: [{ id: 's1', name: 'Synthetic one', enabled: true, cards: [], accounts: [], status: 'ready' }] }));
    let reads = 0;
    let patches = 0;
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string) => {
      if (method === 'settings.models.read') {
        reads += 1;
        if (reads === 1) return { ok: true, value: { ok: true, value: page } };
        throw new Error('socket closed');
      }
      if (method === 'settings.models.patch') { patches += 1; throw new Error('reply lost'); }
      return { ok: true, value: [] };
    }) };
    const settings: SettingsRemote = { describe: vi.fn(async () => ({ ok: true as const, value: { namespaces: [] } })), mutate: vi.fn() };
    render(<ModelsPage rpc={rpc} settings={settings} t={t} openCatalog={() => {}} openStatus={() => {}} />);
    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);
    await waitFor(() => { expect(screen.getByText(modelsEn['error.unconfirmed'])).toBeTruthy(); });
    expect(patches).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['error.recheck'] }));
    await waitFor(() => { expect(reads).toBeGreaterThanOrEqual(3); });
    expect(patches).toBe(1);
  });
});

describe('Settings › Models network inherit with a lost reply (P1)', () => {
  it('shows "not confirmed" and never "saved" when the write reply and the readback both fail', async () => {
    const { ModelsPage } = await import('../src/client/settings-models/ModelsPage.js');
    const routing = { version: 1, models: { m1: { id: 'm1', name: 'Model One', vendor: 'openai', family: 'f', implementations: { s1: { provider: 'p1', model: 'm1', efforts: [] } } } },
      sources: { s1: { name: 'Synthetic one', enabled: true } }, families: {}, overrides: {}, subagentPool: { models: [] }, display: { hiddenCards: [] } };
    const page = JSON.parse(JSON.stringify({ ...raw, revision: 'r1', roles: [], config: { ...raw.config, modelRouting: routing },
      models: [{ ...raw.models[0], id: 'm1', name: 'Model One', implementations: { s1: { provider: 'p1', model: 'm1', efforts: [] } } }],
      sources: [{ id: 's1', name: 'Synthetic one', enabled: true, cards: [], accounts: [], status: 'ready' }] }));
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string) => {
      if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: page } };
      return { ok: true, value: [] };
    }) };
    const networkValue = { state: 'ready', providerNetwork: { p1: { configuredNetwork: { mode: 'direct' }, effectiveNetwork: { mode: 'direct' } } }, proxyGroups: [] };
    let describes = 0;
    const describe = vi.fn(async () => {
      describes += 1;
      if (describes === 1) return { ok: true as const, value: { namespaces: [{ ns: 'hypo-network-transport', revision: 4, value: networkValue }] } };
      throw new Error('socket closed');
    });
    const mutate = vi.fn(async () => { throw new Error('reply lost'); });
    const settings: SettingsRemote = { describe, mutate };

    render(<ModelsPage rpc={rpc} settings={settings} t={t} openCatalog={() => {}} openStatus={() => {}} />);
    fireEvent.click(await screen.findByText('Synthetic one'));
    fireEvent.click(await screen.findByRole('tab', { name: modelsEn['detail.network.inherit'] }));
    await waitFor(() => { expect(screen.getByText(modelsEn['error.unconfirmed'])).toBeTruthy(); });
    expect(mutate).toHaveBeenCalledOnce();
    expect(screen.queryByText(modelsEn.saved)).toBeNull();
    expect(screen.getByRole('button', { name: modelsEn['error.recheck'] })).toBeTruthy();
  });
});

describe('Settings › Models › AccountsSection and neutral quota failures', () => {
  it('queries status.sources.accounts.read using ProviderAccess card.sourceId and skips neutral quota failure badge', async () => {
    const { ModelsPage } = await import('../src/client/settings-models/ModelsPage.js');
    const routing = { version: 1, models: {}, sources: { 'routing-alias': { name: 'CPA · Codex', enabled: true } }, families: {}, overrides: {}, subagentPool: { models: [] }, display: { hiddenCards: [] } };
    const unsupportedCard = { id: 'c1', bindingId: 'b1', sourceId: 'provider-access-cpa', provider: 'cpa-codex', sourceName: 'CPA · Codex', name: 'CPA 1', configured: true, hidden: false, notificationsEnabled: false, state: 'unavailable', failure: 'unsupported', metrics: [], unbounded: [], readings: { scope: 'account', billingKind: 'subscription', windows: [], balances: [], failures: [{ reason: 'unsupported' }] } };
    const page = JSON.parse(JSON.stringify({ ...raw, revision: 'r1', models: [], roles: [], config: { ...raw.config, modelRouting: routing },
      sources: [{ id: 'routing-alias', name: 'CPA · Codex', kind: 'pool', sourceKind: 'gateway', enabled: true, cards: [unsupportedCard], accounts: [], status: 'ready' }] }));
    const seenAccountReads: string[] = [];
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string, payload: unknown) => {
      if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: page } };
      if (method === 'status.sources.accounts.read') {
        const sid = (payload as { sourceId: string }).sourceId;
        seenAccountReads.push(sid);
        return { ok: true, value: { ok: true, sourceId: sid, coverage: 'complete', pinCapability: 'none', accounts: [{ accountId: 'a1', label: 'Account One', membership: 'pool' }], unscopedReadings: [] } };
      }
      return { ok: true, value: [] };
    }) };
    const settings: SettingsRemote = { describe: vi.fn(async () => ({ ok: true as const, value: { namespaces: [] } })), mutate: vi.fn() };
    render(<ModelsPage rpc={rpc} settings={settings} t={t} openCatalog={() => {}} openStatus={() => {}} />);
    const item = await screen.findByText('CPA · Codex');
    expect(screen.queryByText(modelsEn['badge.quotaFailed'])).toBeNull();
    fireEvent.click(item);
    expect(await screen.findByText('Account One')).toBeTruthy();
    expect(seenAccountReads).toEqual(['provider-access-cpa']);
  });

  it('marks merged multi-source gateway coverage partial when 1 of 2 accessSourceIds fails', async () => {
    const { ModelsPage, mergeSourceAccounts } = await import('../src/client/settings-models/ModelsPage.js');
    // Unit check for mergeSourceAccounts across complete, partial, and 1-of-2 failure cases.
    const completeA = { coverage: 'complete' as const, pinCapability: 'none' as const, accounts: [{ accountId: 'a1', label: 'Account One', membership: 'pool' }] };
    const completeB = { coverage: 'complete' as const, pinCapability: 'none' as const, accounts: [{ accountId: 'a2', label: 'Account Two', membership: 'pool' }] };
    expect(mergeSourceAccounts([completeA, undefined])).toMatchObject({ coverage: 'partial', accounts: [completeA.accounts[0]] });
    expect(mergeSourceAccounts([completeA, completeB, undefined])).toMatchObject({ coverage: 'partial', accounts: [completeA.accounts[0], completeB.accounts[0]] });
    expect(mergeSourceAccounts([completeA, { ...completeB, coverage: 'unknown' }])).toMatchObject({ coverage: 'partial' });
    expect(mergeSourceAccounts([completeA, completeB])).toMatchObject({ coverage: 'complete', accounts: [completeA.accounts[0], completeB.accounts[0]] });

    // Renderer check: 1 of 2 accessSourceIds fails -> renders surviving account AND partial coverage hint.
    const routing = { version: 1, models: {}, sources: { 'cpa-gw': { name: 'CPA · Claude', enabled: true } }, families: {}, overrides: {}, subagentPool: { models: [] }, display: { hiddenCards: [] } };
    const cardA = { id: 'c1', bindingId: 'b1', sourceId: 'cpa-source-1', provider: 'claude-cpa', sourceName: 'CPA 1', name: 'CPA 1', configured: true, hidden: false, notificationsEnabled: false, state: 'ready', metrics: [], unbounded: [] };
    const cardB = { id: 'c2', bindingId: 'b2', sourceId: 'cpa-source-2', provider: 'claude-cpa', sourceName: 'CPA 2', name: 'CPA 2', configured: true, hidden: false, notificationsEnabled: false, state: 'ready', metrics: [], unbounded: [] };
    const page = JSON.parse(JSON.stringify({ ...raw, revision: 'r1', models: [], roles: [], config: { ...raw.config, modelRouting: routing },
      sources: [{ id: 'cpa-gw', name: 'CPA · Claude', kind: 'pool', sourceKind: 'gateway', enabled: true, cards: [cardA, cardB], accounts: [], status: 'ready' }] }));
    const seen: string[] = [];
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string, payload: unknown) => {
      if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: page } };
      if (method === 'status.sources.accounts.read') {
        const sid = (payload as { sourceId: string }).sourceId;
        seen.push(sid);
        if (sid === 'cpa-source-2') return { ok: false, error: { code: 'TIMEOUT', message: 'gateway timeout' } };
        return { ok: true, value: { ok: true, sourceId: sid, ...completeA } };
      }
      return { ok: true, value: [] };
    }) };
    const settings: SettingsRemote = { describe: vi.fn(async () => ({ ok: true as const, value: { namespaces: [] } })), mutate: vi.fn() };
    render(<ModelsPage rpc={rpc} settings={settings} t={t} openCatalog={() => {}} openStatus={() => {}} />);
    fireEvent.click(await screen.findByText('CPA · Claude'));
    expect(await screen.findByText('Account One')).toBeTruthy();
    expect(screen.getByText(modelsEn['detail.accountsPartial'])).toBeTruthy();
    expect(seen).toEqual(['cpa-source-1', 'cpa-source-2']);
  });
});

describe('Settings › Models › Quota post-reset ageing (P1-26)', () => {
  it('hides expired 83% readings on offline cached display and never renders percent on unavailable windows', async () => {
    sessionStorage.clear();
    const t0 = Date.now();
    const resetAt = t0 + 60_000;
    const cachedCard = {
      id: 'cpa-1', bindingId: 'b1', sourceId: 'cpa-claude', provider: 'claude-cpa', sourceName: 'CPA · Claude', name: 'CPA 1',
      configured: true, hidden: false, notificationsEnabled: false, checkedAt: t0, state: 'ready' as const,
      metrics: [{
        id: 'm5', connectorId: 'c', bindingId: 'b1', metricId: 'fiveHour', scope: { kind: 'account' as const },
        sourceKind: 'upstream-subscription' as const, updatedAt: t0, fetchedAt: t0, stale: false, provenance: 'reported' as const,
        kind: 'ratio' as const, denomination: { unit: 'percent' as const }, remainingPercent: 17, usedPercent: 83,
        window: { id: 'fiveHour', label: '5h', startAt: t0 - 17_940_000, endAt: resetAt },
        resetAt, freshUntil: resetAt, staleUntil: resetAt,
      }],
      readings: {
        accountId: 'cpa-1', scope: 'account' as const, billingKind: 'subscription' as const,
        windows: [{ id: 'fiveHour', label: '5h', percent: 83, resetAt, durationSeconds: 18_000, state: 'ready' as const }],
        balances: [], failures: [],
      },
      unbounded: [],
    };
    const { writeViewCache } = await import('../src/client/view-cache.js');
    writeViewCache('quota-cards', { revision: 1, quotaRevision: 1, preferences: {}, cards: [cachedCard], now: t0 }, t0);
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 120_000);

    const offlineRpc: ModelsRpc = { call: vi.fn(async () => ({ ok: false, error: { code: 'offline' } })) };
    render(<QuotaTab rpc={offlineRpc} t={t} openStatus={() => {}} />);
    expect(await screen.findByText('CPA 1')).toBeTruthy();
    expect(screen.queryByText('Used 83%')).toBeNull();
    expect(screen.getByText(modelsEn['badge.quotaFailed'])).toBeTruthy();
    sessionStorage.clear();
  });
});

const inheritRole = { label: 'Explorer', access: 'read', description: '', mode: 'inheritParent', onAllSourcesDown: { mode: 'stop' } } as const;
const emptyTier = { model: '', effort: null, sourceIds: [], issues: [] };
function viewWith(roles: { reviewer?: 'inherit' | 'tiers'; manager?: 'inherit' | 'tiers' }): ConsoleV3View {
  const next = JSON.parse(JSON.stringify(raw));
  const reviewerInherits = roles.reviewer === 'inherit';
  next.config.expertRouting.roles = {
    explorer: { ...inheritRole, defaultTier: 'standard', tiers: { fast: tierRoute, standard: tierRoute, hard: tierRoute } },
    reviewer: reviewerInherits ? { ...reviewer, mode: 'inheritParent' } : { ...reviewer, mode: 'tiers' },
  };
  if (roles.manager === 'tiers') next.config.expertRouting.positionDefaults.manager = { mode: 'tiers', defaultTier: 'standard', tiers: { fast: tierRoute, standard: tierRoute, hard: tierRoute } };
  next.roles = [
    { id: 'explorer', ...inheritRole, defaultTier: 'standard', tiers: { fast: tierRoute, standard: tierRoute, hard: tierRoute }, ...emptyTier, preset: 'subagent-readonly', currentSources: [],
      tierViews: { fast: emptyTier, standard: emptyTier, hard: emptyTier } },
    { ...next.roles[0], mode: reviewerInherits ? 'inheritParent' : 'tiers' },
  ];
  return JSON.parse(JSON.stringify(next));
}

describe('Settings › Subagents roles', () => {
  it('shows an inheriting role as one compact row without tiers or fallback controls', () => {
    render(<SubagentTab view={viewWith({ reviewer: 'inherit' })} t={t} edit={vi.fn<SectionsEdit>(async () => {})} />);
    const route = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Model for Explorer' });
    expect(route.value).toBe('__inherit__');
    expect(route.selectedOptions[0]?.textContent).toBe(modelsEn['sub.inheritMain']);
    expect(screen.queryAllByRole('group')).toHaveLength(0);
    expect(screen.queryByText(modelsEn['sub.onDown'])).toBeNull();
    expect(screen.queryByText(modelsEn['sub.defaultTier'])).toBeNull();
  });

  it('switches an inheriting role to explicit tiers when a model is picked', () => {
    const edit = vi.fn<SectionsEdit>(async () => {});
    const current = viewWith({ reviewer: 'inherit' });
    render(<SubagentTab view={current} t={t} edit={edit} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Model for Explorer' }), { target: { value: 'm1' } });
    const written = edit.mock.calls[0]![0]({ modelRouting: current.config.modelRouting, expertRouting: current.config.expertRouting }).expertRouting!;
    const route = { model: 'm1', effort: null };
    expect(written.roles.explorer).toEqual({ ...inheritRole, mode: 'tiers', defaultTier: 'standard', tiers: { fast: route, standard: route, hard: route } });
    // The other inheriting role keeps its stored form: metadata and mode only.
    expect(written.roles.reviewer).toEqual({ label: 'Reviewer', access: 'read', description: '', mode: 'inheritParent', onAllSourcesDown: { mode: 'stop' } });
  });

  it('expands a tiered role and returns it to inheritance without tiers', () => {
    const edit = vi.fn<SectionsEdit>(async () => {});
    const current = viewWith({ reviewer: 'tiers' });
    render(<SubagentTab view={current} t={t} edit={edit} />);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Model for Reviewer' }).value).toBe('__tiers__');
    expect(screen.getAllByRole('group')).toHaveLength(3);
    expect(screen.getByText(modelsEn['sub.onDown'])).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Model for Reviewer' }), { target: { value: '__inherit__' } });
    const written = edit.mock.calls[0]![0]({ modelRouting: current.config.modelRouting, expertRouting: current.config.expertRouting }).expertRouting!;
    expect(written.roles.reviewer).toEqual({ label: 'Reviewer', access: 'read', description: '', mode: 'inheritParent', onAllSourcesDown: { mode: 'stop' } });
    const applied = edit.mock.calls[0]![1];
    expect(applied(viewWith({ reviewer: 'inherit' }))).toBe(true);
    expect(applied(current)).toBe(false);
  });

  it('resets every role and the manager to inheritance after confirmation', async () => {
    const edit = vi.fn<SectionsEdit>(async () => {});
    const current = viewWith({ reviewer: 'tiers', manager: 'tiers' });
    render(<SubagentTab view={current} t={t} edit={edit} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['sub.resetAllInherit'] }));
    expect(edit).not.toHaveBeenCalled();
    expect(await screen.findByText(modelsEn['sub.resetAllQuestion'])).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: modelsEn['sub.resetAllInherit'] });
    fireEvent.click(buttons[buttons.length - 1]!);
    const written = edit.mock.calls[0]![0]({ modelRouting: current.config.modelRouting, expertRouting: current.config.expertRouting }).expertRouting!;
    expect(written.positionDefaults.manager).toEqual({ mode: 'inheritParent' });
    for (const role of Object.values(written.roles)) {
      expect(role.mode).toBe('inheritParent');
      expect('tiers' in role || 'defaultTier' in role).toBe(false);
    }
  });

  it('disables "Reset all to inherit" when every role already inherits', () => {
    render(<SubagentTab view={viewWith({ reviewer: 'inherit' })} t={t} edit={vi.fn<SectionsEdit>(async () => {})} />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: modelsEn['sub.resetAllInherit'] }).disabled).toBe(true);
  });

  it('loads, writes once through settings.models.patch, and shows the header', async () => {
    const { SubagentsSection } = await import('../src/client/settings-models/SubagentsSection.js');
    const current = viewWith({ reviewer: 'tiers' });
    const patches: unknown[] = [];
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string, payload: unknown) => {
      if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: patches.length ? viewWith({ reviewer: 'inherit' }) : current } };
      if (method === 'settings.models.patch') { patches.push(payload); return { ok: true, value: { ok: true, value: viewWith({ reviewer: 'inherit' }) } }; }
      return { ok: true, value: [] };
    }) };
    let reload: (() => void) | undefined;
    const off = vi.fn();
    render(<SubagentsSection rpc={rpc} t={t} subscribe={(next) => { reload = next; return off; }} />);
    expect(screen.getByRole('heading', { name: modelsEn['sub.title'] })).toBeTruthy();
    expect(screen.getByText(modelsEn['sub.subtitle'])).toBeTruthy();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Model for Reviewer' }), { target: { value: '__inherit__' } });
    await waitFor(() => { expect(screen.getByText(modelsEn.saved)).toBeTruthy(); });
    expect(patches).toHaveLength(1);
    expect((patches[0] as { expectedRevision: string; patch: { expertRouting: { roles: Record<string, object> } } }).patch.expertRouting.roles.reviewer)
      .toEqual({ label: 'Reviewer', access: 'read', description: '', mode: 'inheritParent', onAllSourcesDown: { mode: 'stop' } });
    expect(reload).toBeTypeOf('function');
  });
});

describe('Settings › Models provider-card extension', () => {
  const provider = { provider: 'relay-x', displayName: 'Relay X', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'relay-x'], active: true, defaultBaseURL: 'https://relay.example/v1' };
  const networkValue = { state: 'ready', networkRevision: 3, providerNetwork: {}, proxyGroups: [] };
  function harness(binding: Record<string, unknown>, saveResult?: (payload: unknown) => { ok: boolean; value?: unknown; error?: { code: string } }) {
    const saves: unknown[] = [];
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string, payload: unknown) => {
      if (method === 'vsp-providers.providerBindingRead') return { ok: true, value: binding };
      if (method === 'vsp-providers.providerBindingSave') { saves.push(payload); return saveResult?.(payload) ?? { ok: true, value: { ...binding, ...(payload as object), revision: 8 } }; }
      return { ok: true, value: [] };
    }) };
    const mutate = vi.fn(async () => ({ ok: true as const, value: { ns: 'hypo-network-transport', revision: 5, value: {} } }));
    let describes = 0;
    const settings: SettingsRemote = {
      describe: vi.fn(async () => {
        describes += 1;
        const value = describes > 1 && mutate.mock.calls.length
          ? { ...networkValue, providerNetwork: { 'relay-x': { configuredNetwork: { mode: 'group', groupId: 'provider:relay-x', proxyPort: 7890 }, effectiveNetwork: { mode: 'group', groupId: 'provider:relay-x' } } } }
          : networkValue;
        return { ok: true as const, value: { namespaces: [{ ns: 'hypo-network-transport', revision: 4, value }] } };
      }),
      mutate,
    };
    return { rpc, settings, saves, mutate };
  }
  const base = { providerId: 'relay-x', revision: 7, writable: true, kind: 'none' };

  it('renders nothing on the add-provider draft card', async () => {
    const { ProviderCardExtras } = await import('../src/client/settings-models/ProviderCardExtras.js');
    const { rpc, settings } = harness(base);
    const { container } = render(<ProviderCardExtras provider={provider} configured={false} keyConfigured={false} rpc={rpc} settings={settings} t={t} openCatalog={() => {}} />);
    expect(container.innerHTML).toBe('');
    expect(rpc.call).not.toHaveBeenCalled();
  });

  it('stays one summary line until opened, then saves a New API binding without echoing the key', async () => {
    const { ProviderCardExtras } = await import('../src/client/settings-models/ProviderCardExtras.js');
    const { rpc, settings, saves } = harness(base);
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={rpc} settings={settings} t={t} openCatalog={() => {}} />);
    expect(await screen.findByText(modelsEn['card.badge.networkInherit'])).toBeTruthy();
    const toggle = screen.getByRole('button', { name: modelsEn['card.toggle'] });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(modelsEn['card.binding'])).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByRole('tab', { name: modelsEn['card.binding.newapi'] }));
    const baseUrl = screen.getByLabelText<HTMLInputElement>(modelsEn['card.binding.baseUrl']);
    expect(baseUrl.value).toBe('https://relay.example/v1');
    expect(screen.getByText(modelsEn['card.binding.newapiHint'])).toBeTruthy();
    fireEvent.change(screen.getByLabelText(modelsEn['card.binding.multiplier']), { target: { value: '1.5' } });
    fireEvent.change(screen.getByLabelText(modelsEn['card.binding.userId']), { target: { value: '42' } });
    const key = screen.getByLabelText<HTMLInputElement>(modelsEn['card.binding.key']);
    expect(key.type).toBe('password');
    fireEvent.change(key, { target: { value: 'mgmt-secret' } });
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.binding.save'] }));
    await waitFor(() => { expect(saves).toHaveLength(1); });
    expect(saves[0]).toEqual({ providerId: 'relay-x', expectedRevision: 7, kind: 'newapi',
      newapi: { baseUrl: 'https://relay.example/v1', billingMultiplier: 1.5, managementUserId: '42', managementApiKey: 'mgmt-secret' } });
    expect(await screen.findByText(modelsEn['card.badge.newapi'])).toBeTruthy();
    expect(screen.queryByDisplayValue('mgmt-secret')).toBeNull();
  });

  it('clears a configured management key and saves CPA pool accounts as a list', async () => {
    const { ProviderCardExtras } = await import('../src/client/settings-models/ProviderCardExtras.js');
    const configuredKey = { ...base, kind: 'newapi', newapi: { baseUrl: 'https://relay.example', managementKeyConfigured: true } };
    const { rpc, settings, saves } = harness(configuredKey);
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={rpc} settings={settings} t={t} openCatalog={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    expect(await screen.findByText(`${modelsEn['card.binding.key']} · ${modelsEn['card.binding.keyConfigured']}`)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: modelsEn['card.binding.clearKey'] }));
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.binding.save'] }));
    await waitFor(() => { expect(saves).toHaveLength(1); });
    expect(saves[0]).toMatchObject({ kind: 'newapi', newapi: { baseUrl: 'https://relay.example', clearManagementApiKey: true } });

    fireEvent.click(await screen.findByRole('tab', { name: modelsEn['card.binding.cpa'] }));
    fireEvent.change(screen.getByLabelText(modelsEn['card.binding.routeAccounts']), { target: { value: 'acct-a, acct-b\nacct-a\n' } });
    fireEvent.change(screen.getByLabelText(modelsEn['card.binding.snapshotPath']), { target: { value: ' /tmp/cap.json ' } });
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.binding.save'] }));
    await waitFor(() => { expect(saves).toHaveLength(2); });
    expect(saves[1]).toEqual({ providerId: 'relay-x', expectedRevision: 8, kind: 'cpa-pool', cpaPool: { routeAccounts: ['acct-a', 'acct-b'], snapshotPath: '/tmp/cap.json' } });
  });

  it('reloads with an incremented revision after conflict without dropping the notice, and respects granular locks', async () => {
    const { ProviderCardExtras } = await import('../src/client/settings-models/ProviderCardExtras.js');
    let bindingReadCalls = 0;
    const conflict = {
      ...harness({ ...base, kind: 'cpa-pool', cpaPool: { routeAccounts: ['a'] } }, () => ({ ok: false, error: { code: 'PROVIDER_BINDING_CONFLICT' } })),
    };
    const conflictCall = vi.fn(async (channel: string, method: string, payload: unknown) => {
      if (method === 'vsp-providers.providerBindingRead') {
        bindingReadCalls += 1;
        return { ok: true, value: { ...base, revision: bindingReadCalls === 1 ? 7 : 8, kind: 'cpa-pool', cpaPool: { routeAccounts: ['a'] } } };
      }
      return conflict.rpc.call(channel, method, payload);
    });
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={{ call: conflictCall }} settings={conflict.settings} t={t} openCatalog={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    fireEvent.click(await screen.findByRole('button', { name: modelsEn['card.binding.save'] }));
    expect(await screen.findByText(modelsEn['card.binding.error.conflict'])).toBeTruthy();
    expect(bindingReadCalls).toBe(2);
    cleanup();

    const granular = harness({ ...base, writable: true, cpaPoolWritable: true, snapshotWritable: false, kind: 'cpa-pool', cpaPool: { routeAccounts: ['a'], snapshotPath: '/locked/cap.json' } });
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={granular.rpc} settings={granular.settings} t={t} openCatalog={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    const snapshotInput = await screen.findByLabelText<HTMLInputElement>(modelsEn['card.binding.snapshotPath']);
    expect(snapshotInput.disabled).toBe(true);
    const saveButton = screen.getByRole<HTMLButtonElement>('button', { name: modelsEn['card.binding.save'] });
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    await waitFor(() => { expect(granular.saves).toHaveLength(1); });
    expect(granular.saves[0]).toEqual({ providerId: 'relay-x', expectedRevision: 7, kind: 'cpa-pool', cpaPool: { routeAccounts: ['a'] } });
    cleanup();

    const poolLocked = harness({ ...base, writable: true, cpaPoolWritable: false, snapshotWritable: true, kind: 'cpa-pool', cpaPool: { routeAccounts: ['cpa-west'], snapshotPath: '/cap.json' } });
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={poolLocked.rpc} settings={poolLocked.settings} t={t} openCatalog={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    const routesField = await screen.findByLabelText<HTMLTextAreaElement>(modelsEn['card.binding.routeAccounts']);
    expect(routesField.disabled).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>(modelsEn['card.binding.snapshotPath']).disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('tab', { name: modelsEn['card.binding.none'] }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('tab', { name: modelsEn['card.binding.newapi'] }).disabled).toBe(true);
    fireEvent.change(routesField, { target: { value: 'cpa-east' } });
    const poolSave = screen.getByRole<HTMLButtonElement>('button', { name: modelsEn['card.binding.save'] });
    expect(poolSave.disabled).toBe(false);
    fireEvent.click(poolSave);
    await waitFor(() => { expect(poolLocked.saves).toHaveLength(1); });
    expect(poolLocked.saves[0]).toEqual({ providerId: 'relay-x', expectedRevision: 7, kind: 'cpa-pool', cpaPool: { routeAccounts: ['cpa-east'], snapshotPath: '/cap.json' } });
    cleanup();

    const locked = harness({ ...base, writable: false });
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={locked.rpc} settings={locked.settings} t={t} openCatalog={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    expect(await screen.findByText(modelsEn['card.binding.locked'])).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: modelsEn['card.binding.save'] }).disabled).toBe(true);
  });

  it('saves a proxy port using saved custom inference baseURL plus distinct New API quota origin', async () => {
    const { ProviderCardExtras } = await import('../src/client/settings-models/ProviderCardExtras.js');
    const saves: unknown[] = [];
    const binding = { ...base, kind: 'newapi', newapi: { baseUrl: 'https://quota.example/api', managementKeyConfigured: false } };
    const rpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string, payload: unknown) => {
      if (method === 'vsp-providers.providerBindingRead') return { ok: true, value: binding };
      if (method === 'vsp-providers.providerBindingSave') { saves.push(payload); return { ok: true, value: { ...binding, revision: 8 } }; }
      return { ok: true, value: [] };
    }) };
    const mutate = vi.fn(async () => ({ ok: true as const, value: { ns: 'hypo-network-transport', revision: 5, value: {} } }));
    let savedPort = false;
    const settings: SettingsRemote = {
      describe: vi.fn(async () => ({
        ok: true as const,
        value: {
          namespaces: [
            {
              ns: 'hypo-network-transport',
              revision: 4,
              value: savedPort
                ? { state: 'ready', networkRevision: 4, providerNetwork: { 'relay-x': { configuredNetwork: { mode: 'group', groupId: 'provider:relay-x', proxyPort: 7890 }, effectiveNetwork: { mode: 'group', groupId: 'provider:relay-x' } } }, proxyGroups: [{ groupId: 'provider:relay-x', memberIds: ['primary'], connectTimeoutMs: 30_000, origins: ['https://custom-infer.example', 'https://quota.example'] }] }
                : networkValue,
            },
            {
              ns: 'llm-pi-ai',
              revision: 2,
              value: { providers: { 'relay-x': { baseURL: 'https://custom-infer.example/v1' } } },
            },
          ],
        },
      })),
      mutate: async (ns, ops, rev) => { savedPort = true; return mutate(ns, ops, rev); },
    };
    const openCatalog = vi.fn();
    render(<ProviderCardExtras provider={provider} configured keyConfigured rpc={rpc} settings={settings} t={t} openCatalog={openCatalog} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    await screen.findByText(modelsEn['card.badge.networkInherit']);
    await screen.findByText(modelsEn['card.badge.newapi']);
    fireEvent.click(screen.getByRole('tab', { name: modelsEn['card.network.port'] }));
    fireEvent.change(screen.getByLabelText(modelsEn['detail.network.port']), { target: { value: '7890' } });
    fireEvent.click(screen.getByRole('button', { name: modelsEn['detail.network.save'] }));
    await waitFor(() => { expect(screen.getByText('Proxy:7890')).toBeTruthy(); });
    expect(mutate).toHaveBeenCalledWith('hypo-network-transport', expect.arrayContaining([
      {
        op: 'set',
        path: ['network', 'proxyGroups', 'provider:relay-x'],
        value: {
          origins: ['https://custom-infer.example', 'https://quota.example'],
          connectTimeoutMs: 30_000,
          members: [{ id: 'primary', proxyUrl: 'http://127.0.0.1:7890' }],
        },
      },
    ]), 4);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.catalog.open'] }));
    expect(openCatalog).toHaveBeenCalledWith('relay-x');
  });

  it('offers only the catalog link on the DeepSeek account card', async () => {
    const { ProviderCardExtras } = await import('../src/client/settings-models/ProviderCardExtras.js');
    const { rpc, settings } = harness(base);
    render(<ProviderCardExtras provider={{ ...provider, provider: 'deepseek-account' }} configured keyConfigured rpc={rpc} settings={settings} t={t} openCatalog={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: modelsEn['card.toggle'] }));
    expect(screen.getByRole('button', { name: modelsEn['card.catalog.open'] })).toBeTruthy();
    expect(screen.queryByText(modelsEn['card.network'])).toBeNull();
    expect(screen.queryByText(modelsEn['card.binding'])).toBeNull();
    expect(rpc.call).not.toHaveBeenCalled();
  });
});

describe('Settings › Models footer', () => {
  const routing = { ...raw.config.modelRouting, sources: { 'agy-acp': { name: 'AGY', enabled: true } } };
  const page = JSON.parse(JSON.stringify({ ...raw, roles: [], config: { ...raw.config, modelRouting: routing },
    models: [{ ...raw.models[0], id: 'argon', name: 'Argon', effectiveSources: ['agy-acp'], implementations: { 'agy-acp': { provider: 'agy-acp', model: 'argon', execution: 'external' } } }],
    sources: [{ id: 'agy-acp', name: 'AGY', enabled: true, cards: [], accounts: [], status: 'ready' }] }));
  function footerRpc(accounts: unknown[]): ModelsRpc {
    return { call: vi.fn(async (_channel: string, method: string) => {
      if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: page } };
      if (method === 'vsp-providers.status') return { ok: true, value: accounts };
      return { ok: true, value: { cards: [] } };
    }) };
  }

  it('shows no external-source card when every source is configurable on the Models page or built from clean routing defaults', async () => {
    const { ModelsFooter, externalSources } = await import('../src/client/settings-models/ModelsFooter.js');
    const { buildConsoleV3View } = await import('../src/console-v3.js');
    const { DEFAULT_MODEL_ROUTING } = await import('../src/model-routing.js');
    const cleanView = buildConsoleV3View(
      {
        source: { ns: 'vsp-providers', revision: 1, value: { modelRouting: DEFAULT_MODEL_ROUTING, fallbackPolicy: {} }, user: {} },
        pool: { ns: 'subagent-model-selection-settings', revision: 1, value: { allowedModels: [] }, user: {} },
      },
      { models: [] },
    );
    expect(externalSources([], cleanView, new Set(['openai']))).toEqual([]);

    const cleanRpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string) => {
      if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: cleanView } };
      if (method === 'vsp-providers.status') return { ok: true, value: [] };
      return { ok: true, value: { cards: [] } };
    }) };
    const cleanConfigurable = vi.fn(async () => ['openai']);
    render(<ModelsFooter rpc={cleanRpc} t={t} listConfigurable={cleanConfigurable} openStatus={() => {}} openCatalog={() => {}} />);
    await waitFor(() => { expect(cleanConfigurable).toHaveBeenCalled(); });
    expect(screen.queryByText(modelsEn['footer.external'])).toBeNull();
    cleanup();

    const listConfigurable = vi.fn(async () => ['openai', 'agy-acp']);
    render(<ModelsFooter rpc={footerRpc([{ provider: 'openai', method: 'api-key', connected: true }])} t={t} listConfigurable={listConfigurable} openStatus={() => {}} openCatalog={() => {}} />);
    await waitFor(() => { expect(listConfigurable).toHaveBeenCalled(); });
    expect(screen.queryByText(modelsEn['footer.external'])).toBeNull();
    expect(screen.getByRole('button', { name: modelsEn['footer.quota'] })).toBeTruthy();
  });

  it('surfaces load errors and retains populated external sources when a refresh fails', async () => {
    const { ModelsFooter } = await import('../src/client/settings-models/ModelsFooter.js');
    let failInitial = true;
    const rpc = footerRpc([{ provider: 'devin', label: 'Devin', method: 'oauth', connected: true, configured: true }]);
    render(<ModelsFooter rpc={rpc} t={t} listConfigurable={async () => { if (failInitial) throw new Error('directory offline'); return ['openai']; }} openStatus={() => {}} openCatalog={() => {}} />);
    expect(await screen.findByText(modelsEn['footer.loadError'])).toBeTruthy();
    expect(screen.queryByText(modelsEn['footer.external'])).toBeNull();
    failInitial = false;
    fireEvent.click(screen.getByRole('button', { name: modelsEn['error.retry'] }));
    expect(await screen.findByText('Devin')).toBeTruthy();
    expect(screen.queryByText(modelsEn['footer.loadError'])).toBeNull();
    cleanup();

    let failRefresh = false;
    let triggerReload: (() => void) | undefined;
    const refreshRpc: ModelsRpc = { call: vi.fn(async (_channel: string, method: string) => {
      if (method === 'vsp-providers.status' && failRefresh) return { ok: false, error: { code: 'TIMEOUT', message: 'timed out' } };
      return footerRpc([{ provider: 'devin', label: 'Devin', method: 'oauth', connected: true, configured: true }]).call(_channel, method, {});
    }) };
    render(<ModelsFooter rpc={refreshRpc} t={t} listConfigurable={async () => ['openai']} openStatus={() => {}} openCatalog={() => {}} subscribe={(reload) => { triggerReload = reload; return () => {}; }} />);
    expect(await screen.findByText('Devin')).toBeTruthy();
    failRefresh = true;
    triggerReload?.();
    expect(await screen.findByText(modelsEn['footer.loadError'])).toBeTruthy();
    expect(screen.getByText('Devin')).toBeTruthy();
  });

  it('lists external sources with their status and actions', async () => {
    const { ModelsFooter } = await import('../src/client/settings-models/ModelsFooter.js');
    const accounts = [
      { provider: 'openai', method: 'api-key', connected: true },
      { provider: 'devin', label: 'Devin', method: 'oauth', connected: false, configured: true, localAvailable: true },
    ];
    const rpc = footerRpc(accounts);
    const openStatus = vi.fn();
    render(<ModelsFooter rpc={rpc} t={t} listConfigurable={async () => ['openai']} openStatus={openStatus} openCatalog={() => {}} />);
    expect(await screen.findByText(modelsEn['footer.external'])).toBeTruthy();
    expect(screen.getByText('Devin')).toBeTruthy();
    expect(screen.getByText('AGY')).toBeTruthy();
    expect(screen.queryByText('openai')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: modelsEn['footer.reuse'] }));
    await waitFor(() => { expect(vi.mocked(rpc.call).mock.calls.some(call => call[1] === 'vsp-providers.reuse')).toBe(true); });
    fireEvent.click(screen.getByRole('button', { name: modelsEn['footer.openStatus'] }));
    expect(openStatus).toHaveBeenCalledOnce();
  });
});

describe('Settings registrations', () => {
  it('declares remote.llm in client inject so Settings › Models can query configurable providers', async () => {
    const client = await import('../src/client/index.js');
    expect(client.inject).toContain('remote.llm');
  });

  it('registers the provider-card extension per adapter, the footer, and Subagents, and no second Models section', async () => {
    const { installSettingsModels } = await import('../src/client/settings-models/install.js');
    const registered: Array<{ name: string; id?: string; key?: string; order?: number; label?: () => string }> = [];
    const ctx = {
      get: () => ({}),
      on: () => () => {},
      slots: { inject: (_name: string, factory: () => unknown) => { factory(); }, register: (config: unknown) => { registered.push(config as never); return () => {}; } },
    };
    installSettingsModels(ctx, { rpc: rpcWith([]), t });
    expect(registered.filter(entry => entry.name === 'settings.models.provider-card').map(entry => entry.key)).toEqual(['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account']);
    expect(registered.filter(entry => entry.name === 'settings.models.footer').map(entry => [entry.id, entry.order])).toEqual([['vsp-models-footer', 10]]);
    const sections = registered.filter(entry => entry.name === 'settings.section');
    expect(sections.map(entry => [entry.id, entry.order, entry.label?.()])).toEqual([['vsp-subagents', 15, modelsEn['sub.nav']]]);
    expect(registered.some(entry => entry.id === 'vsp-models')).toBe(false);
  });

  it('reads remote.llm from context and closes the active modal when navigating to Status', async () => {
    const { Modal } = await import('@deepseek-ai/dsh-client-ui-primitives');
    const { installSettingsModels } = await import('../src/client/settings-models/install.js');
    const entries: Array<{ name: string; component: React.ComponentType }> = [];
    const selectPanel = vi.fn();
    const listConfigurableProviders = vi.fn(async () => ({ ok: true, value: [{ provider: 'openai' }] }));
    const ctx = {
      get: (key: string) => {
        if (key === 'remote.llm') return { listConfigurableProviders };
        if (key === 'layout') return { selectPanel };
        return {};
      },
      on: () => () => {},
      slots: {
        inject: (_name: string, factory: () => unknown) => { factory(); },
        register: (config: { name: string }, component: React.ComponentType) => { entries.push({ name: config.name, component }); return () => {}; },
      },
    };
    const rpc: ModelsRpc = {
      call: vi.fn(async (_channel: string, method: string) => {
        if (method === 'settings.models.read') return { ok: true, value: { ok: true, value: { ...view, sources: [] } } };
        if (method === 'vsp-providers.status') return { ok: true, value: [] };
        return { ok: true, value: { cards: [] } };
      }),
    };
    installSettingsModels(ctx, { rpc, t });
    const FooterComponent = entries.find(entry => entry.name === 'settings.models.footer')?.component;
    expect(FooterComponent).toBeTruthy();
    const onClose = vi.fn();
    render(
      <>
        <Modal open onClose={onClose} title="Settings" closeLabel="Close">
          {FooterComponent ? <FooterComponent /> : null}
        </Modal>
      </>,
    );
    await waitFor(() => { expect(listConfigurableProviders).toHaveBeenCalled(); });
    expect(screen.queryByText(modelsEn['footer.loadError'])).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: modelsEn['footer.openStatus'] }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(selectPanel).toHaveBeenCalledWith('vsp-console');
  });

  it('keeps the English and Chinese dictionaries on one key set', async () => {
    const { modelsZh } = await import('../src/client/settings-models/locales.js');
    expect(Object.keys(modelsEn).sort()).toEqual(Object.keys(modelsZh).sort());
    for (const value of [...Object.values(modelsEn), ...Object.values(modelsZh)]) expect(value.trim()).not.toBe('');
  });
});
