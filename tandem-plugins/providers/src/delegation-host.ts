import { resolveModelRouting, addCatalogModels } from './model-routing.js';
import { configureExpertRoles } from './role-identity.js';
import { externalRouteCatalog } from './external-routes.js';
import { DEFAULT_EXPERT_ROUTING } from './delegation.js';
/** Native Settings / ConfigEditor bridge. This module never writes configuration files. */
import { createHash } from 'node:crypto';
import { lstatSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { loadOptionalPatches, loadOverlayPatches, PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot';
import {
  DelegationController, DelegationError, normalizeExpertRole, expertRoutingGuide, loadDelegationCatalog,
  parseExpertRouting, type DelegationCatalog, type DelegationHost, type DelegationLlm, type DelegationSnapshot,
  type LegacyRouterRow, type NamespaceChange, type NamespaceSnapshot, type PathOp,
} from './delegation.js';

interface Entry {
  options: { id: string; name?: string; config?: Record<string, unknown> };
  fiber?: { uid?: unknown; config?: unknown; runtime?: unknown };
}
interface ConfigurationRow { entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }
interface Editor {
  entries(): Entry[];
  configuration(ids?: readonly string[]): ConfigurationRow[];
  edit(entry: Entry, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>): Promise<void>;
}
interface Settings {
  describe(options?: { redactSecrets?: boolean; namespaces?: readonly string[] }): { ns: string; revision: number; value: unknown; user?: unknown; base?: unknown }[];
  mutate(ns: string, ops: readonly PathOp[], expectedRevision: number): Promise<void>;
}
interface Profile { home: string; overlayPaths?: readonly string[]; overlays?: readonly unknown[] }
interface Workspaces { list(): readonly { path: string }[] }
interface Tools { guard(check: (exec: { name: string }) => string | undefined): () => void }
interface ListenerContext { on(event: string, listener: (exec: { name: string }, next: () => Promise<unknown>) => Promise<unknown>): () => void }
interface Captured {
  entry: Entry; fiber: Entry['fiber']; raw: Record<string, unknown>; snapshot: NamespaceSnapshot;
}
export interface DelegationHostOptions {
  /** Omit Teams entirely when the collaboration deployment disables it. Defaults to true. */
  syncTeams?: boolean;
  sourceNamespace?: string;
  poolNamespace?: string;
  teamsNamespace?: string;
  /** Isolated tests may supply in-memory high-priority patches. Production reads the native home layer. */
  homePatches?: () => readonly unknown[];
  /** Must synchronously fail closed. Default audits registered workspace team metadata. */
  assertNoTeams?: (config: Record<string, unknown>) => void;
  /** Fresh-catalog lifetime for reads; saves always bypass it. Zero disables caching. */
  catalogCacheMs?: number;
  /** Deployment-allowed external catalogs; never registered as LLM adapters. */
  externalModels?(): import('./delegation.js').DelegationModel[];
}

const PROFILES = ['research', 'code', 'ui'];
const MEMBER_FIELDS = ['provider', 'model', 'reasoning_effort', 'fallback'];
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
function at(value: unknown, path: readonly string[]): { exists: boolean; value?: unknown } {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return { exists: false };
    current = (current as Record<string, unknown>)[key];
  }
  return { exists: true, value: current };
}
function valueOf(field: unknown): unknown {
  if (field && typeof field === 'object' && typeof (field as { get?: unknown }).get === 'function') return (field as { get(): unknown }).get();
  return field;
}
function leafPaths(value: unknown, prefix: string[] = []): string[][] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, [...prefix, key]));
}
/** Include matching patch fields even when the override currently equals the profile value. */
export function shadowedPaths(patches: readonly unknown[], namespace: string): string[][] {
  const paths: string[][] = [];
  const walk = (row: unknown) => {
    if (Array.isArray(row)) { row.forEach(walk); return; }
    const patch = object(row);
    if (patch.id === namespace) {
      if (patch.disabled === true || patch.remove === true) paths.push([]);
      if (Object.hasOwn(patch, 'config')) paths.push(...leafPaths(patch.config));
    }
    if (Array.isArray(patch.insert)) patch.insert.forEach(walk);
    if (patch.group === true && Array.isArray(patch.config)) patch.config.forEach(walk);
  };
  patches.forEach(walk); return paths;
}
function shadowed(paths: readonly (readonly string[])[], path: readonly string[]): boolean {
  return paths.some(block => block.every((part, index) => part === path[index]) || path.every((part, index) => part === block[index]));
}
function applyOp(current: Record<string, unknown>, inherited: Record<string, unknown>, op: PathOp): void {
  let node: Record<string, unknown> | unknown[] = current;
  for (const part of op.path.slice(0, -1)) {
    let child = (node as Record<string, unknown>)[part];
    if (!child || typeof child !== 'object') { child = {}; (node as Record<string, unknown>)[part] = child; }
    node = child as Record<string, unknown>;
  }
  const key = op.path.at(-1)!;
  if (op.op === 'set') (node as Record<string, unknown>)[key] = structuredClone(op.value);
  else {
    const base = at(inherited, op.path);
    if (base.exists) (node as Record<string, unknown>)[key] = structuredClone(base.value);
    else delete (node as Record<string, unknown>)[key];
  }
}

