/**
 * The single seam between the console UI and the back-end contract.
 *
 * `compareContract` maps `ConsoleV3View` (src/console-v3-contract.ts) onto the UI view
 * that the panels render, and `patchFromView` maps staged UI edits back onto
 * `ConsoleV3Patch`, so the panels never see wire field names. Quota cards inside
 * `sources[].cards` keep `QuotaCardView`; this file converts their metrics into the
 * ratio/balance/usage rows the quota page draws.
 */
import type {
  ConsoleRoleView, ConsoleSourceView, ConsoleV3ErrorCode, ConsoleV3Patch, ConsoleV3Result, ConsoleV3View as ContractView,
  ModelRouting, QuotaDisplay, RuntimeSourceView, SourcePolicy as ContractPolicy, SourceTrigger,
} from '../../console-v3-contract.js';
import type { QuotaCardView, QuotaMetricView } from '../../quota-types.js';
import type {
  ConsoleModelRoute, ConsoleRole, ConsoleSource, ConsoleV3View, ModelFamily, QuotaDisplayView, QuotaThresholdPreference,
  SourceAccount, SourcePolicy, SourceQuota, SourceWindow, Trigger,
} from './types.js';
import { FEATURED_MODELS, displayIdentity } from '../model-catalog.js';
import { modelDisplayName, providerDisplayName } from '../../model-display-name.js';
import sourceLabels from '../../../defaults/source-labels.json' with { type: 'json' };
const sourceName = (id: string, name: string) => name !== id ? name : (sourceLabels as Record<string, string>)[id] ?? providerDisplayName(id);

export interface ConsoleRpc {
  call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }>;
}

/**
 * Actual RPC methods registered by the host: `vsp-providers.consoleV3Read` /
 * `vsp-providers.consoleV3Save` (the contract's `vspProviders` namespace is the
 * logical name). The envelope's `value` carries { ok, value } | { ok: false, code, issues }.
 */
export const CONSOLE_METHODS = { read: 'consoleV3Read', save: 'consoleV3Save' } as const;
const NAMESPACE = 'vsp-providers';

/**
 * Extra model fields the back-end contract adds on top of the published `sources`
 * entry: every registered route with its state, and the usable order. Read through
 * these when the running back end supplies them; otherwise the legacy shape is used.
 */
interface ContractModelSource { id: string; available?: boolean; enabled?: boolean; inPolicy?: boolean; reason?: string }
interface ContractModelExtras { sources?: ContractModelSource[]; effectiveSources?: string[] }

export interface ConsoleLoadResult {
  view: ConsoleV3View;
  notices: { code: string; message: string }[];
}

async function invoke<T>(rpc: ConsoleRpc, method: string, payload: unknown): Promise<ConsoleV3Result<T>> {
  const response = await rpc.call('/api', `${NAMESPACE}.${method}`, payload);
  if (!response.ok) return { ok: false, code: (response.error?.code ?? 'consoleUnavailable') as ConsoleV3ErrorCode };
  if (!response.value || typeof response.value !== 'object' || !('ok' in response.value)) return { ok: false, code: 'consoleUnavailable' };
  return response.value as ConsoleV3Result<T>;
}

const TRIGGER_MAP: Record<SourceTrigger, Trigger> = { auth: 'auth', quota: 'quota', failures: 'failures', unavailable: 'unavailable' };
const TRIGGER_BACK: Record<Trigger, SourceTrigger> = { auth: 'auth', quota: 'quota', failures: 'failures', unavailable: 'unavailable' };

function policyFromContract(policy: ContractPolicy | undefined): SourcePolicy {
  return {
    steps: (policy?.steps ?? []).map(step => ({ source: step.source, when: step.when.map(trigger => TRIGGER_MAP[trigger]), failures: step.failures })),
    returnAfter: policy?.returnAfterMinutes ?? null,
  };
}
function policyToContract(policy: SourcePolicy): ContractPolicy {
  return {
    steps: policy.steps.map(step => ({ source: step.source, when: step.when.map(trigger => TRIGGER_BACK[trigger]), ...(step.failures ? { failures: step.failures } : {}) })),
    returnAfterMinutes: policy.returnAfter,
  };
}

