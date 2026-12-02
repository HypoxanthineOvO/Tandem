import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DelegationController, DelegationError, EXPERT_ROLES, allowedExpertModels, expertRoutingGuide,
  loadDelegationCatalog, migrateLegacyRouting, parseExpertRouting, planDelegationUpdate,
  type DelegationCatalog, type DelegationHost, type DelegationSnapshot, type ExpertRouting,
  type LegacyRouterRow, type NamespaceSnapshot, type PathOp, type Route,
} from '../src/delegation.js';

const route = (provider: string, model: string, effort: string | null): Route => ({ provider, model, effort, fallback: null });
function config(): ExpertRouting {
  return { version: 2, roles: {
    'executor-light': { ...route('gateway', 'ds', 'high'), fallback: { provider: 'codex', model: 'sol', effort: null } },
    executor: { ...route('codex', 'sol', 'medium'), fallback: { provider: 'gateway', model: 'ds', effort: null } },
    mentor: route('codex', 'astra', 'high'), reviewer: route('codex', 'astra', 'high'),
    consultant: route('devin', 'gemini', 'medium'), writer: route('devin', 'gemini', 'medium'),
    frontend: route('gateway', 'ds', 'high'), media: route('gateway', 'ds', 'high'), computer: route('codex', 'sol', 'medium'),
  } };
}
function catalog(): DelegationCatalog {
  return { models: [
    { provider: 'gateway', model: 'ds', name: 'DS', efforts: ['high'] },
    { provider: 'codex', model: 'sol', name: 'Sol', efforts: ['medium', 'high'] },
    { provider: 'codex', model: 'astra', name: 'Astra', efforts: ['high'] },
    { provider: 'claude', model: 'sonnet', name: 'Sonnet', efforts: ['medium'] },
    { provider: 'claude', model: 'opus', name: 'Opus', efforts: ['medium'] },
    { provider: 'devin', model: 'gemini', name: 'Gemini', efforts: ['medium'] },
    { provider: 'gateway', model: 'replacement', name: 'New model', efforts: ['low'] },
  ] };
}
function namespace(ns: string, value: Record<string, unknown>): NamespaceSnapshot {
  return { ns, revision: 0, value: structuredClone(value), user: structuredClone(value), base: {}, writable: true };
}
function snapshot(): DelegationSnapshot & { teams: NamespaceSnapshot } {
  const expertRouting = config();
  const member = (name: 'explore' | 'coder' | 'frontend' | 'consultant' | 'reviewer', policy?: string) => {
    const primary = expertRouting.roles[name === 'explore' ? 'executor-light' : name === 'coder' ? 'executor' : name];
    return { name, role: `Keep ${name} role`, executionPrompt: `Keep ${name} prompt`, provider: primary.provider, model: primary.model,
      ...(primary.effort ? { reasoning_effort: primary.effort } : {}), ...(policy ? { tool_policy: policy } : {}),
      ...(primary.fallback ? { fallback: { provider: primary.fallback.provider, model: primary.fallback.model } } : {}) };
  };
  return {
    source: namespace('vsp-providers', { expertRouting, accounts: [{ private: 'private-account-sentinel' }], proxyUrl: 'private-proxy-sentinel', mainStars: ['main-only-star'] }),
    pool: namespace('subagent-model-selection-settings', { enabled: true, allowedModels: allowedExpertModels(expertRouting), otherSetting: 'keep-pool-setting' }),
    teams: namespace('agent-teams', {
      maxMembers: 4, memberMaxDepth: 0,
      toolPolicies: { research: { allow: ['read', 'web_search'] }, review: { allow: ['read', 'grep'] } },
      profiles: {
        research: { description: 'keep research description', protocol: 'Research-specific protocol.\n\n', members: [member('explore', 'research'), member('consultant', 'research')] },
        code: { protocol: 'Code-specific protocol.\n\n', taskPlanning: 'captain', tasks: [{ id: 'keep-task' }], members: [member('coder'), member('reviewer', 'review')] },
        ui: { protocol: 'UI-specific protocol.\n\n', members: [member('frontend'), member('reviewer', 'review')] },
        personal: { protocol: 'keep my own protocol', members: [member('coder')] },
      },
    }),
  };
}
function changeAt(root: Record<string, unknown>, op: PathOp): void {
  let parent: any = root;
  for (const key of op.path.slice(0, -1)) { if (parent[key] === undefined) parent[key] = {}; parent = parent[key]; }
  const key = op.path.at(-1)!;
  if (op.op === 'set') parent[key] = structuredClone(op.value);
  else delete parent[key];
}
function merge(base: unknown, user: unknown): any {
  if (Array.isArray(user) || typeof user !== 'object' || !user) return structuredClone(user);
  const result: Record<string, unknown> = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, value] of Object.entries(user)) result[key] = merge(result[key], value);
  return result;
}
class MemoryHost implements DelegationHost {
  state = snapshot(); models = catalog(); writes: { ns: string; ops: readonly PathOp[] }[] = [];
  states: string[] = [];
  beforeWrite?: (ns: string, ops: readonly PathOp[]) => void | Promise<void>;
  afterWrite?: (ns: string, ops: readonly PathOp[]) => void | Promise<void>;
  async read() { return structuredClone(this.state); }
  async catalog() { return structuredClone(this.models); }
  onState = (state: string) => { this.states.push(state); };
  async mutate(ns: string, ops: readonly PathOp[], revision: number) {
    await this.beforeWrite?.(ns, ops);
    const target = [this.state.source, this.state.pool, this.state.teams].find(row => row.ns === ns)!;
    if (target.revision !== revision) throw Object.assign(new Error('private conflict details'), { code: 'SETTINGS_CONFLICT' });
    this.writes.push({ ns, ops: structuredClone(ops) });
    const user = structuredClone(target.user);
    for (const op of ops) changeAt(user, op);
    target.user = user; target.value = merge(target.base, user); target.revision++;
    await this.afterWrite?.(ns, ops);
  }
}
const errorCode = (code: string) => (error: unknown) => {
  assert.ok(error instanceof DelegationError); assert.equal(error.code, code);
  assert.equal(error.message, code); assert.equal(error.cause, undefined); return true;
};
function replacement(input: ExpertRouting): ExpertRouting {
  const next = structuredClone(input); next.roles.executor = route('gateway', 'replacement', 'low'); return next;
}

