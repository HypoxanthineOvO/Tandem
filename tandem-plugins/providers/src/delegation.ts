/** Expert routing owns model choices, never credentials or the main Agent's stars. */
import { routeTransition } from './route-model-identity.js';
import { BUNDLED_ROUTING } from './default-data.js';
import { createHash } from 'node:crypto';
import { modelDisplayName } from './model-display-name.js';
import { roleRoutePolicy, modelFallbacks, retryPolicy, primaryRecheckMs, type FallbackPolicy, type RoleFallbackRule } from './fallback-policy.js';

import { EXPERT_ROLES, BUILTIN_V2_ROLES, LEGACY_ROLES, LEGACY_TIERS, ROLE_INFO, normalizeExpertRole, type ExpertRole } from './role-identity.js';
import { readRoleManual, roleManualAccessMismatch } from './role-manuals.js';
import { roleFallbackRule } from './fallback-policy.js';
export { EXPERT_ROLES, ROLE_INFO, normalizeExpertRole } from './role-identity.js';
export type { ExpertRole } from './role-identity.js';
export interface Target { provider: string; model: string; effort: string | null }
export interface Route extends Target { fallback: Target | null; onUnavailable?: 'fallback' | 'stop' }
export interface ExpertRouting { version: 2; roles: Record<ExpertRole, Route>; extraModels?: { provider: string; model: string }[]; legacyV1?: LegacyRoutingArchive }
export interface LegacyRoutingArchive { version: 1; roles: Record<string, Record<string, Route>>; extraModels?: { provider: string; model: string }[] }
/** Read-only recommendations; neither registry entries nor native pool authorization. */
export const DEFAULT_EXPERT_ROUTING: ExpertRouting = BUNDLED_ROUTING;
export interface DelegationModel { provider: string; model: string; name: string; displayName?: string; efforts: string[]; toolSchema?: 'explicit-non-strict' | 'provider-default'; execution?: 'external'; readonlyRoles?: 'reject' | 'trust-instructions'; catalogSource?: 'configured' }
export interface DelegationCatalog { models: DelegationModel[]; unavailableProviders?: string[] }
export interface DelegationIssue { code: DelegationCode; role?: ExpertRole; target?: 'primary' | 'fallback' }
export interface RoleView {
  id: ExpertRole; label: string; access: 'read' | 'write';
  intendedAccess: 'read' | 'write';
  /** Role access is enforced by native preset during delegation; Teams policies are reported separately. */
  accessScope: 'teams-policy' | 'guidance-only' | 'mixed' | 'native-preset'; teamPolicies: string[];
}
export interface DelegationView {
  fallbackPolicy?: Pick<FallbackPolicy, 'roles' | 'gpt' | 'other'>;
  revision: string; config: ExpertRouting; roles: RoleView[]; models: DelegationModel[];
  issues: DelegationIssue[];
  sync: { state: 'ready' | 'needs-save' | 'blocked' | 'out-of-sync'; codes: DelegationCode[] };
}
export interface DelegationPatch { revision: string; config: ExpertRouting }
export type DelegationCode =
  | 'delegationInvalidInput' | 'delegationModelMissing' | 'delegationEffortUnsupported'
  | 'delegationFallbackEffortUnsupported' | 'delegationConflict' | 'delegationApplyFailed'
  | 'delegationInconsistent' | 'delegationUnavailable' | 'delegationLocked' | 'delegationBusy'
  | 'delegationSourceMissing' | 'delegationLegacyRouterActive' | 'delegationCatalogUnavailable'
  | 'delegationRuntimeMismatch' | 'delegationActiveTeams' | 'delegationManualAccessMismatch' | 'delegationExternalUnsupported';
export class DelegationError extends Error {
  constructor(readonly code: DelegationCode, readonly issues: DelegationIssue[] = []) {
    super(code); this.name = 'DelegationError';
  }
}

export type PathOp = { op: 'set'; path: readonly string[]; value: unknown } | { op: 'unset'; path: readonly string[] };
export interface NamespaceSnapshot {
  ns: string; revision: number; value: Record<string, unknown>;
  /** Exact opaque generation identity when an ordinary Config has no native Settings revision. */
  versionToken?: string;
  /** Raw profile overrides are required for lossless rollback (not a redacted UI copy). */
  user: Record<string, unknown>; base?: Record<string, unknown>;
  writable?: boolean;
  /** Paths shadowed by a home/CLI overlay; populated by the host's config-editor inspection. */
  blockedPaths?: readonly (readonly string[])[];
}
export interface LegacyRouterRow { provider: string; model: string; description: string; reasoningEffort?: string }
export interface DelegationSnapshot {
  source: NamespaceSnapshot; pool: NamespaceSnapshot; teams?: NamespaceSnapshot;
  legacyRoutes?: readonly LegacyRouterRow[];
  legacyRouterActive?: boolean;
}
export interface NamespaceChange {
  kind: 'pool' | 'teams' | 'source'; ns: string; expectedRevision: number;
  ops: PathOp[]; rollback: PathOp[];
}
export interface DelegationPlan { config: ExpertRouting; allowedModels: { provider: string; model: string }[]; guide: string; changes: NamespaceChange[] }
export interface DelegationHost {
  read(): Promise<DelegationSnapshot>;
  /** `fresh` bypasses a read cache; saves always request a fresh catalog. */
  catalog(signal?: AbortSignal, options?: { fresh?: boolean }): Promise<DelegationCatalog>;
  /** Use ctx.settings.mutate(ns, ops, expectedRevision), never file replacement. */
  mutate(ns: string, ops: readonly PathOp[], expectedRevision: number, expectedVersionToken?: string): Promise<void>;
  /** Optional early refusal for unsupported, nonvolatile or overlay-shadowed paths. */
  preflight?(changes: readonly NamespaceChange[]): Promise<void>;
  /** The host may suspend new delegation while a multi-namespace write is in progress. */
  onState?(state: 'ready' | 'applying' | 'inconsistent'): void;
}