/** A conservative lifecycle boundary: even a staged Team can be approved through a Web route. */
export function assertNoUnarchivedTeams(workspaces: Workspaces | undefined, config: Record<string, unknown>): void {
  if (!workspaces || typeof workspaces.list !== 'function') throw new DelegationError('delegationUnavailable');
  const stateDir = typeof config.stateDir === 'string' ? config.stateDir : '.agent-teams';
  let roots: readonly { path: string }[];
  try { roots = workspaces.list(); } catch { throw new DelegationError('delegationUnavailable'); }
  if (!Array.isArray(roots)) throw new DelegationError('delegationUnavailable');
  for (const workspace of roots) {
    if (!workspace || typeof workspace.path !== 'string') throw new DelegationError('delegationUnavailable');
    try {
      if (!statSync(workspace.path).isDirectory()) throw new DelegationError('delegationUnavailable');
      const root = join(workspace.path, stateDir);
      let entries;
      try { entries = readdirSync(root, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (entries.length > 1000) throw new DelegationError('delegationUnavailable');
      for (const entry of entries) {
        if (entry.isSymbolicLink()) throw new DelegationError('delegationUnavailable');
        if (!entry.isDirectory()) continue;
        const path = join(root, entry.name, 'team.json');
        let stat;
        try { stat = lstatSync(path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_000_000) throw new DelegationError('delegationUnavailable');
        const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
        const team = object(data);
        if (team.id !== entry.name || !Array.isArray(team.members) || !Array.isArray(team.tasks)) throw new DelegationError('delegationUnavailable');
        // Team deletion/archive is the native completion boundary. A running,
        // paused, completed-but-unarchived or staged Team must retain its owner.
        throw new DelegationError('delegationActiveTeams');
      }
    } catch (error) { if (error instanceof DelegationError) throw error; throw new DelegationError('delegationUnavailable'); }
  }
}

/** Read the current volatile source reference on every prompt assembly. */
export function getExpertRoutingGuide(ctx: Context, namespace = 'vsp-providers'): string {
  try {
    const editor = ctx.get('configEditor') as unknown as Editor | undefined;
    const entry = editor?.entries().find(row => row.options.id === namespace);
    const effective = object(entry?.fiber?.config);
    const providers = valueOf(effective.externalProviders);
    const raw = valueOf(effective.expertRouting);
    const resolution = resolveModelRouting(raw, valueOf(effective.modelRouting), object(valueOf(effective.fallbackPolicy)), () => raw ? parseExpertRouting(raw) : structuredClone(DEFAULT_EXPERT_ROUTING));
    addCatalogModels(resolution, externalRouteCatalog(ctx, Array.isArray(providers) ? providers : []));
    configureExpertRoles(resolution.expertRouting.roles);
    return expertRoutingGuide(resolution.expertRouting, object(valueOf(effective.fallbackPolicy)), typeof valueOf(effective.roleManualDir) === 'string' ? valueOf(effective.roleManualDir) as string : undefined, valueOf(effective.delegateTool) === true, new Set(Array.isArray(providers) ? providers.filter((value): value is string => typeof value === 'string') : []));
  } catch (error) { if (error instanceof DelegationError) throw error; throw new DelegationError('delegationUnavailable'); }
}

export interface HostDelegationController extends DelegationController {
  getGuide(): string;
  /** False while a save is applying or the namespaces are inconsistent; the guide text is then transient. */
  guideReady(): boolean;
  /** Returns paths owned by configuration layers above the profile. */
  blockedSourcePaths(): string[][];
}
export function createDelegationController(ctx: Context, options: DelegationHostOptions = {}): HostDelegationController {
  const syncTeams = options.syncTeams !== false;
  const sourceNs = options.sourceNamespace ?? 'vsp-providers';
  const poolNs = options.poolNamespace ?? 'subagent-model-selection-settings';
  const teamsNs = options.teamsNamespace ?? 'agent-teams';
  const editor = ctx.get('configEditor') as unknown as Editor | undefined;
  const settings = ctx.get('settings') as unknown as Settings | undefined;
  const llm = ctx.get('llm') as unknown as DelegationLlm | undefined;
  if (!editor || !settings || !llm) throw new DelegationError('delegationUnavailable');
  const captured = new Map<string, Captured>();
  const identities = new WeakMap<object, number>(); let sequence = 0;
  let teamGeneration: { token: string; revision: number } | undefined;
  const catalogTtlMs = options.catalogCacheMs ?? 30_000;
  let catalogCache: { at: number; value: DelegationCatalog } | undefined;
  let catalogInFlight: Promise<DelegationCatalog> | undefined;
  // Live provider additions (Settings volatile updates, adapter reloads, credential saves)
  // must reach the next delegation catalog read immediately; the TTL alone would hide new pairs for up to 30s.
  ctx.effect(() => {
    const clear = () => { catalogCache = undefined }
    const disposeVolatile = ctx.on('loader/volatile-update', clear)
    const disposeAdapters = ctx.on('llm/adapters-updated', clear)
    const rawEvents = ctx as unknown as { on(event: string, listener: () => void): () => void };
    const disposeCredRecord = rawEvents.on('credentials/record-updated', clear)
    const disposeCredRef = rawEvents.on('credentials/reference-updated', clear)
    return () => { disposeVolatile(); disposeAdapters(); disposeCredRecord(); disposeCredRef(); }
  }, 'VSP: delegation catalog follows live provider changes');
  const catalog = (signal?: AbortSignal, request?: { fresh?: boolean }): Promise<DelegationCatalog> => {
    if (!request?.fresh && catalogCache && Date.now() - catalogCache.at < catalogTtlMs) return Promise.resolve(catalogCache.value);
    if (catalogInFlight) return catalogInFlight;
    catalogInFlight = loadDelegationCatalog(llm, signal).then(value => {
      const catalog = { ...value, models: [...value.models, ...(options.externalModels?.() ?? [])] };
      catalogCache = { at: Date.now(), value: catalog }; return catalog;
    }).finally(() => { catalogInFlight = undefined; });
    return catalogInFlight;
  };
  let state: 'ready' | 'applying' | 'inconsistent' = 'ready'; let inFlightTeams = 0; let plansTeamChange = false;
  let guardInstalled = false;
  const identity = (value: object): number => { let id = identities.get(value); if (id === undefined) { id = ++sequence; identities.set(value, id); } return id; };
  const teamTool = (name: string) => syncTeams && name.startsWith('agent_teams_') && name !== 'agent_teams_status';
  const tools = ctx.get('tools') as unknown as Tools | undefined;
  if (tools && typeof tools.guard === 'function') {
    ctx.effect(() => tools.guard(exec => (state !== 'ready' && (teamTool(exec.name) || exec.name === 'subagent' || exec.name === 'subagent_fork' || exec.name === 'delegate' || exec.name === 'delegate_expert')) ? 'Expert routing is not ready; retry delegation after configuration is synchronized.' : undefined), 'VSP: expert configuration admission');
    const listener = (ctx as unknown as ListenerContext).on('tools/execute', async (exec, next) => {
      if (!teamTool(exec.name)) return next();
      if (state !== 'ready') throw new DelegationError('delegationBusy');
      inFlightTeams++;
      try { return await next(); } finally { inFlightTeams--; }
    });
    ctx.effect(() => listener, 'VSP: track team mutations'); guardInstalled = true;
  }
  let homePatchCache: { path: string; mtimeMs: number; size: number; patches: unknown[] } | undefined;
  const readOverlays = (profile: Profile): readonly unknown[] => {
    if (Array.isArray(profile.overlayPaths)) return profile.overlayPaths.flatMap(path => loadOverlayPatches('dsh', path));
    if (Array.isArray(profile.overlays)) return profile.overlays;
    throw new DelegationError('delegationUnavailable');
  };
  const higherPatches = async (): Promise<unknown[]> => {
    const profile = ctx.get('profileContext') as unknown as Profile | undefined;
    if (!profile || typeof profile.home !== 'string') throw new DelegationError('delegationUnavailable');
    try {
      const overlays = readOverlays(profile);
      if (options.homePatches) return [...(options.homePatches() ?? []), ...overlays];
      const patchPath = join(profile.home, PROFILE_PATCH_FILENAME);
      let info;
      try { info = await statAsync(patchPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          homePatchCache = { path: patchPath, mtimeMs: -1, size: -1, patches: [] };
          return [...overlays];
        }
        throw error;
      }
      if (!homePatchCache || homePatchCache.path !== patchPath || homePatchCache.mtimeMs !== info.mtimeMs || homePatchCache.size !== info.size) {
        homePatchCache = { path: patchPath, mtimeMs: info.mtimeMs, size: info.size, patches: loadOptionalPatches('dsh', patchPath) ?? [] };
      }
      return [...homePatchCache.patches, ...overlays];
    } catch { throw new DelegationError('delegationUnavailable'); }
  };
  const higherPatchesSync = (): unknown[] => {
    const profile = ctx.get('profileContext') as unknown as Profile | undefined;
    if (!profile || typeof profile.home !== 'string') throw new DelegationError('delegationUnavailable');
    try {
      const overlays = readOverlays(profile);
      if (options.homePatches) return [...(options.homePatches() ?? []), ...overlays];
      const patchPath = join(profile.home, PROFILE_PATCH_FILENAME);
      let info;
      try { info = statSync(patchPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          homePatchCache = { path: patchPath, mtimeMs: -1, size: -1, patches: [] };
          return [...overlays];
        }
        throw error;
      }
      if (!homePatchCache || homePatchCache.path !== patchPath || homePatchCache.mtimeMs !== info.mtimeMs || homePatchCache.size !== info.size) {
        homePatchCache = { path: patchPath, mtimeMs: info.mtimeMs, size: info.size, patches: loadOptionalPatches('dsh', patchPath) ?? [] };
      }
      return [...homePatchCache.patches, ...overlays];
    } catch { throw new DelegationError('delegationUnavailable'); }
  };
  const assertIdle = (config: Record<string, unknown>) => {
    if (!guardInstalled) throw new DelegationError('delegationUnavailable');
    if (inFlightTeams) throw new DelegationError('delegationBusy');
    if (options.assertNoTeams) options.assertNoTeams(config);
    else assertNoUnarchivedTeams((ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as unknown as Workspaces | undefined, config);
  };
  const capture = (entry: Entry, raw: Record<string, unknown>, value: Record<string, unknown>, user: Record<string, unknown>, base: Record<string, unknown>, revision: number | undefined, high: unknown[]): NamespaceSnapshot => {
    if (!entry.fiber) throw new DelegationError('delegationUnavailable');
    const token = `${identity(entry)}:${identity(entry.fiber)}:${createHash('sha256').update(canonical([raw, value, user, base])).digest('hex')}`;
    if (revision === undefined) {
      const next = teamGeneration === undefined ? 0 : teamGeneration.revision + Number(teamGeneration.token !== token);
      teamGeneration = { token, revision: next }; revision = next;
    }
    const snapshot: NamespaceSnapshot = { ns: entry.options.id, revision, versionToken: token, value: structuredClone(value), user: structuredClone(user), base: structuredClone(base), writable: true, blockedPaths: shadowedPaths(high, entry.options.id) };
    captured.set(token, { entry, fiber: entry.fiber, raw: structuredClone(raw), snapshot: structuredClone(snapshot) });
    while (captured.size > 256) captured.delete(captured.keys().next().value!);
    return snapshot;
  };
  const read = async (): Promise<DelegationSnapshot> => {
    try {
      const namespaces = [sourceNs, poolNs, ...(syncTeams ? [teamsNs] : [])];
      const rows = editor.configuration(namespaces); const forms = settings.describe({ namespaces }); const high = await higherPatches();
      const required = (ns: string) => { const row = rows.find(row => row.entry.options.id === ns); if (!row?.entry.fiber) throw new DelegationError('delegationUnavailable'); return row; };
      const native = (ns: string) => {
        const row = required(ns); const form = forms.find(form => form.ns === ns);
        if (!form || !Number.isSafeInteger(form.revision)) throw new DelegationError('delegationUnavailable');
        return capture(row.entry, object(row.entry.options.config), object(form.value), object(form.user), object(form.base), form.revision, high);
      };
      let teams: NamespaceSnapshot | undefined;
      if (syncTeams) {
        const team = required(teamsNs);
        const effective = object(valueOf(team.entry.fiber!.config));
        const teamForm = forms.find(form => form.ns === teamsNs);
        teams = capture(team.entry, object(team.entry.options.config),
          { ...effective, profiles: valueOf(effective.profiles) },
          teamForm ? object(teamForm.user) : team.override,
          teamForm ? object(teamForm.base) : team.inherited, teamForm?.revision, high);
      }
      const legacy = editor.entries().find(entry => entry.options.id === 'hypo-subagent-router' && entry.fiber !== undefined);
      const legacyRows = object(legacy?.options.config).models;
      const legacyRoutes: LegacyRouterRow[] = Array.isArray(legacyRows) ? legacyRows.flatMap(row => {
        const data = object(row); return typeof data.provider === 'string' && typeof data.model === 'string' && typeof data.description === 'string'
          ? [{ provider: data.provider, model: data.model, description: data.description, ...(typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {}) }] : [];
      }) : [];
      return { source: native(sourceNs), pool: native(poolNs), ...(teams === undefined ? {} : { teams }), legacyRoutes, legacyRouterActive: !!legacy };
    } catch (error) { if (error instanceof DelegationError) throw error; throw new DelegationError('delegationUnavailable'); }
  };
  const assertPaths = (snapshot: NamespaceSnapshot, ops: readonly PathOp[], highPatches?: readonly unknown[]) => {
    const high = shadowedPaths(highPatches ?? higherPatchesSync(), snapshot.ns);
    for (const op of ops) {
      if (shadowed(high, op.path)) throw new DelegationError('delegationLocked');
      const path = op.path;
      if (snapshot.ns === sourceNs && path.length === 1 && ['expertRouting', 'modelRouting', 'providerAccess', 'fallbackPolicy'].includes(path[0]!)) continue;
      if (snapshot.ns === poolNs && path.length === 1 && ['enabled', 'allowedModels'].includes(path[0]!)) continue;
      if (snapshot.ns === teamsNs && path[0] === 'profiles' && PROFILES.includes(path[1] ?? '')) {
        if (path.length === 3 && path[2] === 'protocol') continue;
        if (path.length === 5 && path[2] === 'members' && /^(0|[1-9][0-9]*)$/u.test(path[3] ?? '') && MEMBER_FIELDS.includes(path[4] ?? '')) {
          const member = object(at(snapshot.value, path.slice(0, 4)).value);
          if (normalizeExpertRole(member.name)) continue;
        }
      }
      throw new DelegationError('delegationInvalidInput');
    }
  };
  const host: DelegationHost = {
    read,
    catalog,
    preflight: async changes => {
      const current = await read(), high = await higherPatches();
      for (const change of changes) {
        const snapshot = current[change.kind]; if (!snapshot) throw new DelegationError('delegationUnavailable');
        assertPaths(snapshot, change.ops, high);
      }
      plansTeamChange = changes.some(change => change.kind === 'teams');
      if (plansTeamChange) {
        if (inFlightTeams) throw new DelegationError('delegationBusy');
        // A native volatile profiles namespace retains the mounted scheduler and
        // durable Team state. Older Teams builds still require their idle boundary.
        if (!settings.describe().some(form => form.ns === teamsNs)) assertIdle(current.teams!.value);
      }
    },
    onState: value => { state = value; if (value === 'ready') plansTeamChange = false; },
    async mutate(ns, ops, expectedRevision, expectedVersionToken) {
      const expected = expectedVersionToken ? captured.get(expectedVersionToken) : undefined;
      if (!expected || expected.snapshot.ns !== ns || expected.snapshot.revision !== expectedRevision) throw new DelegationError('delegationConflict');
      assertPaths(expected.snapshot, ops, await higherPatches());
      const liveTeams = syncTeams && settings.describe().some(form => form.ns === teamsNs);
      if (plansTeamChange && !liveTeams) assertIdle(object(editor.entries().find(entry => entry.options.id === teamsNs)?.fiber?.config));
      if (plansTeamChange && inFlightTeams) throw new DelegationError('delegationBusy');
      if (ns !== teamsNs || liveTeams) {
        const current = await read(); const row = ns === sourceNs ? current.source : ns === teamsNs ? current.teams : current.pool;
        if (!row || row.revision !== expectedRevision || row.versionToken !== expectedVersionToken) throw new DelegationError('delegationConflict');
        await settings.mutate(ns, ops, expectedRevision); return;
      }
      // Ordinary Config retains Loader's normal lifecycle. No monkey-patched
      // volatile schema and no private profile-path writes are involved.
      assertIdle(expected.snapshot.value);
      await editor.edit(expected.entry, (current, inherited) => {
        if (!editor.entries().includes(expected.entry) || expected.entry.fiber !== expected.fiber) throw new DelegationError('delegationConflict');
        assertPaths(expected.snapshot, ops); assertIdle(object(expected.entry.fiber?.config));
        for (const op of ops) if (!isDeepStrictEqual(at(current, op.path), at(expected.raw, op.path))) throw new DelegationError('delegationConflict');
        const next = structuredClone(current);
        for (const op of ops) applyOp(next, inherited, op);
        return next;
      });
    },
  };
  const controller = new DelegationController(host) as HostDelegationController;
  controller.getGuide = () => {
    if (state !== 'ready') return '专家路由配置正在同步或需要修复；暂不创建新的子 Agent 或团队，继续现有职责，待配置一致后再委派。';
    return getExpertRoutingGuide(ctx, sourceNs);
  };
  controller.guideReady = () => state === 'ready';
  controller.blockedSourcePaths = () => shadowedPaths(higherPatchesSync(), sourceNs);
  return controller;
}
