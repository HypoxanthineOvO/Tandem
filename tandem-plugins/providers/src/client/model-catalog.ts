import { isCpaClaudePool } from '../cpa-account.js';
import { cpaBaseModel, cpaModelAccount } from '../cpa-account.js';
import { modelDisplayName, providerDisplayName, unprefixedModelId } from '../model-display-name.js';

export interface ModelSelection {
  modelId?: string; explicitProvider?: boolean; provider: string; model: string; reasoningEffort?: string }
export interface ModelReasoning { efforts: readonly { id: string; name: string }[]; defaultEffort?: string }
export interface CatalogModel { id: string; name?: string; displayName?: string; reasoning?: ModelReasoning; context?: { contextWindow: number }; inputModalities?: readonly string[] }
export interface ModelProviderGroup { id: string; name?: string; displayName?: string; models: readonly CatalogModel[] }
export interface ModelSource { key: string; provider: string; providerName: string; model: CatalogModel }
export interface CanonicalModelGroup { id: string; company: string; name: string; sources: ModelSource[] }
export interface ModelPreferences { version: 1; starred: string[]; sources: Record<string, string>; efforts: Record<string, string> }
export interface ModelChoiceDraft { model: string; source?: string; effort?: string }

export const COMPANY_ORDER = ['Anthropic', 'OpenAI', 'DeepSeek', 'Google', 'Moonshot', 'Zhipu', 'MiniMax', 'Xiaomi', 'Cognition', 'Alibaba', 'xAI', 'Tencent', 'Other'];
export const FEATURED_MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', company: 'Anthropic' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon', company: 'Google' },
  { id: 'gpt-6-astra', name: 'GPT 6 Astra', company: 'OpenAI' },
  { id: 'gpt-6-1-sol', name: 'GPT 6.1 Sol', company: 'OpenAI' },
  { id: 'deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash', company: 'DeepSeek' },
  { id: 'glm-5-3', name: 'GLM 5.3', company: 'Zhipu' },
  { id: 'kimi-k3-1-pro', name: 'Kimi K3.1 Pro', company: 'Moonshot' },
] as const;

const PROVIDER_ORDER = ['cpa-codex', 'openai-codex', 'cpa-claude', 'anthropic', 'claude-cpa', 'kimi-coding', 'deepseek-official', 'deepseek', 'zai-coding-cn', 'minimax-cn', 'xiaomi-token-plan-cn'];
const VENDOR_PREFIX = /^(?:devin|claude|anthropic|openai|moonshotai|moonshot|google|deepseek|zhipu|z-ai|minimax|xiaomi|cognition|alibaba|qwen|x-ai|xai|tencent|nvidia)\//;
const slug = (value: string) => value.trim().toLowerCase().replace(/[\s_.]+/g, '-').replace(/-+/g, '-');
export const sourceKey = (provider: string, model: string) => JSON.stringify([provider, model]);

function companyOf(id: string, name: string): string {
  const value = `${id} ${name}`.toLowerCase();
  for (const [pattern, company] of [
    [/claude/, 'Anthropic'], [/gemini/, 'Google'], [/(?:^|[\s/-])gpt|^o[1-9](?:-|\b)/, 'OpenAI'],
    [/deepseek/, 'DeepSeek'], [/kimi|^k[23](?:[.-])/, 'Moonshot'], [/\bglm/, 'Zhipu'], [/minimax/, 'MiniMax'],
    [/mimo|xiaomi/, 'Xiaomi'], [/^swe[-_]/, 'Cognition'], [/qwen/, 'Alibaba'], [/grok/, 'xAI'], [/hunyuan|^hy[0-9]/, 'Tencent'],
  ] as const) if (pattern.test(value)) return company;
  return 'Other';
}

