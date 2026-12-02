/**
 * Pure quota presentation model for the status board and the Settings quota tab (02-components §12.2).
 * Every window shows "used x%"; a missing value stays missing (never zero), and a failed read is a
 * failure, not an empty bar (COMMON R5 item 7).
 */
import type { ConsoleModelView, ConsoleSourceView } from '../../console-v3-contract.js';
import type { AmountUnit, QueryFailure, QuotaAccountReadings, QuotaCardView, QuotaMetricView, QuotaWindowView } from '../../quota-types.js';
import { sourceLabel } from './source-name.js';

export type SourceKind = 'official' | 'gateway' | 'relay';
export const SOURCE_KINDS: readonly SourceKind[] = ['official', 'gateway', 'relay'];
export const CPA_QUOTA_SECTIONS = ['cpaClaude', 'cpaCodex'] as const;
type CpaQuotaSection = typeof CPA_QUOTA_SECTIONS[number];
export type QuotaSection = SourceKind | CpaQuotaSection | 'pinned';
const QUOTA_SECTIONS: readonly Exclude<QuotaSection, 'pinned'>[] = ['official', ...CPA_QUOTA_SECTIONS, 'gateway', 'relay'];

/** One displayed window: `usedPercent` absent means unknown. */
export interface WindowCell {
  id: string; label: string; durationSeconds?: number;
  usedPercent?: number; resetAt?: number; stale: boolean;
  /** True when a pool row shows the most-used account because no pool-level reading exists. */
  highest?: boolean;
}
export interface BalanceCell { id: string; remaining: number; unit: AmountUnit; stale?: boolean }
export interface FailureCell { accountId?: string; reason: QueryFailure | 'unavailable' }

/** Windows of one reading split into the fixed 5 h / 7 d columns and the rest. */
export interface WindowColumns { fiveHour?: WindowCell; sevenDay?: WindowCell; other: WindowCell[]; balances: BalanceCell[] }

export interface QuotaSourceRow {
  id: string;
  /** Provider-access source id for `status.sources.accounts.read`. */
  accessSourceId: string;
  name: string;
  kind: SourceKind;
  disabled: boolean;
  accountCount: number;
  columns: WindowColumns;
  failures: FailureCell[];
  /**
   * `data`: at least one window or balance; `loading`: initial fetch in flight without readings yet;
   * `failed`: a read failed; `unsupported`: the only failures say the source has no quota query
   * (parser unsupported or no query configured), shown neutrally; `none`: nothing configured or reported.
   */
  state: 'data' | 'loading' | 'failed' | 'unsupported' | 'none';
  cardIds: string[];
  /** Present only for a source assembled from VSP-036 cards. */
  bindings?: QuotaBindingRow[];
  vendor?: QuotaVendor | undefined;
  cpa?: boolean;
  cpaSection?: CpaQuotaSection;
}

export interface QuotaBindingRow {
  /** Account rows group by accountId; unscoped rows retain the original card id. */
  key: string;
  accountId?: string;
  cards: Array<{ card: QuotaCardView; columns: WindowColumns; failures: FailureCell[] }>;
}

export interface UnconfiguredQuotaSource {
  id: string;
  name: string;
  reasons: ReadonlySet<QuotaCardView['configuredReason']>;
}

export interface StatusQuotaRows {
  mode: 'legacy' | 'configured';
  rows: QuotaSourceRow[];
  unconfigured: UnconfiguredQuotaSource[];
}

const CPA_GATEWAY_PROVIDERS = new Set(['claude-cpa', 'cpa-claude', 'cpa-claude-max', 'cpa-max', 'cpa-codex']);
const VENDOR_ORDER = ['claude', 'gpt', 'gemini', 'grok', 'deepseek', 'kimi', 'glm', 'qwen', 'minimax', 'mimo'] as const;
type QuotaVendor = typeof VENDOR_ORDER[number];
const VENDOR_ALIASES = new Map<string, QuotaVendor>([
  ['claude', 'claude'], ['anthropic', 'claude'], ['claude-cpa', 'claude'], ['cpa-claude', 'claude'], ['cpa-claude-max', 'claude'], ['cpa-max', 'claude'],
  ['gpt', 'gpt'], ['openai', 'gpt'], ['openai-codex', 'gpt'], ['codex', 'gpt'], ['cpa-codex', 'gpt'],
  ['gemini', 'gemini'], ['google', 'gemini'], ['google-gemini', 'gemini'], ['antigravity', 'gemini'], ['agy-acp', 'gemini'],
  ['grok', 'grok'], ['xai', 'grok'], ['x-ai', 'grok'],
  ['deepseek', 'deepseek'], ['deepseek-official', 'deepseek'],
  ['kimi', 'kimi'], ['moonshot', 'kimi'], ['moonshotai', 'kimi'], ['kimi-coding', 'kimi'],
  ['glm', 'glm'], ['zhipu', 'glm'], ['zhipuai', 'glm'], ['z-ai', 'glm'], ['zai', 'glm'], ['zai-coding-cn', 'glm'],
  ['qwen', 'qwen'], ['alibaba', 'qwen'], ['dashscope', 'qwen'], ['dashscope-token-plan', 'qwen'],
  ['minimax', 'minimax'], ['minimax-cn', 'minimax'],
  ['mimo', 'mimo'], ['xiaomi', 'mimo'], ['xiaomi-token-plan-cn', 'mimo'],
]);

