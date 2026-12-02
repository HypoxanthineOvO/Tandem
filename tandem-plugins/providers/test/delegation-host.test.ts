import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { loadOptionalPatches, PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot';
import { assertNoUnarchivedTeams, createDelegationController, getExpertRoutingGuide, shadowedPaths } from '../src/delegation-host.js';
import { DelegationError, EXPERT_ROLES, allowedExpertModels, type ExpertRouting, type PathOp } from '../src/delegation.js';

function config(): ExpertRouting {
  return { version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'p', model: 'old', effort: 'medium', fallback: null }])) } as ExpertRouting;
}
function put(root: Record<string, any>, op: PathOp) {
  let node: any = root;
  for (const part of op.path.slice(0, -1)) { if (!node[part]) node[part] = {}; node = node[part]; }
  if (op.op === 'set') node[op.path.at(-1)!] = structuredClone(op.value);
  else delete node[op.path.at(-1)!];
}
const code = (expected: string) => (error: unknown) => { assert.ok(error instanceof DelegationError); assert.equal(error.code, expected); assert.equal(error.message, expected); return true; };
class HostFixture {
  source = { options: { id: 'vsp-providers', config: { expertRouting: config(), privateAccount: 'private-sentinel', stars: ['main-star'] } as Record<string, any> }, fiber: { uid: 'source-fiber', config: {} as Record<string, any> } };
  pool = { options: { id: 'subagent-model-selection-settings', config: { enabled: true, allowedModels: allowedExpertModels(config()), other: 'keep-pool' } as Record<string, any> }, fiber: { uid: 'pool-fiber', config: {} as Record<string, any> } };
  teams = { options: { id: 'agent-teams', config: {
    stateDir: '.agent-teams', maxMembers: 4, toolPolicies: { research: { allow: ['read'] } },
    profiles: {
      code: { protocol: '', description: 'keep description', members: [{ name: 'coder', provider: 'p', model: 'old', reasoning_effort: 'medium', role: 'keep role', executionPrompt: 'keep prompt', tool_policy: 'research' }] },
      personal: { protocol: 'private-profile-sentinel', members: [{ name: 'coder', provider: 'p', model: 'old' }] },
    },
  } as Record<string, any> }, fiber: { uid: 'team-fiber-0', config: {} as Record<string, any> } };
  entries = [this.source, this.pool, this.teams];
  nativeRevisions = new Map([['vsp-providers', 0], ['subagent-model-selection-settings', 0]]);
  nativeWrites: { ns: string; ops: readonly PathOp[] }[] = [];
  teamWrites = 0;
  liveTeams = false;
  beforeEditor?: () => void;
  rejectSource = false;
  catalogReads = 0;
  catalogFailure = false;
  overlays: unknown[] = [];
  homePatches: unknown[] = [];
  busy = false;
  guard?: (exec: { name: string }) => string | undefined;
  listener?: (exec: { name: string }, next: () => Promise<unknown>) => Promise<unknown>;
  duringNative?: () => void;
  constructor() {
    this.source.fiber.config = { expertRouting: { get: () => this.source.options.config.expertRouting } };
    this.pool.fiber.config = this.pool.options.config;
    this.teams.fiber.config = this.teams.options.config;
  }
  services() {
    return {
      profileContext: { home: '/unused/test-home', overlays: this.overlays },
      configEditor: {
        entries: () => this.entries,
        configuration: () => this.entries.map(entry => ({ entry, inherited: {}, override: structuredClone(entry.options.config) })),
        edit: async (entry: HostFixture['teams'], change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>) => {
          this.beforeEditor?.();
          const next = change(structuredClone(entry.options.config), {});
          entry.options.config = structuredClone(next);
          this.teamWrites++;
          entry.fiber = { uid: 'team-fiber-' + this.teamWrites, config: entry.options.config };
        },
      },
      settings: {
        describe: () => [...[this.source, this.pool], ...(this.liveTeams ? [this.teams] : [])].map(entry => {
          const value = entry === this.teams ? { profiles: entry.options.config.profiles } : entry === this.source ? { expertRouting: entry.options.config.expertRouting } : { enabled: entry.options.config.enabled, allowedModels: entry.options.config.allowedModels };
          return { ns: entry.options.id, revision: this.nativeRevisions.get(entry.options.id)!, value: structuredClone(value), user: structuredClone(value), base: {} };
        }),
        mutate: async (ns: string, ops: readonly PathOp[], expected: number) => {
          if (this.nativeRevisions.get(ns) !== expected) throw Object.assign(new Error('private conflict'), { code: 'SETTINGS_CONFLICT' });
          if (ns === 'vsp-providers' && this.rejectSource) throw new Error('higher-priority overlay with private-account-sentinel');
          const entry = ns === 'vsp-providers' ? this.source : ns === 'agent-teams' ? this.teams : this.pool;
          this.duringNative?.();
          const next = structuredClone(entry.options.config);
          for (const op of ops) put(next, op);
          entry.options.config = next;
          if (entry === this.teams) entry.fiber.config = next;
          this.nativeRevisions.set(ns, expected + 1); this.nativeWrites.push({ ns, ops: structuredClone(ops) });
        },
      },
      llm: {
        listProviders: () => [{ id: 'p' }],
        listModels: async () => { this.catalogReads++; if (this.catalogFailure) throw new Error('catalog unavailable'); return [{ provider: 'p', id: 'old', name: 'Old' }, { provider: 'p', id: 'new', name: 'New' }]; },
        resolveModelInfo: async (provider: string, id: string) => ({ provider, id, reasoning: { efforts: [{ id: 'medium' }] } }),
      },
      tools: { guard: (check: (exec: { name: string }) => string | undefined) => { this.guard = check; return () => { this.guard = undefined; }; } },
    };
  }
  context(): Context {
    const services: Record<string, unknown> = this.services();
    return { get: (name: string) => services[name], effect: (setup: () => unknown) => setup(),
      on: (_name: string, listener: HostFixture['listener']) => { this.listener = listener; return () => { this.listener = undefined; }; },
    } as unknown as Context;
  }
  controller(options: { catalogCacheMs?: number; syncTeams?: boolean } = {}) {
    const ctx = this.context();
    return { ctx, controller: createDelegationController(ctx, { syncTeams: options.syncTeams, catalogCacheMs: options.catalogCacheMs, homePatches: () => this.homePatches, assertNoTeams: () => { if (this.busy) throw new DelegationError('delegationActiveTeams'); } }) };
  }
}
function changed(value: ExpertRouting): ExpertRouting { const next = structuredClone(value); next.roles.executor.model = 'new'; return next; }