/** Display identity is independent of which registered routes may be selected. */
export function displayIdentity(provider: string, modelId: string, advertisedName?: string, advertisedDisplayName?: string): { id: string; company: string; name: string; account?: string } {
  const account = isCpaClaudePool(provider) || provider === 'claude-cpa' ? cpaModelAccount(modelId.trim().toLowerCase())?.toUpperCase() : undefined;
  const model = { id: modelId, name: advertisedName || modelId };
  const raw = cpaBaseModel(model.id.trim().toLowerCase()).replace(VENDOR_PREFIX, '');
  let id = slug(raw).replace(/^k(\d)/, 'kimi-k$1');
  if (/^gemini-4-argon-(low|medium|high)$/.test(id)) id = 'gemini-4-argon';
  if (id.startsWith('claude-')) id = id.replace(/-\d{8}$/, '');
  // A versionless gateway alias is only promoted when its advertised name
  // explicitly identifies that version. Numeric, fast and context variants stay distinct.
  let promotedByName = false;
  if (id === 'deepseek-flash' && /^deepseek-v4-1-flash(?:-1017)?$/.test(slug(model.name))) { id = 'deepseek-v4-1-flash'; promotedByName = true; }
  const known = FEATURED_MODELS.find(model => model.id === id);
  // The canonical identity outranks advertised alias names; a promotion that itself
  // relied on the advertised name keeps that evidence, and unknown models keep
  // their exact wire id instead of a fabricated display name.
  const supplied = [advertisedDisplayName, advertisedName].find(name => typeof name === 'string' && name.trim() && name.trim() !== modelId.trim());
  const name = known && !promotedByName ? known.name : supplied?.trim().split(/\s+·\s+/)[0]?.trim() ?? known?.name ?? unprefixedModelId(modelId.trim());
  return { id, company: known?.company ?? companyOf(raw, model.name), name, ...(account ? { account } : {}) };
}

const COMPANY_PROVIDERS: Record<string, readonly string[]> = {
  Google: ['antigravity', 'devin'], Cognition: ['devin'], OpenAI: ['cpa-codex', 'openai-codex'], Anthropic: ['cpa-claude', 'anthropic', 'claude-cpa'],
  Moonshot: ['kimi-coding'], Zhipu: ['zai-coding-cn'], DeepSeek: ['deepseek-official', 'deepseek'],
  MiniMax: ['minimax-cn'], Xiaomi: ['xiaomi-token-plan-cn'],
};

function allowedSource(provider: string, model: CatalogModel): boolean {
  // Directory registration is the source of available channels. Keep explicit custom
  // providers visible; CPA's physical cards remain behind one pool alias.
  if ((isCpaClaudePool(provider) || provider === 'claude-cpa') && Boolean(cpaModelAccount(model.id))) return false;
  return true;
}

function providerRank(provider: string, company: string): number {
  const preferred = COMPANY_PROVIDERS[company]?.indexOf(provider) ?? -1;
  if (preferred >= 0) return preferred;
  const rank = PROVIDER_ORDER.indexOf(provider);
  return rank >= 0 ? 10 + rank : 50;
}