function relativeReset(endsAt: number | undefined, now: number): string {
  if (!endsAt) return '—';
  const minutes = Math.round((endsAt - now) / 60_000);
  if (minutes <= 0) return '已重置';
  if (minutes < 90) return `${minutes} 分钟后重置`;
  if (minutes < 60 * 36) return `${Math.round(minutes / 60)}h 后重置`;
  return `${Math.round(minutes / 60 / 24)} 天后重置`;
}

const UNIT_LABEL: Record<string, string> = { usd: '$', cny: '¥', eur: '€', tokens: 'tok', requests: '次', percent: '%' };
function unitText(unit: { unit?: string } | undefined): string {
  return unit?.unit ? (UNIT_LABEL[unit.unit] ?? '') : '';
}

function windowsOf(metrics: QuotaMetricView[], now: number): SourceWindow[] {
  const windows: SourceWindow[] = [];
  for (const metric of metrics) {
    if (metric.kind !== 'ratio') continue;
    const window = metric.window, resetAt = metric.resetAt;
    const id = window?.id ?? window?.label ?? '窗口';
    windows.push({
      id,
      label: window?.label ?? id,
      pct: Math.max(0, Math.min(100, metric.remainingPercent)),
      reset: relativeReset(resetAt, now),
      resetAbs: resetAt !== undefined ? new Date(resetAt).toLocaleString() : undefined,
    });
  }
  return windows;
}

function quotaOf(source: ConsoleSourceView, now: number): SourceQuota {
  const cards = source.cards ?? [];
  const metrics = cards.flatMap(card => card.metrics ?? []);
  const windows = [...windowsOf(metrics, now).reduce((byId, window) => { const id = window.id ?? window.label; const old = byId.get(id); if (!old || window.pct < old.pct) byId.set(id, window); return byId; }, new Map<string, SourceWindow>()).values()];
  if (windows.length) {
    return { kind: 'ratio', windows };
  }
  const balance = metrics.find(metric => metric.kind === 'balance');
  if (balance && balance.kind === 'balance') {
    const threshold = cards.find(card => card.threshold && card.threshold.kind === 'balance');
    return {
      kind: 'balance',
      currency: unitText(balance.denomination),
      amount: balance.remaining,
      multiplier: balance.multiplier ? `×${balance.multiplier.value}` : undefined,
      threshold: threshold && threshold.threshold?.kind === 'balance' ? threshold.threshold.below : undefined,
      expiresInDays: balance.expiresAt ? Math.max(0, Math.ceil((balance.expiresAt - now) / 86_400_000)) : undefined,
    };
  }
  const usage = metrics.find(metric => metric.kind === 'usage');
  if (usage && usage.kind === 'usage') {
    return { kind: 'usage', used: `${usage.used}${unitText(usage.denomination)}`, period: usage.coverage === 'upstream-total' ? '本周期' : '网关统计' };
  }
  // Login loss is the only quota failure that means the source itself is gone.
  if (cards.length && cards.every(card => card.failure === 'auth-required')) return { kind: 'expired' };
  // A failed refresh or a missing quota configuration says nothing about whether the
  // route can serve requests, so it must not turn the source into an expired one.
  const unknown = !cards.length || cards.some(card => card.state === 'unavailable' || card.state === 'not-configured');
  return { kind: unknown ? 'unknown' : 'none' };
}

function accountsOf(source: ConsoleSourceView, now: number): SourceAccount[] {
  return (source.accounts ?? []).map(account => {
    const card = (source.cards ?? []).find(item => account.quotaBindingIds?.length ? account.quotaBindingIds.includes(item.bindingId) : item.id === account.id || item.routeAccount === account.id);
    const metric = card?.metrics.filter(item => item.scope.kind === 'account' && item.kind === 'ratio').sort((a, b) => a.kind === 'ratio' && b.kind === 'ratio' ? a.remainingPercent - b.remainingPercent : 0)[0];
    const pct = metric && metric.kind === 'ratio' ? metric.remainingPercent : null;
    const expired = card?.state === 'unavailable' && card.failure === 'auth-required';
    return {
      id: account.id,
      label: account.label,
      host: account.host,
      pct,
      windows: windowsOf(card?.metrics ?? [], now),
      reset: metric?.resetAt === undefined ? undefined : relativeReset(metric.resetAt, now),
      resetMin: metric?.resetAt === undefined ? null : Math.max(0, Math.round((metric.resetAt - now) / 60_000)),
      level: account.priority,
      state: expired ? 'auth' : !account.enabled ? 'standby' : pct === null ? 'unknown' : pct <= 0 ? 'exhausted' : pct <= 15 ? 'low' : 'ok',
      sourceType: source.pool ? '订阅账号' : undefined,
      scheduler: source.pool?.strategy.kind === 'builtin' ? `内置：${source.pool.strategy.preset}` : source.pool?.strategy.kind === 'script' ? `脚本：${source.pool.strategy.path}` : undefined,
    };
  });
}