test('syncTeams false reads and saves without a Teams namespace or metadata admission', async () => {
  const f = new HostFixture(); f.entries = [f.source, f.pool]; f.busy = true;
  const { controller } = f.controller({ syncTeams: false }); const view = await controller.get();
  assert.equal(view.sync.state, 'ready'); assert.deepEqual(view.roles.flatMap(role => role.teamPolicies), []);
  f.duringNative = () => { assert.equal(f.guard!({ name: 'agent_teams_create' }), undefined); assert.ok(f.guard!({ name: 'delegate' })); };
  const result = await controller.save({ revision: view.revision, config: changed(view.config) });
  assert.equal(result.sync.state, 'ready'); assert.equal(f.teamWrites, 0);
  assert.deepEqual(f.nativeWrites.map(row => row.ns), ['subagent-model-selection-settings', 'vsp-providers']);
});

test('syncTeams false ignores Teams revisions, shadowed paths and in-flight tools', async () => {
  const f = new HostFixture(); f.busy = true; f.overlays.push({ id: 'agent-teams', disabled: true });
  const { controller } = f.controller({ syncTeams: false }); const view = await controller.get();
  f.teams.options.config.profiles.code.members[0].model = 'concurrent-team-change';
  assert.equal((await controller.get()).revision, view.revision);
  let release!: () => void;
  const pending = f.listener!({ name: 'agent_teams_create' }, () => new Promise<void>(resolve => { release = resolve; }));
  try { await controller.save({ revision: view.revision, config: changed(view.config) }); }
  finally { release(); await pending; }
  assert.equal(f.teamWrites, 0); assert.equal(f.teams.options.config.profiles.code.members[0].model, 'concurrent-team-change');
});

