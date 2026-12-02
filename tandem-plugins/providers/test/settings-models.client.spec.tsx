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
    await writeNetwork(remote, network, 'p1', { mode: 'port', port: 7890, origin: 'https://api.example' });
    expect(mutate).toHaveBeenCalledWith('hypo-network-transport', [
      { op: 'set', path: ['network', 'revision'], value: 3 },
      { op: 'set', path: ['network', 'providerNetwork', 'p1'], value: { mode: 'group', groupId: 'provider:p1', proxyPort: 7890 } },
      { op: 'set', path: ['network', 'proxyGroups', 'provider:p1'], value: { origins: ['https://api.example'], connectTimeoutMs: 30_000, members: [{ id: 'primary', proxyUrl: 'http://127.0.0.1:7890' }] } },
    ], 4);
    const read: NetworkView = { ...network, providerNetwork: { p1: { configuredNetwork: { mode: 'group', groupId: 'provider:p1', proxyPort: 7890 }, effectiveNetwork: { mode: 'group', groupId: 'provider:p1' } } } };
    expect(networkApplied(read, 'p1', { mode: 'port', port: 7890, origin: 'https://api.example' })).toBe(true);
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