function runtimeSourcesOf(list: RuntimeSourceView[] | undefined): ConsoleV3View['models'][number]['currentSources'] {
  return (list ?? []).map(item => ({
    sessionId: item.sessionId, role: item.role, source: item.source, provider: item.provider,
    model: item.model, modelId: item.modelId, kind: item.kind, at: item.at, returnAt: item.returnAt,
  }));
}

function displayOf(display: QuotaDisplay): QuotaDisplayView {
  return {
    preferences: display.preferences as QuotaThresholdPreference[],
    windows: display.windows ?? {},
    accounts: display.accounts ?? {},
  };
}

/** Presentation-only account order and names; scheduling is untouched. */
function applyDisplay(accounts: SourceAccount[], display: QuotaDisplay, sourceId: string): SourceAccount[] {
  const entry = display.accounts?.[sourceId];
  if (!entry) return accounts;
  const renamed = accounts.map(account => ({ ...account, label: entry.names?.[account.id] ?? account.label }));
  const order = entry.order ?? [];
  if (!order.length) return renamed;
  const position = (account: SourceAccount) => {
    const index = order.indexOf(account.id);
    return index < 0 ? order.length + accounts.indexOf(account) : index;
  };
  return [...renamed].sort((left, right) => position(left) - position(right));
}

/** Every registered route of a model, including disabled and unused ones. */
function routesOf(model: ContractView['models'][number]): ConsoleModelRoute[] {
  const extras = model as ContractModelExtras;
  const list: ConsoleModelRoute[] = (extras.sources ?? []).map(source => ({
    id: source.id,
    enabled: source.enabled !== false,
    available: source.available !== false,
    inPolicy: source.inPolicy !== false,
  }));
  return list;
}

/** Source order the policy resolves to right now (usable, enabled, in step order). */
function effectiveOf(model: ContractView['models'][number], routes: ConsoleModelRoute[]): string[] {
  const declared = (model as ContractModelExtras).effectiveSources;
  if (Array.isArray(declared)) return declared;
  const usable = routes.filter(route => route.enabled && route.available).map(route => route.id);
  if (usable.length || routes.length) return usable;
  return (model.sources ?? []).map(source => source.id);
}

/**
 * The picker's canonical group id for this model. Stars live in the model-preference
 * document keyed by group id (`gpt-6-1-sol`), while routing ids keep their wire
 * spelling (`gpt-6.1-sol`); the identity function is the shared mapping.
 */
function starKeyOf(model: ContractView['models'][number]): string {
  for (const implementation of Object.values(model.implementations ?? {})) {
    const identity = displayIdentity(implementation.provider, implementation.model);
    return FEATURED_MODELS.some(featured => featured.id === identity.id) ? identity.id : `${identity.company}/${identity.id}`;
  }
  return model.id;
}

const GROUP_BY_KIND: Record<ConsoleSourceView['kind'], ConsoleSource['group']> = {  official: 'custom', relay: 'relay', pool: 'pool', custom: 'custom',
};
const TYPE_LABEL: Record<ConsoleSourceView['kind'], string> = { official: '官方', relay: '中转', pool: '卡池', custom: '自定义' };
const BRAND_BY_VENDOR: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', deepseek: 'DeepSeek', zai: 'Zhipu',
  moonshot: 'Moonshot', minimax: 'MiniMax', alibaba: 'Alibaba', xai: 'xAI', tencent: 'Tencent', xiaomi: 'Xiaomi',
};