test('syncTeams false rolls back only source/pool when persistence fails', async () => {
  const f = new HostFixture(); f.entries = [f.source, f.pool];
  const { controller } = f.controller({ syncTeams: false }); const view = await controller.get();
  const before = structuredClone(f.pool.options.config); f.rejectSource = true;
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationLocked'));
  assert.deepEqual(f.pool.options.config, before); assert.equal(f.teamWrites, 0);
  assert.ok(f.nativeWrites.every(row => row.ns !== 'agent-teams')); assert.equal((await controller.get()).sync.state, 'ready');
});

test('catalog reads hit the cache before its lifetime expires', async () => {
  const f = new HostFixture(); const { controller } = f.controller({ catalogCacheMs: 60_000 });
  const first = await controller.get(); const second = await controller.get();
  assert.equal(f.catalogReads, 1);
  assert.deepEqual(second.models, first.models);
});

test('catalog reads refresh after the cache lifetime expires', async () => {
  const f = new HostFixture(); const { controller } = f.controller({ catalogCacheMs: 0 });
  await controller.get(); await controller.get();
  assert.equal(f.catalogReads, 2);
});

test('a failed provider catalog refresh degrades visibly without poisoning the next successful read', async () => {
  const f = new HostFixture(); const { controller } = f.controller({ catalogCacheMs: 0 });
  const first = await controller.get();
  f.catalogFailure = true;
  const degraded = await controller.get();
  assert.deepEqual(degraded.models, []);
  assert.ok(degraded.issues.some(issue => issue.code === 'delegationCatalogUnavailable'));
  assert.equal(first.models.length > 0, true);
  f.catalogFailure = false;
  const recovered = await controller.get();
  assert.deepEqual(recovered.models, first.models);
  assert.equal(f.catalogReads, 3);
});

test('bridge uses Settings for live source/pool and ConfigEditor for ordinary Teams fields', async () => {
  const f = new HostFixture(); const { controller } = f.controller(); const view = await controller.get();
  const untouched = structuredClone(f.teams.options.config.profiles.personal);
  const result = await controller.save({ revision: view.revision, config: changed(view.config) });
  assert.equal(result.sync.state, 'ready'); assert.equal(f.teamWrites, 1);
  assert.deepEqual(f.nativeWrites.map(write => write.ns), ['subagent-model-selection-settings', 'vsp-providers']);
  assert.equal(f.teams.options.config.profiles.code.members[0].model, 'new');
  assert.equal(f.teams.options.config.profiles.code.members[0].role, 'keep role');
  assert.equal(f.teams.options.config.profiles.code.members[0].tool_policy, 'research');
  assert.deepEqual(f.teams.options.config.profiles.personal, untouched);
  assert.equal(f.source.options.config.privateAccount, 'private-sentinel');
  assert.deepEqual(f.source.options.config.stars, ['main-star']);
});