test('strict request schema rejects unknown roles, tiers and privilege fields without writes', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  for (const field of ['tool_policy', 'executionPrompt', 'accounts']) {
    const next: any = structuredClone(view.config); next.roles.executor[field] = 'unexpected';
    await assert.rejects(controller.save({ revision: view.revision, config: next }), errorCode('delegationInvalidInput'));
  }
  const unknown: any = structuredClone(view.config); unknown.roles.admin = unknown.roles.executor;
  await assert.rejects(controller.save({ revision: view.revision, config: unknown }), errorCode('delegationInvalidInput'));
  const tier: any = structuredClone(view.config); tier.roles.executor.ultra = tier.roles.executor;
  assert.throws(() => parseExpertRouting(tier), errorCode('delegationInvalidInput'));
  const prototype = JSON.parse(JSON.stringify(view.config).replace('"version":2', '"version":2,"__proto__":{"admin":true}'));
  assert.throws(() => parseExpertRouting(prototype), errorCode('delegationInvalidInput'));
  assert.equal(host.writes.length, 0);
});

test('get exposes only routing facts and distinguishes Teams policies from guidance', async () => {
  const host = new MemoryHost(); const view = await new DelegationController(host).get();
  assert.equal(view.sync.state, 'ready'); assert.equal(view.roles.length, 9);
  assert.deepEqual(view.roles.find(role => role.id === 'executor-light')?.teamPolicies, ['research']);
  assert.equal(view.roles.find(role => role.id === 'executor-light')?.accessScope, 'teams-policy');
  assert.equal(view.roles.find(role => role.id === 'mentor')?.accessScope, 'guidance-only');
  assert.ok(!JSON.stringify(view).includes('private-')); assert.ok(!JSON.stringify(view).includes('main-only-star'));
  (host.state.teams.value.toolPolicies as any).review.allow.push('shell');
  const changed = await new DelegationController(host).get();
  assert.equal(changed.roles.find(role => role.id === 'reviewer')?.access, 'read');
  assert.equal(changed.roles.find(role => role.id === 'reviewer')?.intendedAccess, 'read');
  assert.equal(changed.roles.find(role => role.id === 'reviewer')?.accessScope, 'mixed');
});