/** Map the contract view onto the UI view the panels render. */
export function mapContract(contract: ContractView): ConsoleLoadResult {
  const now = Date.now();
  const models = (contract.models ?? []).map(model => {
    const impl = Object.values(model.implementations)[0];
    const identity = impl ? displayIdentity(impl.provider, impl.model) : undefined;
    return { ...model, name: modelDisplayName(impl?.model ?? model.id, model.name), vendor: identity?.company.toLowerCase() ?? 'other' };
  });
  const modelVendor = new Map(models.map(model => [model.id, model.vendor]));
  const display = contract.quotaDisplay ?? { preferences: [], windows: {}, accounts: {} };
  const sources: ConsoleSource[] = (contract.sources ?? []).map(source => {
    const owned = source.modelIds ?? [];
    const vendor = owned.length ? modelVendor.get(owned[0]) ?? 'custom' : 'custom';
    const quota = quotaOf(source, now);
    const disabled = !source.enabled || source.status === 'disabled';
    const accounts = applyDisplay(accountsOf(source, now), display, source.id);
    const implementations = (contract.models ?? []).flatMap(model => model.implementations[source.id] ? [model.implementations[source.id]!] : []);
    const external = implementations.length > 0 && implementations.every(impl => impl.execution === 'external');
    const billing: ConsoleSource['billing'] = (source.cards ?? []).some(card => card.metrics.some(metric => metric.kind === 'ratio')) ? 'subscription' : 'usage';
    const expired = quota.kind === 'expired';
    return {
      id: source.id,
      name: sourceName(source.id, source.name),
      vendor,
      group: source.kind === 'official' ? (vendor as ConsoleSource['group']) : GROUP_BY_KIND[source.kind],
      billing,
      icon: BRAND_BY_VENDOR[vendor] ?? null,
      type: external ? '外部 ACP' : TYPE_LABEL[source.kind],
      kind: accounts.length > 1 || source.pool ? 'pool' : 'single',
      oauth: source.kind === 'official',
      status: disabled ? 'disabled' : expired ? 'expired' : quota.kind === 'ratio' && quota.windows?.some(window => window.pct <= 15) ? 'low' : 'ok',
      disabled,
      detail: external ? '外部 ACP' : source.kind === 'pool' ? '卡池' : source.kind === 'relay' ? '中转站' : 'API Key',
      poolKind: source.pool ? '登录态池' : undefined,
      accounts,
      cardIds: (source.cards ?? []).map(card => card.id),
      cards: (source.cards ?? []).map(card => ({ id: card.id, bindingId: card.bindingId, name: card.name, hidden: card.hidden, threshold: card.threshold as QuotaThresholdPreference['threshold'] })),
      quota,
    };
  });

  const families: Record<string, ModelFamily> = {};
  for (const [id, family] of Object.entries(contract.config.modelRouting.families ?? {})) {
    families[id] = { id, vendor: family.vendor, label: family.name, title: family.name, policy: policyFromContract(family.policy) };
  }
  const overrides: Record<string, SourcePolicy> = {};
  for (const [id, policy] of Object.entries(contract.config.modelRouting.overrides ?? {})) overrides[id] = policyFromContract(policy);

  const roles: ConsoleRole[] = (contract.roles ?? []).map(role => roleFromContract(role, contract));

  return {
    view: {
      revision: contract.revision,
      vendors: buildVendors(models),
      sources,
      models: models.map(model => {
        const routes = routesOf(model);
        return {
          id: model.id,
          name: model.name,
          vendor: model.vendor,
          familyId: model.family,
          sources: effectiveOf(model, routes),
          routes,
          starKey: starKeyOf(model),
          efforts: model.efforts ?? [],
          external: Object.values(model.implementations ?? {}).every(implementation => implementation.execution === 'external'),
          currentSources: runtimeSourcesOf(model.currentSources),
          readonlyExternal: Object.values(model.implementations ?? {}).every(implementation => implementation.readonlyRoles === 'reject') ? 'reject' : 'trust-instructions',
        };
      }),
      families,
      overrides,
      runtime: { current: {} },
      roles,
      subagentPool: contract.pool?.models ?? [],
      // Stars are owned by the model-preference document; `loadConsole` fills them.
      starred: [],
      hiddenCards: (contract.config.modelRouting.display?.hiddenCards ?? []).filter(id => sources.some(source => source.id === id)),
      disabledSources: sources.filter(source => source.disabled).map(source => source.id),
      quotaDisplay: displayOf(display),
      enabledTriggers: (contract.capabilities?.triggers ?? ['auth', 'quota', 'failures', 'unavailable']).map(trigger => TRIGGER_MAP[trigger]),
    },
    notices: (contract.migration ?? []).map(notice => ({ code: notice.code, message: notice.message })),
  };
}