test('guide reads the current Config volatile reference, not the mount-time value', async () => {
  const f = new HostFixture(); const { ctx } = f.controller();
  const root = mkdtempSync(join(tmpdir(), 'vsp-guide-volatile-'));
  const writeManual = (when: string, brief: string) => writeFileSync(join(root, 'reviewer.md'), `---\nid: reviewer\nname: Reviewer\naccess: read\nwhenToUse: ${when}\nbriefNeeds: ${brief}\n---\n正文`);
  try {
    writeManual('第一版职责', 'criteria-one');
    f.source.fiber.config.roleManualDir = root;
    assert.ok(getExpertRoutingGuide(ctx).includes('— 第一版职责；交接：criteria-one。'));
    writeManual('第二版职责', 'criteria-two');
    assert.ok(getExpertRoutingGuide(ctx).includes('— 第二版职责；交接：criteria-two。'));
    assert.ok(!getExpertRoutingGuide(ctx).includes('第一版职责'));
    const next = config(); delete next.roles.consultant;
    f.source.fiber.config.expertRouting = { get: () => next };
    const guide = getExpertRoutingGuide(ctx);
    // A missing built-in role in a legacy document receives its upgrade default.
    assert.ok(guide.includes('consultant (Consultant)'));
    assert.ok(guide.includes('reviewer (Reviewer) [只读] — 第二版职责；交接：criteria-two。'));
    assert.doesNotMatch(guide, /p\/old|（渠道 |effort=/);
    assert.doesNotMatch(f.teams.options.config.profiles.code.protocol, /VSP expert routing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('same-value home and command-line overrides are detected before any mutation', async () => {
  for (const where of ['home', 'cli'] as const) {
    const f = new HostFixture();
    const patch = { id: 'agent-teams', config: { profiles: { code: { members: structuredClone(f.teams.options.config.profiles.code.members) } } } };
    if (where === 'home') f.homePatches.push(patch); else f.overlays.push(patch);
    const { controller } = f.controller(); const view = await controller.get();
    await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationLocked'));
    assert.equal(f.nativeWrites.length, 0); assert.equal(f.teamWrites, 0);
  }
  assert.deepEqual(shadowedPaths([{ insert: [{ id: 'vsp-providers', config: { expertRouting: config() } }] }], 'vsp-providers')[0]!.slice(0, 1), ['expertRouting']);
});

test('source refusal restores native pool and Team defaults through their owning APIs', async () => {
  const f = new HostFixture(); const before = structuredClone(f.teams.options.config); const beforePool = structuredClone(f.pool.options.config);
  const { controller } = f.controller(); const view = await controller.get(); f.rejectSource = true;
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationLocked'));
  assert.deepEqual(f.teams.options.config, before); assert.deepEqual(f.pool.options.config, beforePool);
  assert.equal(f.teamWrites, 2); assert.equal((await controller.get()).sync.state, 'ready');
});

test('Teams CAS rechecks managed values inside the ConfigEditor callback', async () => {
  const f = new HostFixture(); const { controller } = f.controller(); const view = await controller.get();
  const beforePool = structuredClone(f.pool.options.config);
  f.beforeEditor = () => { f.teams.options.config.profiles.code.members[0].model = 'concurrent-choice'; };
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationConflict'));
  assert.equal(f.teams.options.config.profiles.code.members[0].model, 'concurrent-choice');
  assert.deepEqual(f.pool.options.config, beforePool); assert.equal(f.teamWrites, 0);
});

test('a replaced Team entry/fiber is rejected even if its model values are identical', async () => {
  const f = new HostFixture(); const { controller } = f.controller(); const view = await controller.get();
  f.beforeEditor = () => { f.teams.fiber = { uid: 'external-replacement', config: f.teams.options.config }; };
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationConflict'));
  assert.equal(f.teamWrites, 0);
});

test('unarchived Team admission leaves a draft and all configuration untouched', async () => {
  const f = new HostFixture(); f.busy = true; const { controller } = f.controller(); const view = await controller.get();
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationActiveTeams'));
  assert.equal(f.nativeWrites.length, 0); assert.equal(f.teamWrites, 0);
});

test('in-flight Team tools block reload, while ordinary non-Team tools remain available', async () => {
  const f = new HostFixture(); const { controller } = f.controller(); const view = await controller.get();
  let end!: () => void;
  const pending = f.listener!({ name: 'agent_teams_create' }, () => new Promise<void>(resolve => { end = resolve; }));
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationBusy'));
  assert.equal(f.nativeWrites.length, 0); end(); await pending;
  f.duringNative = () => {
    assert.ok(f.guard!({ name: 'agent_teams_create' }));
    assert.ok(f.guard!({ name: 'subagent' }));
    assert.equal(f.guard!({ name: 'read' }), undefined);
    assert.ok(controller.getGuide().includes('暂不创建新的子 Agent'));
  };
  await controller.save({ revision: view.revision, config: changed(view.config) });
  assert.equal(f.guard!({ name: 'agent_teams_create' }), undefined);
});

test('read-only Team metadata guard rejects staged/running records and ignores only archives', t => {
  const workspace = mkdtempSync(join(tmpdir(), 'vsp-expert-teams-')); t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const registry = { list: () => [{ path: workspace }] };
  assert.doesNotThrow(() => assertNoUnarchivedTeams(registry, {}));
  const dir = join(workspace, '.agent-teams', 'a-team'); mkdirSync(dir, { recursive: true });
  for (const phase of ['staged', 'running']) {
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ id: 'a-team', phase, members: [], tasks: [] }));
    assert.throws(() => assertNoUnarchivedTeams(registry, {}), code('delegationActiveTeams'));
  }
  rmSync(dir, { recursive: true }); mkdirSync(join(workspace, '.agent-teams', 'archive', 'old-team'), { recursive: true });
  writeFileSync(join(workspace, '.agent-teams', 'archive', 'old-team', 'team.json'), 'archived metadata');
  assert.doesNotThrow(() => assertNoUnarchivedTeams(registry, {}));
  writeFileSync(join(workspace, '.agent-teams', 'archive', 'team.json'), JSON.stringify({ id: 'archive', members: [], tasks: [] }));
  assert.throws(() => assertNoUnarchivedTeams(registry, {}), code('delegationActiveTeams'));
});

test('unreadable or malformed workspace state fails closed without exposing paths/content', t => {
  assert.throws(() => assertNoUnarchivedTeams(undefined, {}), code('delegationUnavailable'));
  const workspace = mkdtempSync(join(tmpdir(), 'vsp-expert-invalid-')); t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const dir = join(workspace, '.agent-teams', 'bad'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'team.json'), 'private malformed sentinel');
  assert.throws(() => assertNoUnarchivedTeams({ list: () => [{ path: workspace }] }, {}), code('delegationUnavailable'));
  assert.throws(() => assertNoUnarchivedTeams({ list: () => [{ path: join(workspace, 'missing') }] }, {}), code('delegationUnavailable'));
});