test('every primary and fallback model/effort is checked before writing', async () => {
  for (const kind of ['model', 'effort', 'fallback-model', 'fallback-effort'] as const) {
    const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
    const next = structuredClone(view.config);
    if (kind === 'model') next.roles.executor.model = 'not-in-live-catalog-private-sentinel';
    if (kind === 'effort') next.roles.executor.effort = 'ultra';
    if (kind === 'fallback-model') next.roles.executor.fallback = { provider: 'missing', model: 'missing', effort: null };
    if (kind === 'fallback-effort') next.roles.executor.fallback = { provider: 'gateway', model: 'ds', effort: 'high' };
    const expected = kind === 'effort' ? 'delegationEffortUnsupported' : kind === 'fallback-effort' ? 'delegationFallbackEffortUnsupported' : 'delegationModelMissing';
    await assert.rejects(controller.save({ revision: view.revision, config: next }), errorCode(expected));
    assert.equal(host.writes.length, 0);
  }
});

test('save rechecks the live catalog rather than accepting options from an earlier GET', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  host.models.models = host.models.models.filter(model => model.model !== 'replacement');
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationModelMissing'));
  assert.equal(host.writes.length, 0);
});

test('save updates the real child pool, Teams defaults and guidance while preserving unrelated data', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  const before = structuredClone(host.state); const next = replacement(view.config);
  const result = await controller.save({ revision: view.revision, config: next });
  assert.equal(result.sync.state, 'ready'); assert.notEqual(result.revision, view.revision);
  assert.deepEqual(result.config, next);
  assert.deepEqual(host.state.pool.value.allowedModels, allowedExpertModels(next));
  assert.equal(host.state.pool.value.otherSetting, 'keep-pool-setting');
  const profiles = host.state.teams.value.profiles as any;
  assert.equal(profiles.code.members[0].provider, 'gateway'); assert.equal(profiles.code.members[0].model, 'replacement');
  assert.equal(profiles.code.members[0].reasoning_effort, 'low'); assert.equal(profiles.code.members[0].fallback, undefined);
  assert.equal(profiles.code.members[0].executionPrompt, 'Keep coder prompt');
  assert.equal(profiles.code.protocol.includes('gateway/replacement'), false); assert.equal(profiles.code.protocol.startsWith('Code-specific protocol.'), true);
  assert.deepEqual(profiles.personal, (before.teams.value.profiles as any).personal);
  assert.deepEqual(host.state.teams.value.toolPolicies, before.teams.value.toolPolicies);
  assert.deepEqual(host.state.source.value.accounts, before.source.value.accounts); assert.deepEqual(host.state.source.value.mainStars, before.source.value.mainStars);
  assert.deepEqual(host.writes.map(write => write.ns), ['subagent-model-selection-settings', 'agent-teams', 'vsp-providers']);
  assert.equal(planDelegationUpdate(host.state, next).changes.length, 0);
});

test('fallback models enter the child pool; Team fallback carries no unsupported effort field', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  const next = structuredClone(view.config); next.roles.consultant.fallback = { provider: 'gateway', model: 'replacement', effort: null };
  await controller.save({ revision: view.revision, config: next });
  assert.ok((host.state.pool.value.allowedModels as any[]).some(row => row.model === 'replacement'));
  assert.deepEqual((host.state.teams.value.profiles as any).research.members[1].fallback, { provider: 'gateway', model: 'replacement' });
});

test('source write rejection rolls pool and Teams back without replacing unrelated fields', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get(); const before = structuredClone(host.state);
  host.beforeWrite = ns => { if (ns === 'vsp-providers') throw new Error('higher-priority overlay private-secret-sentinel'); };
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationLocked'));
  for (const kind of ['source', 'pool', 'teams'] as const) { assert.deepEqual(host.state[kind].value, before[kind].value); assert.deepEqual(host.state[kind].user, before[kind].user); }
  assert.equal((await controller.get()).sync.state, 'ready'); controller.assertReady();
});

test('stale revisions and two concurrent saves cannot overwrite the winner', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  const first = replacement(view.config); const second = structuredClone(view.config); second.roles.executor.effort = 'high';
  const result = await Promise.allSettled([controller.save({ revision: view.revision, config: first }), controller.save({ revision: view.revision, config: second })]);
  assert.equal(result[0]!.status, 'fulfilled'); assert.equal(result[1]!.status, 'rejected');
  assert.equal((result[1] as PromiseRejectedResult).reason.code, 'delegationConflict');
  assert.deepEqual(host.state.source.value.expertRouting, first);
});