const FIVE_HOURS = 18_000, SEVEN_DAYS = 604_800;
/** Host label keys that name a fixed window when the reading carries no start/end (parsers in upstream.ts). */
const LABEL_DURATION: Record<string, number> = { fiveHour: FIVE_HOURS, weekly: SEVEN_DAYS };

/** Classify a console source into the three product source kinds. */
export function sourceKind(source: Pick<ConsoleSourceView, 'kind' | 'sourceKind'>): SourceKind {
  if (source.sourceKind) return source.sourceKind;
  return source.kind === 'official' ? 'official' : source.kind === 'pool' ? 'gateway' : 'relay';
}

function clampPercent(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined;
}

function fromReadingWindow(window: QuotaWindowView): WindowCell {
  const used = window.state === 'unavailable' ? undefined : clampPercent(window.percent);
  return { id: window.id, label: window.label, ...(window.durationSeconds !== undefined ? { durationSeconds: window.durationSeconds } : {}),
    ...(used !== undefined ? { usedPercent: used } : {}), ...(window.resetAt !== undefined ? { resetAt: window.resetAt } : {}), stale: window.state === 'stale' };
}

function durationOf(metric: QuotaMetricView): number | undefined {
  const start = metric.window?.startAt, end = metric.window?.endAt;
  return start !== undefined && end !== undefined && end > start ? Math.round((end - start) / 1000) : undefined;
}

/** Legacy `metrics[]` mapping for Hosts without `readings` (ratio used = usedPercent ?? 100 − remaining). */
function fromLegacy(card: QuotaCardView): { windows: WindowCell[]; balances: BalanceCell[] } {
  const windows: WindowCell[] = [], balances: BalanceCell[] = [];
  for (const metric of card.metrics) {
    if (metric.kind === 'ratio') {
      const used = clampPercent(metric.usedPercent ?? (Number.isFinite(metric.remainingPercent) ? 100 - metric.remainingPercent : undefined));
      const duration = durationOf(metric);
      windows.push({ id: metric.window?.id ?? metric.metricId, label: metric.window?.label ?? metric.metricId,
        ...(duration !== undefined ? { durationSeconds: duration } : {}), ...(used !== undefined ? { usedPercent: used } : {}),
        ...(metric.resetAt !== undefined ? { resetAt: metric.resetAt } : {}), stale: metric.stale });
    } else if (metric.kind === 'balance') {
      balances.push({ id: metric.id, remaining: metric.remaining, unit: metric.denomination, ...(metric.stale ? { stale: true } : {}) });
    }
  }
  return { windows, balances };
}

/** Split windows into the 5 h and 7 d columns by duration; everything else is an "other" window. */
export function splitWindows(windows: readonly WindowCell[], balances: readonly BalanceCell[] = []): WindowColumns {
  const columns: WindowColumns = { other: [], balances: [...balances] };
  for (const window of windows) {
    const duration = window.durationSeconds ?? LABEL_DURATION[window.label];
    if (duration === FIVE_HOURS && !columns.fiveHour) columns.fiveHour = window;
    else if (duration === SEVEN_DAYS && !columns.sevenDay) columns.sevenDay = window;
    else columns.other.push(window);
  }
  return columns;
}

/** Map one account or pool reading to columns. */
export function readingColumns(reading: QuotaAccountReadings): WindowColumns {
  return splitWindows(reading.windows.map(fromReadingWindow), reading.balances.filter(balance => !balance.stale || Number.isFinite(balance.remaining)).map(balance => ({ id: balance.id, remaining: balance.remaining, unit: balance.unit, ...(balance.stale ? { stale: true } : {}) })));
}

