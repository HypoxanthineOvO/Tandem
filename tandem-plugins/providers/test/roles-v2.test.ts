import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_EXPERT_ROUTING, EXPERT_ROLES, DelegationController, allowedExpertModels, expertDelegation, expertRoutingGuide, parseExpertRouting, type DelegationSnapshot } from '../src/delegation.js';
import { normalizeExpertRole, ROLE_INFO, roleFromExpertLabel } from '../src/role-identity.js';
import { parseRoleManual, prependRoleManual, readRoleManual, roleManualDirectory } from '../src/role-manuals.js';
import { modelFallbacks, roleFallbackRule } from '../src/fallback-policy.js';
import { parsePolicySettings, resolvePolicyIdentity } from '../src/policy-session.js';
import { summarizeRouteVisibility } from '../src/route-visibility.js';
import { inspectAgentRuntime } from '../src/agent-runtime.js';
import { productionRoutingV1 } from './production-routing-fixture.js';
const marker = '12345678-abcd-4321-abcd-123456789abc';
function manuals() {
  // Deliberately retain isolated fixture directories for diagnostics; never write $DSH_HOME.
  const root = mkdtempSync(join(tmpdir(), 'vsp-roles-v2-'));
  for (const role of ['reviewer', 'mentor', 'consultant']) copyFileSync(fileURLToPath(new URL(`./fixtures/role-manuals/${role}.md`, import.meta.url)), join(root, `${role}.md`));
  return root;
}
test('production v1 routing migrates deterministically and idempotently without losing allowed models', () => {
  const original = structuredClone(productionRoutingV1);
  const config = parseExpertRouting(original);
  assert.equal(config.version, 2); assert.deepEqual(Object.keys(config.roles), [...EXPERT_ROLES]);
  assert.deepEqual(config.roles['executor-light'], original.roles.explore.default);
  assert.deepEqual(config.roles.executor, original.roles.coder.default);
  assert.deepEqual(config.roles.mentor, original.roles.coder.hard);
  assert.deepEqual(config.roles.writer, original.roles.writing.default);
  assert.deepEqual(config, parseExpertRouting(original)); assert.deepEqual(config, parseExpertRouting(config));
  assert.deepEqual(original, productionRoutingV1);
  const pool = allowedExpertModels(config).map(row => `${row.provider}/${row.model}`);
  for (const branches of Object.values(original.roles)) for (const route of Object.values(branches)) assert.ok(pool.includes(`${route.provider}/${route.model}`));
  for (const target of original.extraModels) assert.ok(pool.includes(`${target.provider}/${target.model}`));
  assert.equal(new Set(pool).size, pool.length);
  assert.equal(config.extraModels!.filter(row => row.model === 'claude-opus-5-5').length, 1);
});
test('mentor uses plan when coder.hard is absent; dropped-tier fallbacks remain in the pool', () => {
  const input = structuredClone(productionRoutingV1) as any;
  delete input.roles.coder.hard;
  input.roles.plan.default.model = 'custom-plan';
  input.roles.frontend.high.fallback = { provider: 'custom', model: 'old-tier-backup', effort: null };
  input.extraModels.push(input.extraModels[0]);
  const migrated = parseExpertRouting(input);
  assert.equal(migrated.roles.mentor.model, 'custom-plan');
  assert.ok(allowedExpertModels(migrated).some(row => row.model === 'old-tier-backup'));
  assert.deepEqual(parseExpertRouting(migrated), migrated);
});
test('canonical defaults match the new role table and code owns access', () => {
  const config = DEFAULT_EXPERT_ROUTING;
  assert.equal(config.roles['executor-light'].model, 'gpt-5.5');
  assert.equal(config.roles.executor.model, 'gpt-6.1-sol');
  for (const role of ['mentor', 'reviewer'] as const) assert.equal(config.roles[role].model, 'gpt-6-astra');
  assert.equal(config.roles.consultant.effort, null);
  assert.deepEqual(EXPERT_ROLES.filter(role => ROLE_INFO[role].access === 'read'), ['reviewer', 'consultant']);
  assert.throws(() => parseExpertRouting({ ...config, roles: { ...config.roles, executor: { default: config.roles.executor } } }));
});
test('legacy role/tier inputs map without preserving tiers in new identities', () => {
  for (const [old, tier, expected] of [
    ['explore', 'hard', 'executor-light'], ['coder', 'default', 'executor'], ['coder', 'hard', 'mentor'],
    ['plan', 'default', 'mentor'], ['writing', 'hard', 'writer'], ['frontend', 'high', 'frontend'],
  ]) {
    assert.equal(normalizeExpertRole(old, tier), expected);
    assert.deepEqual(expertDelegation(DEFAULT_EXPERT_ROUTING, old, tier).identity, { role: expected, source: 'delegation' });
    assert.deepEqual(parsePolicySettings({ identity: { role: old, tier, source: 'delegation' } }).identity, { role: expected, source: 'delegation' });
  }
});
test('old and new trailing nonce labels parse; arbitrary task titles do not confer identity', async () => {
  for (const [suffix, role] of [['coder/hard', 'mentor'], ['explore/default', 'executor-light'], ['writer', 'writer'], ['reviewer', 'reviewer']]) {
    const label = `任务 [${suffix}:${marker}]`;
    assert.equal(roleFromExpertLabel(label), role);
    assert.equal((await resolvePolicyIdentity({ id: 'child', header: { origin: 'subagent' }, ownEvents: () => [{ type: 'subagent/descriptor', data: { label } }] }))?.role, role);
  }
  assert.equal(roleFromExpertLabel('reviewer task'), undefined);
  assert.equal(roleFromExpertLabel(`task [reviewer:${marker}] trailing`), undefined);
});
test('old identity events and labels display canonical English names through visibility and agent_runtime', async () => {
  const events = [{ type: 'subagent/descriptor', data: { label: `任务 [coder/hard:${marker}]` } }, { type: 'plugin:vsp/policy-identity', data: { role: 'writing', tier: 'hard', source: 'delegation' } }];
  const value = summarizeRouteVisibility('child', { header: {}, events });
  assert.deepEqual(value.role, { id: 'writer', label: 'Writer', source: 'delegation' });
  assert.equal((await resolvePolicyIdentity({ id: 'child', header: { origin: 'subagent' }, ownEvents: () => events }))?.role, 'writer');
  const runtime = await inspectAgentRuntime({ listDescendants: async () => [{ id: 'child', parentId: 'root', kind: 'child', depth: 1 }], readVisibility: async () => ({ sessions: [value] }) }, 'root', { session_ids: ['child'] });
  assert.equal(runtime.sessions[0]!.role!.label, 'Writer');
});
test('fallback legacy keys remain effective and canonical keys take precedence', () => {
  const route = DEFAULT_EXPERT_ROUTING.roles.mentor;
  const legacy = { roles: { plan: { gptMaxHops: 0 }, writing: { gemini: [{ provider: 'p', model: 'm' }] } } };
  assert.deepEqual(modelFallbacks(route, legacy, { role: 'plan', source: 'delegation' }), []);
  assert.deepEqual(modelFallbacks({ provider: 'fixture', model: 'gemini-4-argon' }, legacy, { role: 'writer', source: 'delegation' }), [{ provider: 'p', model: 'm' }]);
  assert.equal(roleFallbackRule({ roles: { ...legacy.roles, mentor: { gptMaxHops: 2 } } }, 'mentor').gptMaxHops, 2);
});
test('manual drafts load; guide contains when-to-use but dispatch contains only the body', () => {
  const root = manuals();
  for (const role of ['reviewer', 'mentor', 'consultant'] as const) {
    const manual = readRoleManual(role, root)!;
    assert.equal(manual.name, ROLE_INFO[role].label); assert.ok(manual.body);
    const prompt = prependRoleManual('任务内容', role, root);
    assert.equal(prompt, `[角色工作要求：${manual.name}]\n${manual.access === 'read' ? '只做阅读和分析，不改动文件或环境。\n' : ''}${manual.body}\n[/角色工作要求]\n\n任务内容`);
    const guide = expertRoutingGuide(DEFAULT_EXPERT_ROUTING, {}, root);
    // The guide carries the manual's when-to-use and handoff line; bodies stay in dispatch prompts.
    assert.ok(guide.includes(`${role} (${manual.name}) [`)); assert.ok(guide.includes(`— ${manual.whenToUse}；交接：${manual.briefNeeds}。`));
    assert.ok(!guide.includes(manual.body));
  }
  const guide = expertRoutingGuide(DEFAULT_EXPERT_ROUTING, {}, root);
  for (const role of EXPERT_ROLES) assert.ok(guide.includes(ROLE_INFO[role].label));
  assert.doesNotMatch(guide, /delegate_expert\(role,tier\)|coder\/default/);
});
test('missing/unreadable/malformed manual is optional and dispatch re-reads file edits', () => {
  const root = manuals();
  assert.equal(prependRoleManual('task', 'executor', root), 'task');
  assert.equal(readRoleManual('reviewer', join(root, 'missing')), undefined);
  writeFileSync(join(root, 'reviewer.md'), 'invalid'); assert.match(prependRoleManual('task', 'reviewer', root), /只做阅读和分析.*task/su);
  const text = '---\nid: reviewer\nname: Reviewer\naccess: read\nwhenToUse: >\n  交付前\n  审查\nbriefNeeds: "验收标准"\n---\n更新后的正文';
  writeFileSync(join(root, 'reviewer.md'), text);
  assert.equal(readRoleManual('reviewer', root)!.whenToUse, '交付前 审查');
  assert.match(prependRoleManual('task', 'reviewer', root), /更新后的正文/);
  assert.equal(parseRoleManual(text.replace('id: reviewer', 'id: mentor'), 'reviewer'), undefined);
  assert.equal(roleManualDirectory('/configured/roles'), '/configured/roles');
  assert.equal(roleManualDirectory(), process.env.DSH_HOME ? join(process.env.DSH_HOME, 'roles') : undefined);
});
test('manual access conflict appears as a delegation issue while canonical role stays read-only', async () => {
  const root = manuals();
  const manual = readRoleManual('reviewer', root)!;
  writeFileSync(join(root, 'reviewer.md'), `---\nid: reviewer\nname: Reviewer\naccess: write\nwhenToUse: before delivery\nbriefNeeds: criteria\n---\n${manual.body}`);
  const config = DEFAULT_EXPERT_ROUTING;
  const namespace = (ns: string, value: Record<string, unknown>) => ({ ns, revision: 0, value, user: value, base: {} });
  const state: DelegationSnapshot = { source: namespace('vsp-providers', { expertRouting: config, roleManualDir: root }), pool: namespace('pool', { enabled: true, allowedModels: allowedExpertModels(config) }), teams: namespace('teams', {}) };
  const view = await new DelegationController({ read: async () => state, catalog: async () => ({ models: allowedExpertModels(config).map(row => ({ ...row, name: row.model, efforts: ['high', 'low'] })) }), mutate: async () => { throw new Error('read-only test'); } }).get();
  assert.ok(view.issues.some(issue => issue.code === 'delegationManualAccessMismatch' && issue.role === 'reviewer'));
  assert.equal(view.roles.find(role => role.id === 'reviewer')!.access, 'read');
});


test('maximum old extra model list remains parseable after adding dropped tier models', () => {
  const input = structuredClone(productionRoutingV1);
  input.extraModels = Array.from({ length: 128 }, (_, index) => ({ provider: 'extra', model: `model-${index}` }));
  const migrated = parseExpertRouting(input);
  assert.ok(migrated.extraModels!.length > 128);
  assert.deepEqual(parseExpertRouting(migrated), migrated);
});