function roleFromContract(role: ConsoleRoleView, contract: ContractView): ConsoleRole {
  const model = contract.models.find(item => item.id === role.model);
  const external = !!model && Object.values(model.implementations ?? {}).every(implementation => implementation.execution === 'external');
  return {
    id: role.id,
    name: role.label,
    kind: role.access === 'read' ? '只读角色' : '实现角色',
    readOnly: role.access === 'read',
    external,
    purpose: role.description,
    model: role.model,
    effort: role.effort,
    onAllSourcesDown: role.onAllSourcesDown.mode === 'stop'
      ? { mode: 'stop' }
      : { mode: 'fallback', models: role.onAllSourcesDown.models, returnAfterMinutes: role.onAllSourcesDown.returnAfterMinutes },
    maxFallbacks: role.access === 'read' ? 1 : 2,
    currentSources: runtimeSourcesOf(role.currentSources),
  };
}

function buildVendors(models: ContractView['models']): ConsoleV3View['vendors'] {
  const vendors: ConsoleV3View['vendors'] = {};
  for (const model of models) {
    if (!vendors[model.vendor]) vendors[model.vendor] = { id: model.vendor, name: vendorName(model.vendor), icon: BRAND_BY_VENDOR[model.vendor] ?? null };
  }
  return vendors;
}
function vendorName(vendor: string): string {
  const names: Record<string, string> = {
    other: '其他', zhipu: '智谱', cognition: 'Cognition',
    openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', deepseek: 'DeepSeek', zai: 'Z.ai',
    moonshot: 'Moonshot', minimax: 'MiniMax', alibaba: 'Alibaba', xai: 'xAI', tencent: 'Tencent', xiaomi: 'Xiaomi', 'agy-acp': 'AGY · 外部 ACP',
  };
  return names[vendor] ?? vendor;
}

/** Build the save patch from the staged UI view; omitted sections stay untouched upstream. */
export function patchFromView(view: ConsoleV3View, modelRouting: ModelRouting): ConsoleV3Patch {
  // Sources the console still shows are the kept set; names and the enabled flag are
  // written back so a rename survives the round trip, and a removed source is dropped
  // from the document instead of being resurrected from the old routing.
  const shown = new Map(view.sources.map(source => [source.id, source]));
  const sources: ModelRouting['sources'] = {};
  for (const [id, source] of Object.entries(modelRouting.sources)) {
    const current = shown.get(id);
    if (!current) continue;
    sources[id] = { ...source, name: current.name === sourceName(id, source.name) ? source.name : current.name, enabled: !view.disabledSources.includes(id) };
  }
  // Implementations pointing at a removed source would be rejected as dangling.
  const models: ModelRouting['models'] = {};
  for (const [id, model] of Object.entries(modelRouting.models)) {
    models[id] = { ...model, implementations: Object.fromEntries(Object.entries(model.implementations).filter(([source]) => Object.hasOwn(sources, source))) };
  }
  const keepSteps = (policy: SourcePolicy) => {
    const mapped = policyToContract(policy);
    return { ...mapped, steps: mapped.steps.filter(step => Object.hasOwn(sources, step.source)) };
  };
  const families: ModelRouting['families'] = {};
  for (const [id, family] of Object.entries(view.families)) {
    families[id] = { name: family.label, vendor: family.vendor, policy: keepSteps(family.policy) };
  }
  const overrides: ModelRouting['overrides'] = {};
  for (const [id, policy] of Object.entries(view.overrides)) {
    const mapped = keepSteps(policy);
    // An override without steps is the family rule; keeping it would fail validation.
    if (mapped.steps.length) overrides[id] = mapped;
  }
  const display = view.quotaDisplay ?? { preferences: [], windows: {}, accounts: {} };
  const next: ModelRouting = {
    ...modelRouting,
    models,
    families,
    overrides,
    sources,
    subagentPool: { models: view.subagentPool },
    display: {
      hiddenCards: view.hiddenCards,
      windows: display.windows,
      accountOrder: Object.fromEntries(Object.entries(display.accounts).map(([id, entry]) => [id, entry.order])),
    },
  };
  return {
    revision: view.revision,
    modelRouting: next,
    quotaDisplay: {
      preferences: display.preferences as QuotaDisplay['preferences'],
      windows: display.windows,
      accounts: display.accounts,
    },
    expertRouting: {
      version: 3,
      roles: Object.fromEntries(view.roles.map(role => [role.id, {
        label: role.name,
        access: role.readOnly ? 'read' as const : 'write' as const,
        description: role.purpose,
        model: role.model ?? '',
        effort: role.effort,
        onAllSourcesDown: role.onAllSourcesDown.mode === 'stop'
          ? { mode: 'stop' as const }
          : { mode: 'fallback' as const, models: role.onAllSourcesDown.models, returnAfterMinutes: role.onAllSourcesDown.returnAfterMinutes },
      }])),
    },
  };
}