function cardWindows(card: QuotaCardView): { windows: WindowCell[]; balances: BalanceCell[] } {
  if (card.readings) {
    return { windows: card.readings.windows.map(fromReadingWindow), balances: card.readings.balances.map(balance => ({ id: balance.id, remaining: balance.remaining, unit: balance.unit, ...(balance.stale ? { stale: true } : {}) })) };
  }
  return fromLegacy(card);
}

function isCardLoading(card: QuotaCardView, quotaPending: boolean, hasLiveCards: boolean): boolean {
  if (card.configuredReason === 'credential-pending') return true;
  if (!quotaPending || card.state !== 'unavailable') return false;
  const readingReasons = card.readings?.failures.map(f => f.reason) ?? [];
  const reasons = [...readingReasons, ...(card.failure ? [card.failure] : [])];
  if (reasons.some(r => r !== 'not-reported')) return false;
  return card.checkedAt === undefined || !hasLiveCards;
}

function cardFailures(card: QuotaCardView, loading = false): FailureCell[] {
  if (loading) return [];
  const accountId = card.readings?.accountId;
  const failures: FailureCell[] = (card.readings?.failures ?? []).map(failure => ({ ...(accountId ? { accountId } : {}), reason: failure.reason }));
  if (!failures.length && card.state === 'unavailable') {
    if (!card.failure && card.checkedAt === undefined) return [];
    failures.push({ ...(accountId ? { accountId } : {}), reason: card.failure ?? 'unavailable' });
  }
  return failures;
}

/** Failures that describe a source without a quota query rather than a failed read. */
const NEUTRAL_FAILURES: ReadonlySet<FailureCell['reason']> = new Set(['unsupported', 'not-configured']);

/**
 * Row state from its values and failures.
 * @param hasData - whether any window or balance has a value.
 * @param failures - every failure of the row.
 * @param loading - whether an initial fetch is still in flight for unprobed cards.
 * @returns `unsupported` only when every failure is a neutral no-query reason.
 */
export function quotaRowState(hasData: boolean, failures: readonly FailureCell[], loading = false): QuotaSourceRow['state'] {
  if (hasData) return 'data';
  if (loading && !failures.some(f => !NEUTRAL_FAILURES.has(f.reason))) return 'loading';
  if (!failures.length) return 'none';
  return failures.every(failure => NEUTRAL_FAILURES.has(failure.reason)) ? 'unsupported' : 'failed';
}

/** Whether one failure is a neutral no-query reason. */
export function neutralFailure(failure: FailureCell): boolean { return NEUTRAL_FAILURES.has(failure.reason); }

function hasValue(cell: WindowCell | undefined): cell is WindowCell & { usedPercent: number } { return cell?.usedPercent !== undefined; }

/** Pick per-window the most-used account when there is no pool-level reading; marks the cell `highest`. */
function mergeHighest(perCard: WindowCell[][]): WindowCell[] {
  const byKey = new Map<string, WindowCell>();
  for (const windows of perCard) {
    for (const window of windows) {
      const duration = window.durationSeconds ?? LABEL_DURATION[window.label];
      const key = duration !== undefined ? `d:${String(duration)}` : `l:${window.label}`;
      const current = byKey.get(key);
      if (!current || hasValue(window) && (!hasValue(current) || window.usedPercent > current.usedPercent)) byKey.set(key, { ...window, highest: true });
    }
  }
  return [...byKey.values()];
}

/**
 * Build one row per console source. Live cards from the shared quota store replace the snapshot
 * the console read carried, matched by card id.
 * @param sources - console sources (hidden ones are skipped).
 * @param liveCards - current quota store cards, or undefined before the first read.
 * @returns rows in source order.
 */