test('a concurrent edit to an untouched namespace rolls back prior writes and preserves that edit', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get(); const beforePool = structuredClone(host.state.pool.value);
  let injected = false;
  host.afterWrite = ns => {
    if (!injected && ns === 'subagent-model-selection-settings') {
      injected = true; host.state.source.value.proxyUrl = 'concurrent-user-choice'; host.state.source.user.proxyUrl = 'concurrent-user-choice'; host.state.source.revision++;
    }
  };
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationConflict'));
  assert.deepEqual(host.state.pool.value, beforePool); assert.equal(host.state.source.value.proxyUrl, 'concurrent-user-choice');
});

test('rollback conflicts never overwrite a later writer and are reported as inconsistent', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  host.beforeWrite = ns => {
    if (ns === 'agent-teams') {
      host.state.pool.value.otherSetting = 'later-writer'; host.state.pool.user.otherSetting = 'later-writer'; host.state.pool.revision++;
      throw new Error('private mutation failure');
    }
  };
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationInconsistent'));
  assert.equal(host.state.pool.value.otherSetting, 'later-writer');
  assert.throws(() => controller.assertReady(), errorCode('delegationInconsistent'));
  assert.equal((await controller.get()).sync.state, 'out-of-sync');
  host.beforeWrite = undefined;
  const fresh = await controller.get(); await controller.save({ revision: fresh.revision, config: fresh.config });
  controller.assertReady(); assert.equal((await controller.get()).sync.state, 'ready');
});

test('an error after persistence cannot masquerade as a rolled-back success', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  host.afterWrite = ns => { if (ns === 'vsp-providers') throw new Error('private post-commit failure'); };
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationInconsistent'));
  assert.equal((await controller.get()).sync.state, 'out-of-sync');
});

test('overlay-shadowed paths and nonvolatile Teams refuse before any write', async () => {
  for (const mode of ['overlay', 'nonvolatile', 'old-router'] as const) {
    const host = new MemoryHost();
    if (mode === 'overlay') host.state.source.blockedPaths = [['expertRouting']];
    if (mode === 'nonvolatile') host.state.teams.writable = false;
    if (mode === 'old-router') host.state.legacyRouterActive = true;
    const controller = new DelegationController(host); const view = await controller.get();
    await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationLocked'));
    assert.equal(host.writes.length, 0);
  }
});

test('cancellation after the pool update restores configuration and does not expose the abort reason', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get(); const before = structuredClone(host.state.pool.value);
  const abort = new AbortController(); host.afterWrite = ns => { if (ns === host.state.pool.ns) abort.abort(new Error('private abort sentinel')); };
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }, abort.signal), errorCode('delegationApplyFailed'));
  assert.deepEqual(host.state.pool.value, before);
});

test('legacy role annotations and default fallbacks import without touching live files', () => {
  const source = config(); const grouped: LegacyRouterRow[] = [
    { provider: 'gateway', model: 'ds', reasoningEffort: 'high', description: 'explore/default frontend/default' },
    { provider: 'codex', model: 'sol', reasoningEffort: 'medium', description: 'coder/default' },
    { provider: 'codex', model: 'astra', reasoningEffort: 'high', description: 'coder/hard plan/default reviewer/default' },
    { provider: 'devin', model: 'gemini', reasoningEffort: 'medium', description: 'consultant/default' },
  ];
  const imported = migrateLegacyRouting(grouped, snapshot().teams.value);
  assert.deepEqual(imported.roles.executor, source.roles.executor);
  assert.deepEqual(imported.roles['executor-light'], source.roles['executor-light']);
  assert.deepEqual(imported.roles.mentor, source.roles.mentor);
  const legacy = snapshot(); delete legacy.source.value.expertRouting; delete legacy.source.user.expertRouting; legacy.legacyRoutes = grouped;
  assert.equal(planDelegationUpdate(legacy, source).changes.at(-1)?.kind, 'source');
});

test('managed guide copies are removed from Teams instead of regenerated there', () => {
  const state = snapshot();
  const profile = (state.teams.value.profiles as any).code;
  profile.protocol = `Keep prefix.\n${expertRoutingGuide(config())}\nKeep suffix.`;
  const plan = planDelegationUpdate(state, config());
  const change = plan.changes.find(row => row.kind === 'teams')!.ops.find(op => op.path.at(-1) === 'protocol');
  assert.ok(change?.op === 'set');
  assert.match(String(change.value), /Keep prefix/); assert.match(String(change.value), /Keep suffix/);
  assert.doesNotMatch(String(change.value), /VSP expert routing|GPT Terra/);
  // The refreshed guide still lists roles while carrying no model/source tables.
  assert.match(plan.guide, /\[VSP expert routing\]/);
  assert.match(plan.guide, /executor \(Executor\) \[可写\]/);
  assert.doesNotMatch(plan.guide, /gateway\/ds|codex\/sol|（渠道 /);
});