// ---- model preferences: stars ---------------------------------------------
// Stars belong to the existing model-preference document (the picker writes the
// same file), keyed by the picker's canonical group id, so the console maps its
// routing ids through `starKey` and never rewrites unrelated entries.

export interface ModelPreferencesDocument {
  revision: number;
  value: { version: 1; starred: string[]; sources: Record<string, string>; efforts: Record<string, string> };
}

function preferencesDocument(value: unknown): ModelPreferencesDocument | null {
  const document = value as { revision?: unknown; value?: { version?: unknown; starred?: unknown; sources?: unknown; efforts?: unknown } } | null;
  if (!document || typeof document.revision !== 'number' || !document.value) return null;
  if (document.value.version !== 1 || !Array.isArray(document.value.starred)) return null;
  return {
    revision: document.revision,
    value: {
      version: 1,
      starred: document.value.starred.filter((id): id is string => typeof id === 'string'),
      sources: (document.value.sources ?? {}) as Record<string, string>,
      efforts: (document.value.efforts ?? {}) as Record<string, string>,
    },
  };
}

/** Read the preference document; a missing endpoint yields `null` instead of throwing. */
export async function readModelPreferences(rpc: ConsoleRpc): Promise<ModelPreferencesDocument | null> {
  const read = await rpc.call('/api', 'vsp-providers.modelPreferences', {});
  if (!read.ok) return null;
  return preferencesDocument(read.value);
}

/** The picker's group id for one console model (falls back to the routing id). */
export function starKeyOfModel(model: ConsoleV3View['models'][number]): string {
  return model.starKey ?? model.id;
}

export function starredGroupIds(view: ConsoleV3View, modelIds: readonly string[]): string[] {
  const wanted = new Set(modelIds);
  return view.models.filter(model => wanted.has(model.id)).map(starKeyOfModel);
}

export function modelIdsForGroups(view: ConsoleV3View, groupIds: readonly string[]): string[] {
  const wanted = new Set(groupIds);
  return view.models.filter(model => wanted.has(starKeyOfModel(model))).map(model => model.id);
}

/** Apply the user's own add/remove set so stars outside the console catalog stay. */
export function applyStarredDelta(current: readonly string[], remove: readonly string[], add: readonly string[]): string[] {
  const removed = new Set(remove);
  const result = current.filter(id => !removed.has(id));
  for (const id of add) if (!result.includes(id)) result.push(id);
  return result;
}

async function writeModelPreferences(rpc: ConsoleRpc, revision: number, value: ModelPreferencesDocument['value']): Promise<boolean> {
  const saved = await rpc.call('/api', 'vsp-providers.saveModelPreferences', { revision, value });
  return saved.ok;
}

/**
 * Save only the difference between the saved and the staged star set. Returns the
 * stars read back from the preference owner, so the page shows what was stored.
 */