test('volatile team defaults update with unarchived Teams, without replacing their scheduler fiber', async () => {
  const f = new HostFixture(); f.busy = true; f.liveTeams = true;
  f.nativeRevisions.set('agent-teams', 0);
  const fiber = f.teams.fiber;
  const { controller } = f.controller(); const view = await controller.get();
  const result = await controller.save({ revision: view.revision, config: changed(view.config) });
  assert.equal(result.sync.state, 'ready');
  assert.equal(f.teamWrites, 0);
  assert.equal(f.teams.fiber, fiber);
  assert.deepEqual(f.nativeWrites.map(row => row.ns), ['subagent-model-selection-settings', 'agent-teams', 'vsp-providers']);
  assert.equal(f.teams.options.config.profiles.code.members[0].model, 'new');
});

test('a Team creation in flight blocks even volatile defaults until its snapshot is captured', async () => {
  const f = new HostFixture(); f.liveTeams = true; f.nativeRevisions.set('agent-teams', 0);
  const { controller } = f.controller(); const view = await controller.get();
  let release!: () => void;
  const pending = f.listener!({ name: 'agent_teams_create' }, () => new Promise<void>(resolve => { release = resolve; }));
  await assert.rejects(controller.save({ revision: view.revision, config: changed(view.config) }), code('delegationBusy'));
  assert.equal(f.nativeWrites.length, 0); release(); await pending;
  await controller.save({ revision: view.revision, config: changed(view.config) });
  assert.equal((await controller.get()).sync.state, 'ready');
});