export function buildCanonicalGroups(groups: readonly ModelProviderGroup[]): CanonicalModelGroup[] {
  const result = new Map<string, CanonicalModelGroup>();
  const seen = new Set<string>();
  for (const provider of groups) for (const model of provider.models) {
    // Legacy wire IDs remain callable, but the unified model owns the picker entry.
    if (provider.id === 'antigravity' && /^gemini-4-argon-(low|medium|high)$/.test(model.id) && provider.models.some(candidate => candidate.id === 'gemini-4-argon')) continue;
    const key = sourceKey(provider.id, model.id);
    if (seen.has(key) || !allowedSource(provider.id, model)) continue;
    seen.add(key);
    const canonical = displayIdentity(provider.id, model.id, model.name, model.displayName);
    // Unknown IDs from unrelated companies must never collapse into one model.
    const identityKey = `${canonical.company}/${canonical.id}`;
    // Directory rows derive a readable name for unlabelled unknown models;
    // identity displays (badges, triggers) keep the raw wire id.
    const rawName = unprefixedModelId(model.id.trim());
    const derived = modelDisplayName(model.id);
    const group = result.get(identityKey) ?? { ...canonical, name: canonical.name !== rawName ? canonical.name : derived, id: FEATURED_MODELS.some(model => model.id === canonical.id) ? canonical.id : identityKey, sources: [] };
    // An explicit label from any source outranks an earlier generated label.
    if (canonical.name !== rawName && canonical.name !== derived && !group.sources.some(source => {
      const other = displayIdentity(source.provider, source.model.id, source.model.name, source.model.displayName).name;
      return other !== unprefixedModelId(source.model.id.trim()) && other !== modelDisplayName(source.model.id);
    })) group.name = canonical.name;
    // Legacy AGY effort IDs remain distinct channels even when capabilities agree.
    const argonEffort = provider.id === 'antigravity' ? /^gemini-4-argon-(low|medium|high)$/.exec(model.id)?.[1] : undefined;
    const providerName = `${providerDisplayName(provider.id, provider)}${argonEffort ? ` · ${argonEffort[0]!.toUpperCase()}${argonEffort.slice(1)}` : ''}`;
    group.sources.push({ key, provider: provider.id, providerName, model });
    result.set(identityKey, group);
  }
  for (const group of result.values()) group.sources.sort((a, b) => providerRank(a.provider, group.company) - providerRank(b.provider, group.company) || a.providerName.localeCompare(b.providerName) || a.model.id.localeCompare(b.model.id, undefined, { numeric: true }));
  return [...result.values()].sort((a, b) => COMPANY_ORDER.indexOf(a.company) - COMPANY_ORDER.indexOf(b.company) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/**
 * Map a session selection onto the catalog route the picker can show and edit.
 * The native `modelSelection.next` falls back to the last request header, and the
 * CPA scheduler records that header as the physical card route `cpaN/<alias>`.
 * Physical cards are not catalog sources (see `allowedSource`), so a card route
 * resolves to the same provider's registered pool alias; the card stays in the
 * actual-route label. Non-card routes, and cards whose alias is not registered, are returned unchanged.
 * @param groups - canonical picker groups built from the catalog.
 * @param selection - current session selection, possibly a physical CPA route.
 * @returns the selection with a CPA card route replaced by its catalog alias.
 */
export function catalogSelection<T extends ModelSelection | null | undefined>(groups: readonly CanonicalModelGroup[], selection: T): T {
  if (!selection || (!isCpaClaudePool(selection.provider) && selection.provider !== 'claude-cpa') || !cpaModelAccount(selection.model)) return selection;
  const alias = cpaBaseModel(selection.model);
  const registered = groups.some(group => group.sources.some(source => source.provider === selection.provider && source.model.id === alias));
  return registered ? { ...selection, model: alias } : selection;
}

export function displayGroupForSelection(groups: readonly CanonicalModelGroup[], selection?: ModelSelection | null): CanonicalModelGroup | undefined {
  if (!selection) return undefined;
  // Preserve catalog-only alias evidence (for example, a versioned DeepSeek name).
  const exact = groups.find(group => group.sources.some(source => source.provider === selection.provider && source.model.id === selection.model));
  if (exact) return exact;
  const current = displayIdentity(selection.provider, selection.model);
  return groups.find(group => group.sources.some(source => {
    const identity = displayIdentity(source.provider, source.model.id, source.model.name, source.model.displayName);
    return identity.id === current.id && identity.company === current.company;
  }));
}

/** Projection effort wins; physical CPA routes inherit only their own provider's alias metadata. */
export function displayEffortForSelection(groups: readonly CanonicalModelGroup[], selection: ModelSelection | null, preferences: ModelPreferences): string | undefined {
  if (!selection) return undefined;
  if (selection.reasoningEffort !== undefined) return selection.reasoningEffort;
  const group = displayGroupForSelection(groups, selection);
  const identity = displayIdentity(selection.provider, selection.model);
  const source = group?.sources.find(source => source.provider === selection.provider && source.model.id === selection.model)
    ?? group?.sources.find(source => source.provider === selection.provider && displayIdentity(source.provider, source.model.id, source.model.name, source.model.displayName).id === identity.id);
  return source ? preferences.efforts[source.key] ?? source.model.reasoning?.defaultEffort : undefined;
}

export function searchCanonicalGroups(groups: readonly CanonicalModelGroup[], query: string): CanonicalModelGroup[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const providers = words.filter(word => word.startsWith('@')).map(word => word.slice(1));
  const names = words.filter(word => !word.startsWith('@'));
  return groups.flatMap(group => {
    const sources = group.sources.filter(source => providers.every(word => `${source.provider} ${source.providerName}`.toLowerCase().includes(word)));
    const searchable = `${group.company} ${group.name} ${group.id} ${sources.map(source => `${source.provider} ${source.providerName} ${source.model.id} ${source.model.name ?? ''} ${source.model.displayName ?? ''} ${modelDisplayName(source.model.id, source.model)}`).join(' ')}`.toLowerCase();
    return sources.length && names.every(word => searchable.includes(word)) ? [{ ...group, sources }] : [];
  });
}

export function defaultModelPreferences(): ModelPreferences {
  return { version: 1, starred: FEATURED_MODELS.map(model => model.id), sources: {}, efforts: {} };
}

export function normalizeModelPreferences(value: unknown): ModelPreferences {
  if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1) return defaultModelPreferences();
  const input = value as Partial<ModelPreferences>;
  const pairs = (value: unknown): Record<string, string> => !value || typeof value !== 'object' || Array.isArray(value) ? {} : Object.fromEntries(Object.entries(value).filter(([key, value]) => key.length < 500 && typeof value === 'string' && value.length < 500).slice(0, 1000));
  const sources = Object.fromEntries(Object.entries(pairs(input.sources)).filter(([, key]) => {
    try {
      const route: unknown = JSON.parse(key);
      return Array.isArray(route) && route.length === 2 && route.every(value => typeof value === 'string')
        && allowedSource(route[0], { id: route[1], name: route[1] });
    } catch { return false; }
  }));
  return { version: 1, starred: Array.isArray(input.starred) ? [...new Set(input.starred.filter(id => typeof id === 'string' && id.length < 300))].slice(0, 200) : FEATURED_MODELS.map(model => model.id), sources, efforts: pairs(input.efforts) };
}

export function preferredSource(group: CanonicalModelGroup, preferences: ModelPreferences, current?: ModelSelection | null): ModelSource | undefined {
  const sources = group.sources.filter(source => allowedSource(source.provider, source.model));
  // An explicit, still registered source wins. Defaults only fill an unchosen route.
  const remembered = sources.find(source => source.key === preferences.sources[group.id]);
  if (remembered) return remembered;
  const selected = sources.find(source => source.provider === current?.provider && source.model.id === current.model);
  if (selected) return selected;
  for (const provider of COMPANY_PROVIDERS[group.company] ?? []) {
    const source = sources.find(source => source.provider === provider);
    if (source) return source;
  }
  // Only already registered sources can be selected; never synthesize a paid route.
  return sources[0];
}

export function selectableEfforts(source: ModelSource): readonly { id: string; name: string }[] {
  return (source.model.reasoning?.efforts ?? []).filter(effort => !['off', 'none', 'disabled'].includes(effort.id.toLowerCase()));
}

export function beginModelChoice(group: CanonicalModelGroup): ModelChoiceDraft {
  if (!group.sources.length) throw new Error('modelUnavailable');
  return { model: group.id };
}

export function chooseModelSource(draft: ModelChoiceDraft, group: CanonicalModelGroup, key: string, preferences: ModelPreferences, current?: ModelSelection | null): ModelChoiceDraft {
  const source = group.sources.find(source => source.key === key);
  if (group.id !== draft.model || !source || !allowedSource(source.provider, source.model)) throw new Error('sourceUnavailable');
  const efforts = selectableEfforts(source);
  const currentEffort = current?.provider === source.provider && current.model === source.model.id ? current.reasoningEffort : undefined;
  const candidates = [currentEffort, preferences.efforts[key], source.model.reasoning?.defaultEffort, 'medium', efforts[0]?.id];
  const effort = candidates.find(id => id !== undefined && efforts.some(level => level.id === id));
  return { model: draft.model, source: key, effort };
}

export function selectionForDraft(draft: ModelChoiceDraft | null, groups: readonly CanonicalModelGroup[], defaultEffortOnly = false): ModelSelection {
  const source = groups.find(group => group.id === draft?.model)?.sources.find(source => source.key === draft?.source);
  if (!draft || !source || !allowedSource(source.provider, source.model)) throw new Error('sourceUnavailable');
  const choices = selectableEfforts(source);
  if (!defaultEffortOnly && choices.length && !choices.some(choice => choice.id === draft.effort)) throw new Error('effortUnavailable');
  return { provider: source.provider, model: source.model.id, ...(!defaultEffortOnly && choices.length ? { reasoningEffort: draft.effort } : {}) };
}

export function rememberModelChoice(preferences: ModelPreferences, groupId: string, selection: ModelSelection): ModelPreferences {
  const key = sourceKey(selection.provider, selection.model);
  return { ...preferences, sources: { ...preferences.sources, [groupId]: key }, efforts: selection.reasoningEffort === undefined ? { ...preferences.efforts } : { ...preferences.efforts, [key]: selection.reasoningEffort } };
}

/** A draft is inert until this final verb; cancellations and navigation never call the Host. */
export async function confirmModelChoice(draft: ModelChoiceDraft | null, groups: readonly CanonicalModelGroup[], onConfirm: (selection: ModelSelection) => void | Promise<void>, defaultEffortOnly = false): Promise<ModelSelection> {
  const selection = selectionForDraft(draft, groups, defaultEffortOnly);
  await onConfirm(selection);
  return selection;
}