export async function saveStarredDelta(rpc: ConsoleRpc, view: ConsoleV3View, base: readonly string[], next: readonly string[]): Promise<string[]> {
  const baseGroups = new Set(starredGroupIds(view, base));
  const nextGroups = new Set(starredGroupIds(view, next));
  const remove = [...baseGroups].filter(id => !nextGroups.has(id));
  const add = [...nextGroups].filter(id => !baseGroups.has(id));
  const write = async (document: ModelPreferencesDocument) => {
    const starred = applyStarredDelta(document.value.starred, remove, add);
    return { starred, ok: await writeModelPreferences(rpc, document.revision, { ...document.value, starred }) };
  };
  let document = await readModelPreferences(rpc);
  if (!document) throw new Error('preferencesUnavailable');
  let written = await write(document);
  if (!written.ok) {
    // The picker may have written the same document; re-read and replay the delta once.
    document = await readModelPreferences(rpc);
    if (!document) throw new Error('preferencesUnavailable');
    written = await write(document);
    if (!written.ok) throw new Error('preferencesUnavailable');
  }
  const readBack = await readModelPreferences(rpc);
  return modelIdsForGroups(view, readBack?.value.starred ?? written.starred);
}

/** Overlay live quota telemetry only; staged routing and display edits remain untouched. */
export function withLiveQuota(view: ConsoleV3View, contract: ContractView | undefined, cards: readonly QuotaCardView[] | undefined): ConsoleV3View {
  if (!contract || !cards) return view;
  const current = structuredClone(contract);
  for (const source of current.sources) source.cards = (source.cards ?? []).map(previous =>
    cards.find(card => card.id === previous.id && card.bindingId === previous.bindingId) ?? previous);
  const live = mapContract(current).view;
  return { ...view, sources: view.sources.map(source => {
    const next = live.sources.find(item => item.id === source.id);
    if (!next) return source;
    return { ...source, quota: next.quota, billing: next.billing,
      status: source.disabled ? 'disabled' : next.status,
      accounts: source.accounts.map(account => {
        const value = next.accounts.find(item => item.id === account.id);
        return value ? { ...account, pct: value.pct, windows: value.windows, reset: value.reset, resetMin: value.resetMin, state: value.state } : account;
      }) };
  }) };
}

export interface ConsoleState {
  view: ConsoleV3View;
  /** Contract-side routing kept for fields the UI does not edit (accounts, credentials, model definitions). */
  modelRouting: ModelRouting;
  contract: ContractView;
  notices: { code: string; message: string }[];
}

/** Read the console catalog and configuration without model preferences.
 * @param rpc - connection to the current host.
 * @returns the real version-3 view; an unavailable or incompatible host rejects.
 */
export async function loadConsole(rpc: ConsoleRpc): Promise<ConsoleState> {
  const result = await invoke<ContractView>(rpc, CONSOLE_METHODS.read, {});
  if (!result.ok) throw new Error(result.code);
  if (result.value?.version !== 3) throw new Error('consoleUnavailable');
  const mapped = mapContract(result.value);
  return { ...mapped, modelRouting: result.value.config.modelRouting, contract: result.value };
}

/** Save rejection with the back-end code and field issues preserved for the banner. */
export class ConsoleSaveError extends Error {
  constructor(readonly code: ConsoleV3ErrorCode, readonly issues: readonly string[]) {
    super(code);
    this.name = 'ConsoleSaveError';
  }
}

/** Stage-to-back-end save: sends the whole draft plus the revision that was read. */
export async function saveConsole(rpc: ConsoleRpc, state: ConsoleState): Promise<ConsoleState> {
  const result = await invoke<ContractView>(rpc, CONSOLE_METHODS.save, patchFromView(state.view, state.modelRouting));
  if (!result.ok) throw new ConsoleSaveError(result.code, result.issues ?? []);
  const mapped = mapContract(result.value);
  return { view: mapped.view, modelRouting: result.value.config.modelRouting, contract: result.value, notices: mapped.notices };
}


/** Test/helper: an empty routing section for patch construction. */
export function emptyRoutingForTest(): ModelRouting {
  return emptyRouting();
}

function emptyRouting(): ModelRouting {
  return {
    version: 1, models: {}, sources: {}, families: {}, overrides: {},
    subagentPool: { models: [] }, display: { hiddenCards: [] },
  };
}

export type { QuotaCardView, QuotaMetricView };