test('reads only required namespaces while preserving older full-result hosts', async () => {
  const fixture = new HostFixture(), services = fixture.services();
  const calls: Array<{ kind: string; namespaces?: readonly string[] }> = [];
  const oldConfiguration = services.configEditor.configuration;
  const oldDescribe = services.settings.describe;
  services.configEditor.configuration = ((ids?: readonly string[]) => { calls.push({ kind: 'editor', namespaces: ids }); return oldConfiguration(); }) as typeof oldConfiguration;
  services.settings.describe = ((options?: { namespaces?: readonly string[] }) => { calls.push({ kind: 'settings', namespaces: options?.namespaces }); return oldDescribe(); }) as typeof oldDescribe;
  const ctx = { get: (name: string) => (services as Record<string, unknown>)[name], effect: (setup: () => unknown) => setup(), on: () => () => {} } as unknown as Context;
  const controller = createDelegationController(ctx, { syncTeams: false, homePatches: () => [] });
  await controller.host.read();
  assert.deepEqual(calls, [{ kind: 'editor', namespaces: ['vsp-providers', 'subagent-model-selection-settings'] }, { kind: 'settings', namespaces: ['vsp-providers', 'subagent-model-selection-settings'] }]);
});

test('higherPatches async stat cache reuses unchanged home patch file and refreshes when modified', async t => {
  const home = mkdtempSync(join(tmpdir(), 'delegation-patch-cache-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const patchFile = join(home, PROFILE_PATCH_FILENAME);
  mkdirSync(home, { recursive: true });
  writeFileSync(patchFile, '[]\n');
  const fixture = new HostFixture(), services = fixture.services();
  services.profileContext.home = home;
  const ctx = { get: (name: string) => (services as Record<string, unknown>)[name], effect: (setup: () => unknown) => setup(), on: () => () => {} } as unknown as Context;
  const controller = createDelegationController(ctx, { syncTeams: false });
  assert.deepEqual((await controller.host.read()).source.blockedPaths ?? [], []);
  assert.deepEqual((await controller.host.read()).source.blockedPaths ?? [], []);
  await new Promise(resolve => setTimeout(resolve, 15));
  const patched = JSON.stringify([{ insert: [{ id: 'vsp-providers', name: 'vsp-providers', config: { expertRouting: config() } }] }]);
  writeFileSync(patchFile, patched);
  assert.ok(loadOptionalPatches('dsh', patchFile)?.length);
  assert.ok(((await controller.host.read()).source.blockedPaths ?? []).length > 0);
});

test('catalog cache clears immediately when credential records or references update', async () => {
  for (const eventName of ['credentials/record-updated', 'credentials/reference-updated'] as const) {
    const f = new HostFixture();
    const services = f.services();
    const listeners = new Map<string, Array<() => void>>();
    const ctx = {
      get: (name: string) => (services as Record<string, unknown>)[name],
      effect: (setup: () => unknown) => setup(),
      on: (name: string, listener: () => void) => {
        const list = listeners.get(name) ?? [];
        list.push(listener);
        listeners.set(name, list);
        return () => {
          listeners.set(name, (listeners.get(name) ?? []).filter(fn => fn !== listener));
        };
      },
    } as unknown as Context;
    const controller = createDelegationController(ctx, { catalogCacheMs: 60_000, syncTeams: false, homePatches: () => [] });
    await controller.get();
    await controller.get();
    assert.equal(f.catalogReads, 1);
    for (const listener of listeners.get(eventName) ?? []) listener();
    await controller.get();
    assert.equal(f.catalogReads, 2, `expected ${eventName} to invalidate catalog cache`);
  }
});