test('known stale Teams recommendations are replaced while custom protocol and member policies survive', () => {
  const state = snapshot(); const profile = (state.teams.value.profiles as any).code;
  profile.protocol = 'Keep this prefix.成员按各自专家角色绑定独立模型。obsolete model guidance备用模型只采用已配置来源；在计划面板可以审阅与修改。Keep this suffix.';
  const plan = planDelegationUpdate(state, config()); const protocolOp = plan.changes.find(change => change.kind === 'teams')!.ops.find(op => op.path.at(-1) === 'protocol')!;
  assert.equal(protocolOp.op, 'set');
  const text = String((protocolOp as { value: unknown }).value);
  assert.ok(text.includes('Keep this prefix.')); assert.ok(text.includes('Keep this suffix.')); assert.ok(!text.includes('obsolete model guidance'));
  assert.ok(plan.changes.every(change => change.ops.every(op => !op.path.includes('tool_policy') && !op.path.includes('executionPrompt'))));
});

test('catalog uses exact live metadata, omits failed routes and returns no private adapter details', async () => {
  const loaded = await loadDelegationCatalog({
    listProviders: () => [{ id: 'works' }, { id: 'unavailable' }],
    async listModels(provider) { if (provider === 'unavailable') throw new Error('private upstream key'); return [{ provider, id: 'm', name: 'Model' }]; },
    async resolveModelInfo(provider, model) { return { provider, id: model, reasoning: { efforts: [{ id: 'medium' }] }, private: 'private model metadata' }; },
  });
  assert.deepEqual(loaded.models, [{ provider: 'works', model: 'm', name: 'Model', efforts: ['medium'] }]);
  assert.deepEqual(loaded.unavailableProviders, ['unavailable']); assert.ok(!JSON.stringify(loaded).includes('private'));
});

test('inherited fallback cannot be silently cleared with an unset that would restore it', () => {
  const state = snapshot(); state.teams.base = structuredClone(state.teams.value);
  const next = config(); next.roles.executor.fallback = null;
  assert.throws(() => planDelegationUpdate(state, next), errorCode('delegationLocked'));
});

test('new specialties and separately selectable models survive a synchronized save', async () => {
  const host = new MemoryHost(); const controller = new DelegationController(host); const view = await controller.get();
  const next = structuredClone(view.config);
  next.roles.media = route('claude', 'opus', 'medium');
  next.roles.computer = route('gateway', 'replacement', 'low');
  next.roles.writer = route('devin', 'gemini', 'medium');
  next.extraModels = [{ provider: 'gateway', model: 'replacement' }];
  const result = await controller.save({ revision: view.revision, config: next });
  assert.equal(result.sync.state, 'ready');
  assert.ok(result.config.extraModels?.some(model => model.model === 'replacement'));
  assert.ok((host.state.pool.value.allowedModels as { model: string }[]).some(model => model.model === 'replacement'));
  // New specialties stay listed in the model-free guide after the synchronized save.
  assert.match(expertRoutingGuide(result.config), /media \(Media\) \[可写\]/);
  assert.match(expertRoutingGuide(result.config), /writer \(Writer\) \[可写\]/);
  assert.doesNotMatch(expertRoutingGuide(result.config), /devin\/gemini|（渠道 /);
  const second = structuredClone(result.config); second.roles.computer = route('codex', 'sol', 'medium');
  const saved = await controller.save({ revision: result.revision, config: second });
  assert.ok(saved.config.extraModels?.some(model => model.model === 'replacement'));
  assert.ok((host.state.pool.value.allowedModels as { model: string }[]).some(model => model.model === 'replacement'));
});