export function buildQuotaRows(sources: readonly ConsoleSourceView[], liveCards: readonly QuotaCardView[] | undefined, quotaPending = false): QuotaSourceRow[] {
  const hasLive = liveCards !== undefined;
  const live = new Map((liveCards ?? []).map(card => [card.id, card]));
  return sources.filter(source => !source.hidden).map(source => {
    const cards = source.cards.map(card => live.get(card.id) ?? card).filter(card => !card.hidden);
    const kind = source.cards.some(card => CPA_GATEWAY_PROVIDERS.has(card.provider)) || CPA_GATEWAY_PROVIDERS.has(source.id) ? 'gateway' : sourceKind(source);
    const pool = cards.find(card => card.readings?.scope === 'group');
    const loading = cards.some(card => isCardLoading(card, quotaPending, hasLive));
    const failures = cards.flatMap(card => cardFailures(card, isCardLoading(card, quotaPending, hasLive)));
    let windows: WindowCell[], balances: BalanceCell[];
    if (pool || cards.length <= 1) {
      const chosen = pool ?? cards[0];
      ({ windows, balances } = chosen ? cardWindows(chosen) : { windows: [], balances: [] });
    } else {
      const each = cards.map(cardWindows);
      windows = mergeHighest(each.map(item => item.windows));
      balances = each.flatMap(item => item.balances);
    }
    const columns = splitWindows(windows, balances);
    const anyValue = windows.some(hasValue) || balances.length > 0;
    const state = quotaRowState(anyValue, failures, loading);
    const accountCount = Math.max(source.accounts.length, cards.filter(card => card.readings?.scope !== 'group').length);
    return {
      id: source.id, accessSourceId: source.sourceId ?? source.id,
      name: sourceLabel(source),
      kind, disabled: source.status === 'disabled' || !source.enabled,
      accountCount, columns, failures, state, cardIds: cards.map(card => card.id),
      ...(kind === 'gateway' && (cards.some(card => CPA_GATEWAY_PROVIDERS.has(card.provider)) || CPA_GATEWAY_PROVIDERS.has(source.id)) ? { cpa: true } : {}),
    };
  });
}

function vendorOf(card: QuotaCardView, models: readonly ConsoleModelView[]): QuotaVendor | undefined {
  const native = VENDOR_ALIASES.get(card.provider.toLowerCase());
  if (native) return native;
  const vendors = new Set(models.filter(model => Object.values(model.implementations).some(impl => impl.provider === card.provider))
    .map(model => VENDOR_ALIASES.get(model.vendor.toLowerCase())));
  return vendors.size === 1 ? [...vendors][0] : undefined;
}

function buildConfiguredRow(sourceId: string, kind: SourceKind, cards: QuotaCardView[], models: readonly ConsoleModelView[], owners: readonly ConsoleSourceView[], quotaPending = false, hasLive = false): QuotaSourceRow {
  const byAccount = new Map<string, QuotaBindingRow>();
  let loading = false;
  for (const card of cards) {
    const cardPending = isCardLoading(card, quotaPending, hasLive);
    if (cardPending) loading = true;
    const key = card.accountId ? `account:${card.accountId}` : `card:${card.id}`;
    const row = byAccount.get(key) ?? { key, ...(card.accountId ? { accountId: card.accountId } : {}), cards: [] };
    const { windows, balances } = cardWindows(card);
    row.cards.push({ card, columns: splitWindows(windows, balances), failures: cardFailures(card, cardPending) });
    byAccount.set(key, row);
  }
  const bindings = [...byAccount.values()];
  const accountCount = bindings.filter(row => row.accountId !== undefined).length;
  const each = cards.map(cardWindows);
  const failures = bindings.flatMap(row => row.cards.flatMap(binding => binding.failures));
  const representative = cards.find(card => card.readings?.scope === 'group');
  const summary = representative ? cardWindows(representative) : cards.length === 1 ? each[0]! : {
    windows: mergeHighest(each.map(reading => reading.windows)), balances: [],
  };
  const hasData = each.some(reading => reading.windows.some(hasValue) || reading.balances.length > 0);
  const cpa = kind === 'gateway' && (cards.some(card => CPA_GATEWAY_PROVIDERS.has(card.provider)) || CPA_GATEWAY_PROVIDERS.has(sourceId));
  const vendors = new Set(cards.map(card => vendorOf(card, models)));
  return { id: sourceId, accessSourceId: sourceId, name: sourceLabel({ id: cards[0]!.provider || sourceId, displayName: cards[0]!.provider === 'agy-acp' ? cards[0]!.name : cards[0]!.sourceName, ...(owners.length === 1 ? { name: sourceLabel(owners[0]!) } : {}) }), kind, disabled: false,
    accountCount, columns: splitWindows(summary.windows, summary.balances), failures,
    state: quotaRowState(hasData, failures, loading), cardIds: cards.map(card => card.id),
    bindings, vendor: vendors.size === 1 ? [...vendors][0] : undefined, cpa,
  };
}