const MANAGED_PROFILES = ['research', 'code', 'ui'] as const;
const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch']);
const START = '[VSP expert routing]';
const END = '[/VSP expert routing]';
const LEGACY_START = '成员按各自专家角色绑定独立模型。';
const LEGACY_END = '备用模型只采用已配置来源；在计划面板可以审阅与修改。';

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function object(value: unknown): Record<string, unknown> { return record(value) ? value : {}; }
function strict(value: unknown, keys: readonly string[], required: readonly string[] = keys): Record<string, unknown> {
  if (!record(value) || Object.keys(value).some(key => !keys.includes(key)) || required.some(key => !Object.hasOwn(value, key))) {
    throw new DelegationError('delegationInvalidInput');
  }
  return value;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 256 || /\s|[\u0000-\u001f\u007f]/u.test(value)) {
    throw new DelegationError('delegationInvalidInput');
  }
  return value;
}
function effort(value: unknown): string | null { return value === null ? null : id(value); }
function parseTarget(value: unknown): Target {
  const data = strict(value, ['provider', 'model', 'effort']);
  return { provider: id(data.provider), model: id(data.model), effort: effort(data.effort) };
}
function parseRoute(value: unknown): Route {
  const data = strict(value, ['provider', 'model', 'effort', 'fallback', 'onUnavailable'], ['provider', 'model', 'effort', 'fallback']);
  if (data.onUnavailable !== undefined && data.onUnavailable !== 'fallback' && data.onUnavailable !== 'stop') throw new DelegationError('delegationInvalidInput');
  return { provider: id(data.provider), model: id(data.model), effort: effort(data.effort), fallback: data.fallback === null ? null : parseTarget(data.fallback), ...(data.onUnavailable === undefined ? {} : { onUnavailable: data.onUnavailable }) };
}
/** Deterministic v1 import: dropped tiers remain selectable models, including their fallbacks. */
export function migrateV1Routing(value: unknown): ExpertRouting {
  const data = strict(value, ['version', 'roles', 'extraModels'], ['version', 'roles']);
  if (data.version !== 1) throw new DelegationError('delegationInvalidInput');
  const raw = strict(data.roles, LEGACY_ROLES, ['explore', 'coder', 'frontend', 'plan', 'reviewer', 'consultant']);
  const old: Record<string, Record<string, Route>> = {};
  for (const role of LEGACY_ROLES) {
    if (!Object.hasOwn(raw, role)) continue;
    const branches = strict(raw[role], LEGACY_TIERS, ['default']); old[role] = {};
    for (const tier of LEGACY_TIERS) if (Object.hasOwn(branches, tier)) old[role]![tier] = parseRoute(branches[tier]);
  }
  const result: ExpertRouting = structuredClone(DEFAULT_EXPERT_ROUTING);
  const selected: Record<ExpertRole, [string, string]> = {
    'executor-light': ['explore', 'default'], executor: ['coder', 'default'],
    mentor: old.coder?.hard ? ['coder', 'hard'] : ['plan', 'default'],
    reviewer: ['reviewer', 'default'], consultant: ['consultant', 'default'], writer: ['writing', 'default'],
    frontend: ['frontend', 'default'], media: ['media', 'default'], computer: ['computer', 'default'],
  };
  for (const role of BUILTIN_V2_ROLES) { const [name, tier] = selected[role]!; if (old[name]?.[tier]) result.roles[role] = old[name]![tier]!; }
  const extra = new Map<string, { provider: string; model: string }>();
  if (data.extraModels !== undefined) {
    if (!Array.isArray(data.extraModels) || data.extraModels.length > 128) throw new DelegationError('delegationInvalidInput');
    for (const value of data.extraModels) { const row = strict(value, ['provider', 'model']); const target = { provider: id(row.provider), model: id(row.model) }; extra.set(modelKey(target), target); }
  }
  for (const name of LEGACY_ROLES) for (const tier of LEGACY_TIERS) {
    const route = old[name]?.[tier];
    if (!route || Object.values(selected).some(([n, t]) => n === name && t === tier)) continue;
    for (const target of [route, route.fallback]) if (target) extra.set(modelKey(target), { provider: target.provider, model: target.model });
  }
  if (extra.size) result.extraModels = [...extra.values()];
  // Retain all tier fields and the original extras, not only the lossy selectable projection.
  result.legacyV1 = { version: 1, roles: structuredClone(old), ...(data.extraModels === undefined ? {} : { extraModels: structuredClone(data.extraModels) as LegacyRoutingArchive['extraModels'] }) };
  return result;
}
export function parseExpertRouting(value: unknown): ExpertRouting {
  const data = strict(value, ['version', 'roles', 'extraModels', 'legacyV1'], ['version', 'roles']);
  if (data.version === 1) return migrateV1Routing(data);
  if (data.version !== 2) throw new DelegationError('delegationInvalidInput');
  const roles = object(data.roles);
  if (!Object.keys(roles).length) throw new DelegationError('delegationInvalidInput');
  const result = { version: 2, roles: {} } as ExpertRouting;
  for (const role of Object.keys(roles)) { if (!normalizeExpertRole(role)) throw new DelegationError('delegationInvalidInput'); result.roles[role] = parseRoute(roles[role]); }
  if (data.legacyV1 !== undefined) result.legacyV1 = migrateV1Routing(data.legacyV1).legacyV1;
  if (data.extraModels !== undefined) {
    if (!Array.isArray(data.extraModels) || data.extraModels.length > 256) throw new DelegationError('delegationInvalidInput');
    result.extraModels = data.extraModels.map(value => { const item = strict(value, ['provider', 'model']); return { provider: id(item.provider), model: id(item.model) }; });
    if (new Set(result.extraModels.map(modelKey)).size !== result.extraModels.length) throw new DelegationError('delegationInvalidInput');
  }
  return result;
}
export function parseDelegationPatch(value: unknown): DelegationPatch {
  const data = strict(value, ['revision', 'config']);
  if (typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/u.test(data.revision)) throw new DelegationError('delegationInvalidInput');
  return { revision: data.revision, config: parseExpertRouting(data.config) };
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
function same(a: unknown, b: unknown): boolean { return canonical(a) === canonical(b); }
function at(value: unknown, path: readonly string[]): { exists: boolean; value?: unknown } {
  let current = value;
  for (const key of path) {
    if ((!record(current) && !Array.isArray(current)) || !Object.hasOwn(current, key)) return { exists: false };
    current = (current as Record<string, unknown>)[key];
  }
  return { exists: true, value: current };
}
function allRoutes(config: ExpertRouting): { role: ExpertRole; route: Route }[] {
  return Object.entries(config.roles).map(([role, route]) => ({ role, route }));
}
function modelKey(target: { provider: string; model: string }): string { return `${target.provider}\0${target.model}`; }

/** No catalog errors, adapter metadata, API keys or private source paths cross this projection. */
export function safeCatalog(value: DelegationCatalog): DelegationCatalog {
  const models: DelegationModel[] = []; const seen = new Set<string>();
  for (const item of value.models) {
    const provider = id(item.provider); const model = id(item.model); const key = modelKey({ provider, model });
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({ provider, model, name: modelDisplayName(model, { name: typeof item.name === 'string' ? item.name.slice(0, 256) : undefined, displayName: typeof item.displayName === 'string' ? item.displayName.slice(0, 256) : undefined }), efforts: [...new Set(item.efforts.map(id))], ...(item.execution === 'external' ? { execution: 'external' as const, readonlyRoles: item.readonlyRoles === 'trust-instructions' ? 'trust-instructions' as const : 'reject' as const, catalogSource: 'configured' as const } : {}) });
  }
  return { models, unavailableProviders: [...new Set((value.unavailableProviders ?? []).map(id))] };
}
export function validateRouting(config: ExpertRouting, models: readonly DelegationModel[]): DelegationIssue[] {
  const catalog = new Map(models.map(model => [modelKey(model), model])); const issues: DelegationIssue[] = [];
  for (const { role, route } of allRoutes(config)) {
    for (const [target, choice] of [['primary', route], ['fallback', route.fallback]] as const) {
      if (!choice) continue;
      const entry = catalog.get(modelKey(choice));
      if (!entry) issues.push({ code: 'delegationModelMissing', role, target });
      if (entry?.execution === 'external' && (target === 'fallback' || (ROLE_INFO[role]?.access === 'read' && entry.readonlyRoles !== 'trust-instructions') || route.fallback !== null || route.onUnavailable === 'fallback')) issues.push({ code: 'delegationExternalUnsupported', role, target });
      if (target === 'fallback' && choice.effort !== null) issues.push({ code: 'delegationFallbackEffortUnsupported', role, target });
      else if (entry && choice.effort !== null && !entry.efforts.includes(choice.effort)) issues.push({ code: 'delegationEffortUnsupported', role, target });
      if (target === 'fallback' && same(choice, { provider: route.provider, model: route.model, effort: route.effort })) {
        issues.push({ code: 'delegationInvalidInput', role, target });
      }
    }
  }
  for (const choice of config.extraModels ?? []) if (!catalog.has(modelKey(choice))) issues.push({ code: 'delegationModelMissing' });
  return issues;
}
export function allowedExpertModels(config: ExpertRouting, policy: FallbackPolicy = {}): { provider: string; model: string }[] {
  const routes = new Map<string, { provider: string; model: string }>();
  for (const { route } of allRoutes(config)) for (const target of [route, route.fallback]) {
    if (target) routes.set(modelKey(target), { provider: target.provider, model: target.model });
  }
  for (const target of config.extraModels ?? []) routes.set(modelKey(target), { provider: target.provider, model: target.model });
  // Preserve every declared global dependency, even while its directory is temporarily unavailable.
  const chains = [policy.gpt?.terra ?? [], policy.gpt?.other ?? [], policy.other ?? []];
  for (const role of Object.keys(config.roles)) {
    const rule = roleFallbackRule(policy, role);
    chains.push(rule.gemini ?? [], rule.opus ?? []);
    chains.push(modelFallbacks(config.roles[role], policy, { role, source: 'delegation' }, roleRoutePolicy(config.roles[role])));
  }
  for (const chain of chains) for (const target of chain) routes.set(modelKey(target), { provider: target.provider, model: target.model });
  return [...routes.values()];
}
/** Structured dispatch: identity is carried independently of the chosen model. */
export function expertDelegation(config: ExpertRouting, input: unknown, legacyTier?: unknown) {
  const role = normalizeExpertRole(input, legacyTier);
  if (!role) throw new DelegationError('delegationInvalidInput');
  const route = config.roles[role];
  if (!route) throw new DelegationError('delegationSourceMissing');
  return { identity: { role, source: 'delegation' as const }, route };
}
export { roleRoutePolicy } from './fallback-policy.js';
/** Model-visible guidance contains responsibilities, never configured model/source tables. */
export function expertRoutingGuide(config: { roles: Record<string, unknown> }, _policy: FallbackPolicy = {}, roleManualDir?: string, _delegateTool = false, _externalProviders: ReadonlySet<string> = new Set()): string {
  return [START,
    '按任务难度选角色，不按任务重要性；不凑齐角色。明确步骤的机械工作用轻量执行者，跨文件实现用执行者，同一工程问题反复卡住再升级导师。',
    '派活写清范围、输入、权限与验收。按当前会话提供的动作选择角色；模型与来源按需查目录，省略时采用当前推荐。',
    '任务权限由宿主校验。需要强制只读时，选具备相应能力的目标。推荐不是准入限制。',
    '审查按阶段集中做：阶段工作合并后一次整体审查，集中修复高优先级问题；不为单个小修另派审查。',
    '重试和来源切换由配置执行；临时失败与排队期间不要另开替代代理。实际模型回执与备用接手属于运行事实，配置不能替代回执。',
    ...Object.keys(config.roles).map(role => {
      const info = ROLE_INFO[role];
      // The manual's when-to-use is the primary dispatch guidance; the bundled
      // description is the fallback. The guide itself never appends provider/model.
      const manual = readRoleManual(role, roleManualDir);
      return `${role} (${info?.label ?? role}) [${info?.access === 'read' ? '只读' : '可写'}] — ${manual?.whenToUse ?? info?.description ?? ''}${manual ? `；交接：${manual.briefNeeds}` : ''}。`;
    }), END,
  ].join('\n');
}
/** Remove only complete, standalone Host-managed guide sections from prompt text. */
export function stripManagedExpertGuide(text: string): string {
  const cleaned = text.replace(/^\[VSP expert routing\]\r?\n[\s\S]*?^\[\/VSP expert routing\](?:\r?\n|$)/gmu, '');
  return cleaned === text || cleaned.trim() ? cleaned : '';
}

function protocol(previous: unknown): string {
  const text = typeof previous === 'string' ? previous : '';
  const stripped = stripManagedExpertGuide(text);
  const first = stripped.indexOf(LEGACY_START);
  const last = first < 0 ? -1 : stripped.indexOf(LEGACY_END, first + LEGACY_START.length);
  if (last >= 0) return (stripped.slice(0, first) + stripped.slice(last + LEGACY_END.length)).trim();
  return stripped === text ? text : stripped.trim();
}

/** Import only the six explicit role/tier annotations, not arbitrary VSPi runtime state. */
export function migrateLegacyRouting(rows: readonly LegacyRouterRow[], teamsValue: Record<string, unknown>): ExpertRouting {
  const roles: Record<string, Record<string, Route>> = Object.fromEntries(LEGACY_ROLES.map(role => [role, {}]));
  for (const row of rows) {
    for (const match of (typeof row.description === 'string' ? row.description : '').matchAll(/\b(explore|coder|frontend|plan|reviewer|consultant)\/(default|fast|hard|mid|high)\b/gu)) {
      const role = match[1]!; const tier = match[2]!;
      const next: Route = { provider: row.provider, model: row.model, effort: row.reasoningEffort ?? null, fallback: null };
      if (roles[role]![tier] && !same(roles[role]![tier], next)) throw new DelegationError('delegationInvalidInput');
      roles[role]![tier] = next;
    }
  }
  for (const role of LEGACY_ROLES) {
    if (!roles[role]!.default && ['media', 'computer', 'writing'].includes(role)) { delete roles[role]; continue; }
    const route = roles[role]!.default;
    if (!route) throw new DelegationError('delegationSourceMissing');
    const backups = new Map<string, Target>();
    for (const profileName of MANAGED_PROFILES) {
      const profile = object(object(teamsValue.profiles)[profileName]);
      for (const member of Array.isArray(profile.members) ? profile.members : []) {
        const m = object(member); const fallback = object(m.fallback);
        if (m.name === role && m.provider === route.provider && m.model === route.model && Object.keys(fallback).length) {
          if (fallback.effort != null || fallback.reasoning_effort != null) throw new DelegationError('delegationFallbackEffortUnsupported');
          const target = { provider: id(fallback.provider), model: id(fallback.model), effort: null };
          backups.set(modelKey(target), target);
        }
      }
    }
    if (backups.size > 1) throw new DelegationError('delegationInvalidInput');
    route.fallback = [...backups.values()][0] ?? null;
  }
  return parseExpertRouting({ version: 1, roles });
}
function configOf(snapshot: DelegationSnapshot): { config: ExpertRouting; imported: boolean; defaultedRoles: ExpertRole[] } {
  const value = snapshot.source.value.expertRouting;
  if (value !== null && value !== undefined) {
    const config = parseExpertRouting(value), legacy = config.legacyV1?.roles;
    const defaultedRoles = legacy ? (['writer', 'media', 'computer'] as const).filter(role => !legacy[role === 'writer' ? 'writing' : role]?.default) : [];
    return { config, imported: object(value).version === 1, defaultedRoles: [...defaultedRoles] };
  }
  if (!snapshot.legacyRoutes?.length) return { config: structuredClone(DEFAULT_EXPERT_ROUTING), imported: true, defaultedRoles: [...EXPERT_ROLES] };
  const config = migrateLegacyRouting(snapshot.legacyRoutes, snapshot.teams?.value ?? {});
  const legacy = config.legacyV1?.roles;
  return { config, imported: true, defaultedRoles: legacy ? (['writer', 'media', 'computer'] as const).filter(role => !legacy[role === 'writer' ? 'writing' : role]?.default) : [] };
}
export function delegationRevision(snapshot: DelegationSnapshot): string {
  return createHash('sha256').update(canonical({
    source: [snapshot.source.ns, snapshot.source.revision, snapshot.source.versionToken, snapshot.source.value.expertRouting],
    pool: [snapshot.pool.ns, snapshot.pool.revision, snapshot.pool.versionToken, snapshot.pool.value.enabled, snapshot.pool.value.allowedModels],
    ...(snapshot.teams === undefined ? {} : { teams: [snapshot.teams.ns, snapshot.teams.revision, snapshot.teams.versionToken, snapshot.teams.value.profiles, snapshot.teams.value.toolPolicies] }),
    legacy: [snapshot.legacyRouterActive ?? false, snapshot.legacyRoutes ?? []],
  })).digest('hex');
}
function samePool(value: unknown, expected: { provider: string; model: string }[]): boolean {
  if (!Array.isArray(value)) return false;
  return same(value.map(row => { const item = object(row); return { provider: item.provider, model: item.model }; }).sort((a, b) => modelKey(a as Target).localeCompare(modelKey(b as Target))), [...expected].sort((a, b) => modelKey(a).localeCompare(modelKey(b))));
}
function newChange(kind: NamespaceChange['kind'], snapshot: NamespaceSnapshot): NamespaceChange {
  return { kind, ns: snapshot.ns, expectedRevision: snapshot.revision, ops: [], rollback: [] };
}
function add(change: NamespaceChange, snapshot: NamespaceSnapshot, path: string[], value: unknown): void {
  const current = at(snapshot.value, path);
  if (same(current.value, value)) return;
  if (snapshot.writable === false || snapshot.blockedPaths?.some(block => block.every((part, index) => part === path[index]) || path.every((part, index) => part === block[index]))) {
    throw new DelegationError('delegationLocked');
  }
  if (value === undefined && at(snapshot.base, path).value !== undefined) throw new DelegationError('delegationLocked');
  const original = at(snapshot.user, path);
  change.ops.push(value === undefined ? { op: 'unset', path } : { op: 'set', path, value: structuredClone(value) });
  change.rollback.unshift(original.exists ? { op: 'set', path, value: structuredClone(original.value) } : { op: 'unset', path });
}

/** Only explicitly managed fields are edited. Other plugins, profiles, policies and stars survive. */
export function planDelegationUpdate(snapshot: DelegationSnapshot, input: ExpertRouting): DelegationPlan {
  const config = parseExpertRouting(input); const policy = object(snapshot.source.value.fallbackPolicy) as FallbackPolicy;
  const previous = configOf(snapshot);
  const existingPool = new Set((Array.isArray(snapshot.pool.value.allowedModels) ? snapshot.pool.value.allowedModels : []).map(object).filter(row => typeof row.provider === 'string' && typeof row.model === 'string').map(row => modelKey({ provider: String(row.provider), model: String(row.model) })));
  // A recommendation filled into missing config/legacy roles cannot authorize itself on Save.
  for (const role of previous.defaultedRoles) if (modelKey(config.roles[role]) === modelKey(DEFAULT_EXPERT_ROUTING.roles[role]) && !existingPool.has(modelKey(config.roles[role]))) throw new DelegationError('delegationSourceMissing', [{ code: 'delegationSourceMissing', role, target: 'primary' }]);
  const managed = new Set(allowedExpertModels(previous.config, policy).map(modelKey));
  const allowedModels = allowedExpertModels(config, policy);
  // Native pool entries not owned by the previous VSP closure remain independent extras.
  for (const value of Array.isArray(snapshot.pool.value.allowedModels) ? snapshot.pool.value.allowedModels : []) {
    const row = object(value);
    if (typeof row.provider !== 'string' || typeof row.model !== 'string') continue;
    const target = { provider: id(row.provider), model: id(row.model) };
    if (!managed.has(modelKey(target)) && !allowedModels.some(item => modelKey(item) === modelKey(target))) allowedModels.push(target);
  }
  const guide = expertRoutingGuide(config, object(snapshot.source.value.fallbackPolicy) as FallbackPolicy, typeof snapshot.source.value.roleManualDir === 'string' ? snapshot.source.value.roleManualDir : undefined, snapshot.source.value.delegateTool === true, new Set(Array.isArray(snapshot.source.value.externalProviders) ? snapshot.source.value.externalProviders.filter((value): value is string => typeof value === 'string') : []));
  const pool = newChange('pool', snapshot.pool); const teams = snapshot.teams && newChange('teams', snapshot.teams); const source = newChange('source', snapshot.source);
  add(pool, snapshot.pool, ['enabled'], true);
  if (!samePool(snapshot.pool.value.allowedModels, allowedModels)) add(pool, snapshot.pool, ['allowedModels'], allowedModels);
  if (snapshot.teams && teams) {
    const profiles = object(snapshot.teams.value.profiles);
    for (const profileName of MANAGED_PROFILES) {
      const profile = object(profiles[profileName]); const members = Array.isArray(profile.members) ? profile.members : [];
      let managed = false;
      for (let index = 0; index < members.length; index++) {
        const member = object(members[index]);
        const role = normalizeExpertRole(member.name);
        if (!role) continue;
        managed = true;
        const route = config.roles[role];
        if (!route) continue;
        const path = ['profiles', profileName, 'members', String(index)];
        add(teams, snapshot.teams, [...path, 'provider'], route.provider);
        add(teams, snapshot.teams, [...path, 'model'], route.model);
        add(teams, snapshot.teams, [...path, 'reasoning_effort'], route.effort ?? undefined);
        add(teams, snapshot.teams, [...path, 'fallback'], route.fallback ? { provider: route.fallback.provider, model: route.fallback.model } : undefined);
      }
      if (managed) add(teams, snapshot.teams, ['profiles', profileName, 'protocol'], protocol(profile.protocol));
    }
  }
  add(source, snapshot.source, ['expertRouting'], config);
  return { config, allowedModels, guide, changes: [pool, ...(teams ? [teams] : []), source].filter(change => change.ops.length) };
}
function roleViews(teams?: NamespaceSnapshot): RoleView[] {
  const profiles = object(teams?.value.profiles); const policies = object(teams?.value.toolPolicies);
  return EXPERT_ROLES.map(role => {
    const members = MANAGED_PROFILES.flatMap(name => { const rows = object(profiles[name]).members; return Array.isArray(rows) ? rows.filter(row => normalizeExpertRole(object(row).name) === role).map(object) : []; });
    const policyNames = [...new Set(members.flatMap(member => typeof member.tool_policy === 'string' ? [member.tool_policy] : []))];
    const readOnly = members.map(member => { const allow = object(policies[String(member.tool_policy)]).allow; return Array.isArray(allow) && allow.length > 0 && allow.every(name => typeof name === 'string' && READ_TOOLS.has(name)); });
    const intended = ROLE_INFO[role].access;
    const allRead = members.length > 0 && readOnly.every(Boolean);
    const access = intended;
    const accessScope = !members.length ? intended === 'read' ? 'native-preset' : 'guidance-only' : (intended === 'read' && !allRead) || (readOnly.some(Boolean) && !allRead) ? 'mixed' : 'teams-policy';
    return { id: role, label: ROLE_INFO[role].label, access, intendedAccess: intended, accessScope, teamPolicies: policyNames };
  });
}
function snapshotFor(snapshot: DelegationSnapshot, kind: NamespaceChange['kind']): NamespaceSnapshot { const value = snapshot[kind]; if (!value) throw new DelegationError('delegationUnavailable'); return value; }
function succeeded(snapshot: NamespaceSnapshot, ops: readonly PathOp[]): boolean {
  return ops.every(op => same(at(snapshot.value, op.path).value, op.op === 'set' ? op.value : at(snapshot.base, op.path).value));
}
function failureCode(error: unknown): DelegationCode {
  if (error instanceof DelegationError) return error.code;
  const data = error as { code?: unknown; message?: unknown } | null;
  if (data?.code === 'SETTINGS_CONFLICT') return 'delegationConflict';
  if (typeof data?.message === 'string' && /volatile|higher.priority|overrid|shadow|uneditable|not configurable/iu.test(data.message)) return 'delegationLocked';
  return 'delegationApplyFailed';
}

/** Enabled namespace CAS writes with guarded rollback; never claims success before effective read-back. */
export class DelegationController {
  private queue: Promise<void> = Promise.resolve();
  private applying = false;
  private inconsistent = false;
  constructor(readonly host: DelegationHost) {}

  private notify(state: 'ready' | 'applying' | 'inconsistent'): void {
    // Observer failure must not interrupt rollback or expose its private error.
    try { this.host.onState?.(state); } catch { /* state remains available through assertReady/get */ }
  }

  assertReady(): void {
    if (this.applying) throw new DelegationError('delegationBusy');
    if (this.inconsistent) throw new DelegationError('delegationInconsistent');
  }
  async get(signal?: AbortSignal): Promise<DelegationView> {
    try {
      const [snapshot, catalog] = await Promise.all([this.host.read(), this.host.catalog(signal)]);
      return this.view(snapshot, safeCatalog(catalog));
    } catch (error) { if (error instanceof DelegationError) throw error; throw new DelegationError('delegationUnavailable'); }
  }
  private view(snapshot: DelegationSnapshot, catalog: DelegationCatalog): DelegationView {
    const { config, imported } = configOf(snapshot); const issues = validateRouting(config, catalog.models);
    const manualDir = typeof snapshot.source.value.roleManualDir === 'string' ? snapshot.source.value.roleManualDir : undefined;
    for (const role of EXPERT_ROLES) if (roleManualAccessMismatch(readRoleManual(role, manualDir))) issues.push({ code: 'delegationManualAccessMismatch', role });
    const codes: DelegationCode[] = [];
    if (imported) codes.push('delegationSourceMissing');
    if (catalog.unavailableProviders?.length) issues.push({ code: 'delegationCatalogUnavailable' });
    if (snapshot.legacyRouterActive) codes.push('delegationLegacyRouterActive');
    try { if (planDelegationUpdate(snapshot, config).changes.length) codes.push('delegationRuntimeMismatch'); }
    catch (error) { codes.push(failureCode(error)); }
    if (this.applying) codes.push('delegationBusy');
    if (this.inconsistent) codes.push('delegationInconsistent');
    const blocked = codes.some(code => ['delegationLegacyRouterActive', 'delegationLocked', 'delegationBusy'].includes(code));
    const state = blocked ? 'blocked' : this.inconsistent || (!imported && codes.includes('delegationRuntimeMismatch')) ? 'out-of-sync' : imported ? 'needs-save' : 'ready';
    return { fallbackPolicy: Object.fromEntries(Object.entries(object(snapshot.source.value.fallbackPolicy)).filter(([key]) => ['roles', 'gpt', 'other'].includes(key))) as FallbackPolicy, revision: delegationRevision(snapshot), config, roles: roleViews(snapshot.teams), models: catalog.models, issues, sync: { state, codes: [...new Set(codes)] } };
  }
  async save(value: unknown, signal?: AbortSignal): Promise<DelegationView> {
    const input = parseDelegationPatch(value);
    const previous = this.queue; let release!: () => void;
    this.queue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await this.write(input, signal); }
    finally { release(); }
  }
  private async write(input: DelegationPatch, signal?: AbortSignal): Promise<DelegationView> {
    let before: DelegationSnapshot; let catalog: DelegationCatalog;
    try { before = await this.host.read(); catalog = safeCatalog(await this.host.catalog(signal, { fresh: true })); }
    catch (error) { if (error instanceof DelegationError) throw error; throw new DelegationError('delegationUnavailable'); }
    if (delegationRevision(before) !== input.revision) throw new DelegationError('delegationConflict');
    if (before.legacyRouterActive) throw new DelegationError('delegationLocked', [{ code: 'delegationLegacyRouterActive' }]);
    const previousResolution = configOf(before), previousConfig = previousResolution.config;
    const previousDeclarations = new Set(allRoutes(previousConfig).flatMap(({ route }) => [route, route.fallback].filter((target): target is Target => !!target)).concat((previousConfig.extraModels ?? []).map(target => ({ ...target, effort: null }))).map(modelKey));
    const issues = validateRouting(input.config, catalog.models).filter(issue => {
      if (issue.code !== 'delegationModelMissing') return true;
      if (issue.role && previousResolution.defaultedRoles.includes(issue.role)) return true;
      const target = issue.role ? issue.target === 'fallback' ? input.config.roles[issue.role].fallback : input.config.roles[issue.role] : undefined;
      if (target && issue.role) {
        const previous = issue.target === 'fallback' ? previousConfig.roles[issue.role].fallback : previousConfig.roles[issue.role];
        return !previous || modelKey(previous) !== modelKey(target) || previous.effort !== target.effort;
      }
      return (input.config.extraModels ?? []).some(target => !catalog.models.some(model => modelKey(model) === modelKey(target)) && !previousDeclarations.has(modelKey(target)));
    });
    if (issues.length) throw new DelegationError(issues[0]!.code, issues);
    const plan = planDelegationUpdate(before, input.config);
    try { await this.host.preflight?.(plan.changes); }
    catch (error) { throw new DelegationError(failureCode(error)); }
    if (signal?.aborted) throw new DelegationError('delegationApplyFailed');
    this.applying = true; this.notify('applying');
    const completed: { change: NamespaceChange; after: NamespaceSnapshot }[] = [];
    let active: NamespaceChange | undefined;
    let activeBefore: NamespaceSnapshot | undefined;
    try {
      for (const change of plan.changes) {
        if (signal?.aborted) throw new DelegationError('delegationApplyFailed');
        const current = await this.host.read();
        // Every untouched namespace must still match the initial snapshot.
        for (const kind of ['source', 'pool', ...(before.teams ? ['teams' as const] : [])] as const) {
          const own = completed.find(row => row.change.kind === kind);
          const expected = own?.after ?? before[kind];
          if (!expected || current[kind]?.revision !== expected.revision || current[kind]?.versionToken !== expected.versionToken) throw new DelegationError('delegationConflict');
        }
        active = change; activeBefore = snapshotFor(current, change.kind);
        await this.host.mutate(change.ns, change.ops, activeBefore.revision, activeBefore.versionToken);
        const after = snapshotFor(await this.host.read(), change.kind);
        if (!succeeded(after, change.ops)) throw new DelegationError('delegationInconsistent');
        completed.push({ change, after }); active = undefined; activeBefore = undefined;
      }
      const final = await this.host.read();
      if (planDelegationUpdate(final, input.config).changes.length || !same(configOf(final).config, input.config)) throw new DelegationError('delegationInconsistent');
      this.inconsistent = false; this.applying = false;
      return this.view(final, catalog);
    } catch (error) {
      let unsafe = false;
      if (active && activeBefore) {
        try {
          const observed = snapshotFor(await this.host.read(), active.kind);
          // A rejected call may have persisted or another writer may have won.
          // Without a successful receipt we cannot safely claim ownership.
          if (failureCode(error) !== 'delegationConflict'
            && (!same(observed.value, activeBefore.value) || !same(observed.user, activeBefore.user))) unsafe = true;
        } catch { unsafe = true; }
      }
      for (const { change, after } of completed.reverse()) {
        try {
          const current = snapshotFor(await this.host.read(), change.kind);
          if (current.revision !== after.revision || current.versionToken !== after.versionToken || !succeeded(current, change.ops)) { unsafe = true; continue; }
          await this.host.mutate(change.ns, change.rollback, current.revision, current.versionToken);
          const restored = snapshotFor(await this.host.read(), change.kind);
          if (!change.ops.every(op => same(at(restored.value, op.path).value, at(snapshotFor(before, change.kind).value, op.path).value)
            && same(at(restored.user, op.path), at(snapshotFor(before, change.kind).user, op.path)))) unsafe = true;
        } catch { unsafe = true; }
      }
      this.inconsistent = unsafe || failureCode(error) === 'delegationInconsistent';
      throw new DelegationError(this.inconsistent ? 'delegationInconsistent' : failureCode(error));
    } finally {
      this.applying = false;
      this.notify(this.inconsistent ? 'inconsistent' : 'ready');
    }
  }
}