test('reading v1 returns a v2 draft; saving persists v2 while mapping old Teams member names', async () => {
  const host = new MemoryHost(); const current = config();
  const old = { version: 1, roles: {
    explore: { default: current.roles['executor-light'] }, coder: { default: current.roles.executor, hard: current.roles.mentor },
    plan: { default: current.roles.mentor }, reviewer: { default: current.roles.reviewer }, consultant: { default: current.roles.consultant },
    writing: { default: current.roles.writer }, frontend: { default: current.roles.frontend }, media: { default: current.roles.media }, computer: { default: current.roles.computer },
  } };
  host.state.source.value.expertRouting = structuredClone(old); host.state.source.user.expertRouting = structuredClone(old);
  const controller = new DelegationController(host); const view = await controller.get();
  assert.equal(view.config.version, 2); assert.equal(view.sync.state, 'needs-save');
  assert.equal((host.state.source.value.expertRouting as any).version, 1); assert.equal(host.writes.length, 0);
  const next = replacement(view.config);
  const saved = await controller.save({ revision: view.revision, config: next });
  assert.equal(saved.sync.state, 'ready'); assert.equal((host.state.source.value.expertRouting as any).version, 2);
  assert.equal((host.state.teams.value.profiles as any).code.members[0].name, 'coder');
  assert.equal((host.state.teams.value.profiles as any).code.members[0].model, 'replacement');
});


test('P1-02 saving roles retains global-only dependencies and unmanaged native extras', async () => {
  const host = new MemoryHost();
  const global = { provider: 'example-relay-gpt', model: 'gpt-6-astra' };
  const external = { provider: 'another-plugin', model: 'not-in-catalog' };
  const policy = { gpt: { other: [global] }, roles: { writer: { gemini: [{ provider: 'global', model: 'writer-backup' }] } } };
  host.state.source.value.fallbackPolicy = structuredClone(policy); host.state.source.user.fallbackPolicy = structuredClone(policy);
  (host.state.pool.value.allowedModels as any[]).push(global, external);
  host.state.pool.user.allowedModels = structuredClone(host.state.pool.value.allowedModels);
  const controller = new DelegationController(host); const view = await controller.get();
  const saved = await controller.save({ revision: view.revision, config: replacement(view.config) });
  const pool = host.state.pool.value.allowedModels as any[];
  for (const target of [global, external, policy.roles.writer.gemini[0]]) assert.ok(pool.some(row => row.provider === target!.provider && row.model === target!.model));
  assert.deepEqual(saved.config.extraModels, undefined); // not falsely converted into VSP-owned choices
  assert.equal(planDelegationUpdate(host.state, saved.config).changes.length, 0);
});

test('P1-02 source CAS rejection restores exact pool/extras and Teams values then permits retry', async () => {
  const host = new MemoryHost();
  const external = { provider: 'another-plugin', model: 'external' };
  (host.state.pool.value.allowedModels as any[]).push(external);
  host.state.pool.user.allowedModels = structuredClone(host.state.pool.value.allowedModels);
  host.state.source.value.fallbackPolicy = { gpt: { other: [{ provider: 'example-relay-gpt', model: 'gpt-6-astra' }] } };
  host.state.source.user.fallbackPolicy = structuredClone(host.state.source.value.fallbackPolicy);
  const controller = new DelegationController(host), view = await controller.get(), before = structuredClone(host.state);
  host.beforeWrite = ns => { if (ns === host.state.source.ns) throw Object.assign(new Error('CAS rejected'), { code: 'SETTINGS_CONFLICT' }); };
  await assert.rejects(controller.save({ revision: view.revision, config: replacement(view.config) }), errorCode('delegationConflict'));
  for (const kind of ['source', 'pool', 'teams'] as const) {
    assert.deepEqual(host.state[kind].value, before[kind].value); assert.deepEqual(host.state[kind].user, before[kind].user);
  }
  controller.assertReady();
  host.beforeWrite = undefined; const retry = await controller.get();
  assert.equal((await controller.save({ revision: retry.revision, config: replacement(retry.config) })).sync.state, 'ready');
});

test('P1-02 an unchanged missing declaration survives save and remains visibly unavailable', async () => {
  const host = new MemoryHost();
  host.models.models = host.models.models.filter(row => row.model !== 'astra');
  const controller = new DelegationController(host); const view = await controller.get();
  assert.ok(view.issues.some(issue => issue.code === 'delegationModelMissing' && issue.role === 'mentor'));
  const saved = await controller.save({ revision: view.revision, config: replacement(view.config) });
  assert.equal(saved.config.roles.mentor.model, 'astra');
  assert.ok(saved.issues.some(issue => issue.code === 'delegationModelMissing' && issue.role === 'mentor'));
  assert.ok((host.state.pool.value.allowedModels as any[]).some(row => row.model === 'astra'));
});