/**
 * Assemble status-board entries by exact VSP-036 ids; older Hosts retain the original console rows.
 * @param sources - Routing projections used for source type and existing visibility preferences.
 * @param liveCards - Latest quota read, preferred to snapshot cards with the same card id.
 * @param models - Routing vendor projections for provider ids without a built-in vendor alias.
 * @param quotaPending - A background refresh is in progress.
 * @param authoritative - The Host returned its full quota snapshot. Do not resurrect removed cards from cached console data.
 * @returns Configured rows and the unconfigured disclosure, or unfiltered legacy rows.
 */
export function buildStatusQuotaRows(sources: readonly ConsoleSourceView[], liveCards: readonly QuotaCardView[] | undefined, models: readonly ConsoleModelView[], quotaPending = false, authoritative = false): StatusQuotaRows {
  const hasLive = liveCards !== undefined;
  const snapshots = new Map<string, QuotaCardView>();
  const attached = new Map<string, ConsoleSourceView[]>();
  const exactSources = new Map(sources.map(source => [source.id, source]));
  for (const source of sources) for (const card of source.cards) {
    if (!authoritative) snapshots.set(card.id, card);
    attached.set(card.id, [...(attached.get(card.id) ?? []), source]);
  }
  for (const card of liveCards ?? []) snapshots.set(card.id, card);
  const ownersOf = (card: QuotaCardView) => {
    const exact = card.sourceId ? exactSources.get(card.sourceId) : undefined;
    return exact ? [exact] : attached.get(card.id) ?? sources.filter(source => source.id === card.provider || !!card.sourceId && source.quotaSourceIds?.includes(card.sourceId));
  };
  const visible = [...snapshots.values()].filter(card => {
    if (card.hidden) return false;
    const owners = ownersOf(card);
    return !owners.length || owners.some(source => !source.hidden);
  });
  if (visible.some(card => typeof card.configured !== 'boolean' || card.configured === true && !card.sourceId)) {
    return { mode: 'legacy', rows: buildQuotaRows(sources, liveCards, quotaPending), unconfigured: [] };
  }
  const groups = new Map<string, { cards: QuotaCardView[]; kinds: Set<SourceKind> }>();
  const unconfigured = new Map<string, { id: string; name: string; reasons: Set<QuotaCardView['configuredReason']> }>();
  for (const card of visible) {
    if (card.configured !== true && card.configuredReason !== 'credential-pending') {
      const id = card.sourceId ? `source:${card.sourceId}` : `card:${card.id}`;
      const owner = ownersOf(card)[0];
      const label = sourceLabel({ id: card.provider || card.sourceId || card.id, displayName: card.sourceName, ...(owner ? { name: sourceLabel(owner) } : {}) });
      const entry = unconfigured.get(id) ?? { id, name: label, reasons: new Set() };
      entry.reasons.add(card.configuredReason);
      unconfigured.set(id, entry);
    } else if (card.sourceId) {
      const group = groups.get(card.sourceId) ?? { cards: [], kinds: new Set() };
      group.cards.push(card);
      for (const owner of ownersOf(card)) group.kinds.add(sourceKind(owner));
      groups.set(card.sourceId, group);
    }
  }
  return { mode: 'configured', unconfigured: [...unconfigured.values()], rows: [...groups].flatMap(([id, { cards, kinds }]) => {
    // Legacy routing can project CPA gateways under official or relay aliases.
    const kind = cards.some(card => CPA_GATEWAY_PROVIDERS.has(card.provider)) || CPA_GATEWAY_PROVIDERS.has(id) ? 'gateway' : kinds.size === 1 ? [...kinds][0]! : 'relay';
    const vendor = vendorOf(cards[0]!, models);
    const cpaSection = kind === 'gateway' && cards.every(card => CPA_GATEWAY_PROVIDERS.has(card.provider)
      && vendorOf(card, models) === vendor && card.accountId && card.readings?.scope !== 'group')
      ? vendor === 'claude' ? 'cpaClaude' : vendor === 'gpt' ? 'cpaCodex' : undefined : undefined;
    if (cpaSection) {
      return cards.map(card => ({
        ...buildConfiguredRow(id, kind, [card], models, ownersOf(card), quotaPending, hasLive),
        id: `${id}:${card.bindingId}`,
        name: card.name,
        cpaSection,
      }));
    }
    return [buildConfiguredRow(id, kind, cards, models, [...new Set(cards.flatMap(ownersOf))], quotaPending, hasLive)];
  }) };
}

/** Highest used percent across the row's windows; rows without values sort as unknown. */
export function maxUsed(row: QuotaSourceRow): number | undefined {
  const values = [row.columns.fiveHour, row.columns.sevenDay, ...row.columns.other].filter(hasValue).map(cell => cell.usedPercent);
  return values.length ? Math.max(...values) : undefined;
}