/** Minimal structural seam implemented by ctx.llm; catalog is re-read on every save. */
export interface DelegationLlm {
  listProviders(): readonly { id: string }[];
  listModels(provider: string): Promise<readonly { provider: string; id: string; name?: string; displayName?: string }[]>;
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ provider: string; id: string; toolSchema?: 'explicit-non-strict' | 'provider-default'; reasoning?: { efforts: readonly { id: string }[] } }>;
}
export async function loadDelegationCatalog(llm: DelegationLlm, signal?: AbortSignal): Promise<DelegationCatalog> {
  const models: DelegationModel[] = []; const unavailable = new Set<string>();
  // Bound concurrent discovery; adapters may consult a remote dynamic catalog.
  const providers = llm.listProviders(); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, providers.length) }, async () => {
    while (cursor < providers.length) {
      signal?.throwIfAborted(); const provider = providers[cursor++]!.id;
      try {
        const rows = await llm.listModels(provider);
        // Model details within one provider are independent; resolve them in
        // bounded parallel batches instead of serially delaying the catalog.
        for (let offset = 0; offset < rows.length; offset += 8) {
          const details = await Promise.all(rows.slice(offset, offset + 8).map(async row => {
            signal?.throwIfAborted();
            try {
              const detail = await llm.resolveModelInfo(provider, row.id, signal);
              if (row.provider !== provider || detail.provider !== provider || detail.id !== row.id) throw new Error('Invalid catalog identity');
              return { failed: false as const, model: { provider, model: row.id, name: modelDisplayName(row.id, row), efforts: (detail.reasoning?.efforts ?? []).map(item => item.id), ...(detail.toolSchema ? { toolSchema: detail.toolSchema } : {}) } };
            }
            catch { signal?.throwIfAborted(); return { failed: true as const }; }
          }));
          for (const detail of details) {
            if (detail.failed) unavailable.add(provider);
            else models.push(detail.model);
          }
        }
      } catch { signal?.throwIfAborted(); unavailable.add(provider); }
    }
  }));
  return safeCatalog({ models, unavailableProviders: [...unavailable] });
}