export type QuotaSort = 'name' | 'least' | 'custom';
export interface QuotaOrderPreference { pinned: string[]; order: string[] }

/**
 * Arrange rows: data rows grouped into pinned / official / gateway / relay sections, then the
 * folded "no data" and "disabled" remainders (K-04, K-07).
 */
export function arrangeQuotaRows(rows: readonly QuotaSourceRow[], sort: QuotaSort, preference: QuotaOrderPreference, locale?: string, groupByKind = false) {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const byName = (a: QuotaSourceRow, b: QuotaSourceRow) => collator.compare(a.name, b.name) || collator.compare(a.id, b.id);
  const custom = (a: QuotaSourceRow, b: QuotaSourceRow) => {
    const ai = preference.order.indexOf(a.id), bi = preference.order.indexOf(b.id);
    return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi) || byName(a, b);
  };
  const least = (a: QuotaSourceRow, b: QuotaSourceRow) => (maxUsed(b) ?? -1) - (maxUsed(a) ?? -1) || byName(a, b);
  const compare = sort === 'custom' ? custom : sort === 'least' ? least : byName;
  const enabled = rows.filter(row => !row.disabled);
  const rank = (row: QuotaSourceRow) => row.state === 'unsupported' ? 3 : row.state === 'failed' ? 2 : row.state === 'loading' ? 1 : 0;
  const shown = enabled.filter(row => row.state !== 'none' || row.cpaSection).sort((a, b) => rank(a) - rank(b) || compare(a, b));
  const pinned = shown.filter(row => preference.pinned.includes(row.id));
  const unpinned = shown.filter(row => !preference.pinned.includes(row.id));
  const rest = groupByKind ? [...pinned, ...unpinned] : unpinned;
  const groups: Array<{ key: QuotaSection; rows: QuotaSourceRow[] }> = [];
  if (!groupByKind && pinned.length) groups.push({ key: 'pinned', rows: pinned });
  for (const section of QUOTA_SECTIONS) {
    const items = rest.filter(row => (row.cpaSection ?? row.kind) === section);
    if (sort === 'name' && (section === 'cpaClaude' || section === 'cpaCodex')) items.sort(byName);
    if (items.length) groups.push({ key: section, rows: items });
  }
  return {
    groups,
    noData: enabled.filter(row => row.state === 'none' && !row.cpaSection).sort(byName),
    disabled: rows.filter(row => row.disabled).sort(byName),
  };
}

/**
 * Order the configured card grid without reserving slots for absent vendors.
 * @param rows - configured rows with readings or query failures.
 * @param sort - selected sorting mode; `name` is the default vendor order in this view.
 * @param preference - saved custom order and pins.
 * @param locale - locale used for source names within a vendor and for relays.
 * @returns A dense grid order, independent of list group boundaries.
 */
export function arrangeQuotaCards(rows: readonly QuotaSourceRow[], sort: QuotaSort, preference: QuotaOrderPreference, locale: string): QuotaSourceRow[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const rank = (row: QuotaSourceRow) => row.kind === 'relay' ? VENDOR_ORDER.length + 1 : row.vendor ? VENDOR_ORDER.indexOf(row.vendor) : VENDOR_ORDER.length;
  const byVendor = (a: QuotaSourceRow, b: QuotaSourceRow) => rank(a) - rank(b)
    || (rank(a) === VENDOR_ORDER.length + 1 ? 0 : Number(b.kind === 'official') - Number(a.kind === 'official'))
    || collator.compare(a.name, b.name) || collator.compare(a.id, b.id);
  return [...rows].sort((a, b) => {
    if (sort === 'custom') {
      const position = (id: string) => preference.order.includes(id) ? preference.order.indexOf(id) : Number.MAX_SAFE_INTEGER;
      return Number(preference.pinned.includes(b.id)) - Number(preference.pinned.includes(a.id)) || position(a.id) - position(b.id) || byVendor(a, b);
    }
    if (sort === 'least') return (maxUsed(b) ?? -1) - (maxUsed(a) ?? -1) || byVendor(a, b);
    return byVendor(a, b);
  });
}

/** Bar tone thresholds (02-components §12.2): <70 accent, 70–90 warning, >90 error. */
export function usedTone(usedPercent: number): 'normal' | 'warning' | 'error' {
  return usedPercent > 90 ? 'error' : usedPercent >= 70 ? 'warning' : 'normal';
}
