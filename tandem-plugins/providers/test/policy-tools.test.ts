import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Session, SessionId, appendPluginRecord } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import { EXPERT_ROLES, parseExpertRouting } from '../src/delegation.js';
import { modelFallbacks } from '../src/fallback-policy.js';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { registerExpertDelegationTool, registerPolicySessionTool, resolvePolicyIdentity, sessionSettings, teamMemberSettings } from '../src/policy-session.js';
function fixture() {
  const tools = new Map<string, any>(), agents = new Map<string, any>();
  const root = Session.create(SessionId('captain'));
  const caller = { id: root.id, session: root, status: 'running' }; agents.set(root.id, caller);
  const nativeCalls: any[] = [];
  const native: any = { parameters: { type: 'object', properties: { provider: { type: 'string' }, model: { type: 'string' }, agent_preset: { type: 'string', enum: ['subagent-readonly'] } } }, defaultPreset: 'owner-default' };
  tools.set('subagent', native);
  const subagents: any = { startActivation: async (spec: any) => ({ childId: spec.childId }), list: () => ['spawn'], getProvider: () => ({ prepareContinuable() {}, inheritsParentContext: false }), resolveMaxDepth: () => 2, listDescendants: async () => [...agents.values()].filter(a => a.id !== root.id).map(a => ({ kind: 'child', id: a.id, parentId: root.id })) };
  let flushes = 0;
  const services: any = { tools: { register(tool: any) { tools.set(tool.name, tool); }, get(name: string) { return tools.get(name); }, async execute(spec: any) { assert.ok(Array.isArray(spec.calls) && spec.calls.length === 1); const call = spec.calls[0]; assert.equal(call.type, 'tool-call'); const args = JSON.parse(call.arguments); nativeCalls.push({ name: call.name, callId: call.id, arguments: args, agent: spec.agent, signal: spec.signal }); if (native.refuse) return { results: [{ callId: call.id, result: { isError: true, content: [{ type: 'text', text: native.refuse }] } }], additionalContexts: [], concluded: false }; const start = await subagents.startActivation({ childId: `session-${randomUUID()}`, label: args.description, request: { parent: spec.agent, prompt: [{ type: 'text', text: args.prompt }], agentPreset: args.agent_preset ?? native.defaultPreset, maxDepth: 2, agentOptions: { provider: args.provider, model: args.model, reasoningEffort: args.reasoning_effort } } }); if (native.postError) return { results: [{ callId: call.id, result: { isError: true, content: [{ type: 'text', text: native.postError }] } }], additionalContexts: [], concluded: false }; return { results: [{ callId: call.id, result: { isError: false, value: { kind: 'activation', subagentId: start.childId } } }], additionalContexts: [], concluded: false }; } }, subagents, agents: { get: (id: string) => agents.get(id) } };
  const ctx: any = { agents: services.agents, inject(_deps: string[], callback: (scope: any) => void) { callback(ctx); }, get(name: string) { return services[name]; }, sessions: { get: (id: string) => agents.get(id)?.session, flush: async () => { flushes++; return true; } } };
  const call = (name: string, args: object) => tools.get(name).execute(args, { agent: caller, signal: new AbortController().signal });
  return { ctx: ctx as Context, tools, agents, caller, subagents, native, nativeCalls, call, flushes: () => flushes };
}
test('delegate_expert carries structured role/tier and explicit fallback permission before the very first request', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high', fallback: null }])) });
  let entered = false;
  f.subagents.startActivation = async (spec: any) => {
    const session = Session.create(SessionId(spec.childId), [], { version: 4, id: SessionId(spec.childId), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
    (session as unknown as { append(type: string, data: unknown): void }).append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: spec.label });
    assert.equal(spec.request.agentPreset, 'owner-default');
    assert.equal(spec.request.parent, f.caller); assert.equal(spec.request.agentOptions.reasoningEffort, 'high'); assert.equal(spec.request.maxDepth, 2);
    assert.deepEqual(await resolvePolicyIdentity(session), { role: 'media', source: 'delegation' });
    assert.equal(sessionSettings(session).allowFallback, true); entered = true;
    return { childId: session.id, result: Promise.resolve({}) };
  };
  registerExpertDelegationTool(f.ctx, () => config);
  const result = JSON.parse(await f.call('delegate_expert', { role: 'media', tier: 'hard', prompt: 'make slides', description: 'slides', allow_fallback: true }));
  assert.ok(entered); assert.equal(result.role, 'media'); assert.equal(result.tier, undefined); assert.match(result.subagentId, /^session-/);
  f.tools.delete('subagent');
  await assert.rejects(f.call('delegate_expert', { role: 'media', prompt: 'x', description: 'x' }), /unavailable or restricted/);
});
test('session policy tool enforces descendant scope and idle-only sticky reset, and never lets main self-label an expert', async () => {
  const f = fixture(); registerPolicySessionTool(f.ctx, () => ({}), { ensure: async () => {}, validate: async (_session, routes) => { assert.ok(routes.every(route => route.provider === 'deepseek-official')); } });
  f.subagents.listDescendants = async () => { throw new Error('catalog walk'); };
  await assert.rejects(f.call('configure_provider_policy', { session_id: 'absent', allow_fallback: true }), /must be resident/);
  const unrelated = Session.create(SessionId('foreign'));
  f.agents.set(unrelated.id, { id: unrelated.id, session: unrelated, status: 'idle' });
  await assert.rejects(f.call('configure_provider_policy', { session_id: 'foreign', allow_fallback: true }), /not a descendant/);
  await assert.rejects(f.call('configure_provider_policy', { reset_sticky: true }), /Stop the target/);
  await assert.rejects(f.call('configure_provider_policy', { expert_role: 'computer' }), /Only a parent/);
  await f.call('configure_provider_policy', { allow_fallback: false, cpa_failover: 'never', fallback_routes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }] });
  assert.equal(sessionSettings(f.caller.session).allowFallback, false); assert.equal(sessionSettings(f.caller.session).cpaFailover, 'never'); assert.equal(f.flushes(), 1);
  const session = Session.create(SessionId('child'), [], { version: 4, id: SessionId('child'), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
  f.agents.set(session.id, { id: session.id, session, status: 'idle' });
  await f.call('configure_provider_policy', { session_id: session.id, expert_role: 'reviewer', expert_tier: 'default', reset_sticky: true });
  assert.deepEqual(await resolvePolicyIdentity(session), { role: 'reviewer', source: 'delegation' });
  assert.equal(sessionSettings(session).resetSticky, true);
});
test('Captain can persist media consent for a staged Teams member before its child exists, without writing team state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-policy-staged-')); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, '.agent-teams', 'demo'); await mkdir(path, { recursive: true });
  const team = { id: 'demo', phase: 'staged', captainSessionId: 'captain', members: [{ name: 'media', role: 'media', status: 'pending' }] };
  await writeFile(join(path, 'team.json'), JSON.stringify(team));
  const f = fixture(); registerPolicySessionTool(f.ctx, () => ({}), { ensure: async () => {}, validate: async (_session, routes) => { assert.ok(routes.every(route => route.provider === 'deepseek-official')); } });
  await f.call('configure_provider_policy', { team_id: 'demo', member_name: 'media', workspace: root, allow_fallback: true });
  const member = { id: 'future-child', header: { origin: 'subagent', parentSession: 'captain' }, ownEvents: () => [{ type: 'subagent/descriptor', data: { label: 'agent-teams:demo:media' } }] };
  assert.deepEqual(teamMemberSettings(member, f.caller.session), { allowFallback: true });
  assert.deepEqual(teamMemberSettings({ ...member, header: { ...member.header, parentSession: 'foreign' } }, f.caller.session), {});
  assert.deepEqual(teamMemberSettings({ ...member, ownEvents: () => [{ type: 'subagent/descriptor', data: { label: 'agent-teams:demo:other' } }] }, f.caller.session), {});
  await assert.rejects(f.call('configure_provider_policy', { team_id: '../escape', member_name: 'media', workspace: root, allow_fallback: true }), /exact team_id/);
  const { readFile } = await import('node:fs/promises'); assert.deepEqual(JSON.parse(await readFile(join(path, 'team.json'), 'utf8')), team);
});

test('expert preset selection obeys the native owner allowlist/default and native model rejection is not bypassed', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config);
  await assert.rejects(f.call('delegate_expert', { role: 'reviewer', prompt: 'x', description: 'x', agent_preset: 'privileged' }), /Read-only roles require/);
  delete f.native.parameters.properties.agent_preset;
  await assert.rejects(f.call('delegate_expert', { role: 'reviewer', prompt: 'x', description: 'x' }), /selection is disabled/);
  f.native.parameters.properties.agent_preset = { type: 'string', enum: ['read-only'] };
  await assert.rejects(f.call('delegate_expert', { role: 'reviewer', prompt: 'x', description: 'x' }), /must be one of: read-only/);
  assert.equal(f.nativeCalls.length, 0);
  f.native.parameters.properties.agent_preset.enum = ['subagent-readonly'];
  await f.call('delegate_expert', { role: 'reviewer', prompt: 'x', description: 'x' });
  assert.equal(f.nativeCalls[0].arguments.agent_preset, 'subagent-readonly');
  f.native.refuse = 'native route is not allowed for this Session';
  await assert.rejects(f.call('delegate_expert', { role: 'reviewer', prompt: 'x', description: 'x' }), { message: 'The operation failed. Check the host diagnostics before retrying.' });
});
test('role/tier recommendations are overrideable without plugin-only model-pool restrictions; changed models clear inherited effort', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'devin', model: 'gemini-4-argon', effort: 'medium', fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config);
  const custom = JSON.parse(await f.call('delegate_expert', { role: 'consultant', prompt: 'x', description: 'custom', provider: 'openai-codex', model: 'gpt-6.1-sol' }));
  const consultant = Session.create(SessionId(custom.subagentId), [], { version: 4, id: SessionId(custom.subagentId), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
  const consultantRole = await resolvePolicyIdentity(consultant); assert.equal(consultantRole?.role, 'consultant');
  assert.deepEqual(modelFallbacks(f.nativeCalls[0].arguments, {}, consultantRole), []);
  assert.equal(f.nativeCalls[0].arguments.provider, 'openai-codex'); assert.equal(f.nativeCalls[0].arguments.model, 'gpt-6.1-sol'); assert.equal(f.nativeCalls[0].arguments.reasoning_effort, undefined);
  const selected = JSON.parse(await f.call('delegate_expert', { role: 'frontend', prompt: 'x', description: 'opus', provider: 'anthropic', model: 'claude-opus-5-5', reasoning_effort: 'high' }));
  const frontend = Session.create(SessionId(selected.subagentId), [], { version: 4, id: SessionId(selected.subagentId), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
  const frontendRole = await resolvePolicyIdentity(frontend); assert.equal(frontendRole?.role, 'frontend');
  assert.deepEqual(modelFallbacks(f.nativeCalls[1].arguments, {}, frontendRole), []);
  assert.deepEqual(modelFallbacks(f.nativeCalls[1].arguments, { roles: { frontend: { opus: [{ provider: 'deepseek-official', model: 'deepseek-flash' }] } } }, frontendRole), [{ provider: 'deepseek-official', model: 'deepseek-flash' }]);
  assert.equal(f.nativeCalls[1].arguments.reasoning_effort, 'high');
  await assert.rejects(f.call('delegate_expert', { role: 'frontend', prompt: 'x', description: 'x', provider: 'anthropic' }), /supplied together/);
});
test('native error content text is redacted before any concatenation or serialization', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'openai-codex', model: 'gpt-6.1-sol', effort: null, fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config);
  f.native.refuse = 'native error {"token":"nested-secret-value","password":"another-secret-value"}';
  await assert.rejects(f.call('delegate_expert', { role: 'consultant', prompt: 'x', description: 'x' }), { message: 'The operation failed. Check the host diagnostics before retrying.' });
});
test('accepted child keeps consultant identity when native post-execute changes its result to isError or ABORTED during catalog await', async () => {
  for (const postError of ['post-execute rejected accepted child', 'ABORTED after accepted child']) {
    const f = fixture();
    const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'openai-codex', model: 'gpt-6.1-sol', effort: null, fallback: null }])) });
    let release!: () => void;
    const catalog = new Promise<void>(resolve => { release = resolve; });
    const models = [ { id: 'openai-codex', name: 'Codex', model: 'gpt-6.1-sol' }, { id: 'kimi-coding', name: 'Kimi', model: 'k3.1-pro' }, { id: 'zai-coding-cn', name: 'GLM', model: 'glm-5.3' } ];
    const runtime: PolicyRuntime = { listProviders: () => models, listModels: async provider => { await catalog; return [{ id: models.find(model => model.id === provider)!.model, name: models.find(model => model.id === provider)!.model }]; }, resolveModelInfo: async () => ({}), stream: () => { throw new Error('nested stream'); } };
    const controller = createProviderPolicyController(runtime, { sleep: async () => {} });
    let childEvent!: { agent: { session: Session }; turn: number; step: number; signal: AbortSignal };
    let request!: ReturnType<typeof controller.request>;
    f.subagents.startActivation = async (spec: any) => {
      const session = Session.create(SessionId(spec.childId), [], { version: 4, id: SessionId(spec.childId), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
      (session as unknown as { append(type: string, data: unknown): void }).append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: spec.label });
      childEvent = { agent: { session }, turn: 1, step: 1, signal: new AbortController().signal };
      request = controller.request(childEvent, async () => ({ provider: 'openai-codex', model: 'gpt-6.1-sol' }));
      return { childId: session.id };
    };
    f.native.postError = postError;
    registerExpertDelegationTool(f.ctx, () => config);
    await assert.rejects(f.call('delegate_expert', { role: 'consultant', prompt: 'x', description: 'x' }), { message: 'The operation failed. Check the host diagnostics before retrying.' });
    release();
    const selected = await request;
    assert.equal(sessionSettings(childEvent.agent.session).identity?.role, 'consultant');
    async function* failed(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota exhausted' } } }; }
    for await (const _ of controller.stream({ ...selected, messages: [], sessionId: childEvent.agent.session.id }, failed)) { /* drain */ }
    assert.equal(await controller.requestError({ ...childEvent, provider: selected.provider, failure: { code: 'QUOTA', message: 'quota exhausted' } }, async () => undefined), undefined); // losing the identity would retry Kimi/GLM
  }
});

test('parallel expert dispatches reserve independent complete policies before first request without changing their parent', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'openai-codex', model: 'gpt-6.1-sol', effort: 'medium', fallback: null }])) });
  const children = new Map<string, ReturnType<typeof sessionSettings>>();
  f.subagents.startActivation = async (spec: any) => {
    const session = Session.create(SessionId(spec.childId), [], { version: 4, id: SessionId(spec.childId), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
    (session as unknown as { append(type: string, data: unknown): void }).append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: spec.label });
    await resolvePolicyIdentity(session); // Same pre-request reservation consumption as the real Host.
    const body = spec.request.prompt[0].text;
    children.set(body.endsWith('wait-task') ? 'wait-task' : 'fallback-task', sessionSettings(session));
    return { childId: session.id };
  };
  appendPluginRecord(f.caller.session, 'plugin:vsp/policy-settings', { allowFallback: false });
  const before = JSON.stringify(f.caller.session.snapshotEvents());
  let checked = 0;
  registerExpertDelegationTool(f.ctx, () => config, () => 'subagent', { ensure: async () => {}, validate: async (subject, routes) => {
    assert.equal(subject.header?.parentSession, f.caller.session.id); assert.equal(subject.header?.origin, 'subagent');
    assert.deepEqual(routes, [{ provider: 'zai-coding-cn', model: 'glm-5.3' }]); checked++;
  } });
  const replies = await Promise.all([
    f.call('delegate_expert', { role: 'coder', prompt: 'wait-task', description: 'wait', allow_fallback: false, retry_policy: { mode: 'until-cancelled' }, allow_channel_fallback: false }),
    f.call('delegate_expert', { role: 'reviewer', prompt: 'fallback-task', description: 'fallback', allow_fallback: true, retry_policy: { mode: 'bounded', maxRetries: 1, baseDelayMs: 50, fallbackOnTransient: true }, fallback_routes: [{ provider: 'zai-coding-cn', model: 'glm-5.3' }] }),
  ]);
  assert.equal(children.get('wait-task')!.retry!.mode, 'until-cancelled');
  assert.equal(children.get('wait-task')!.allowChannelFallback, false);
  assert.equal(children.get('wait-task')!.allowFallback, false);
  assert.equal(children.get('fallback-task')!.retry!.maxRetries, 1);
  assert.equal(children.get('fallback-task')!.retry!.goalMaxRetries, 1);
  assert.equal(children.get('fallback-task')!.retry!.fallbackOnTransient, true);
  assert.equal(children.get('fallback-task')!.routes![0]!.model, 'glm-5.3');
  assert.equal(children.get('fallback-task')!.allowFallback, true);
  assert.equal(checked, 1); assert.equal(JSON.stringify(f.caller.session.snapshotEvents()), before);
  for (const reply of replies) { assert.equal(JSON.parse(reply).policyBoundary, 'before-first-request'); assert.equal(JSON.parse(reply).policyScope, 'this-child'); }
});
test('invalid task policies and rejected fallback pools fail before expert child creation', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'openai-codex', model: 'gpt-6.1-sol', effort: 'medium', fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config, () => 'subagent', { ensure: async () => {}, validate: async () => { throw new Error('outside parent model pool'); } });
  const args = { role: 'coder', prompt: 'x', description: 'x' };
  await assert.rejects(f.call('delegate_expert', { ...args, retry_policy: { mode: 'until-cancelled', fallbackOnTransient: true } }), /no fallback threshold/);
  await assert.rejects(f.call('delegate_expert', { ...args, retry_policy: { maxRetries: -1 } }), /Invalid retry_policy/);
  await assert.rejects(f.call('delegate_expert', { ...args, fallback_routes: [{ provider: 'example-alt-relay', model: 'glm-5.3' }] }), /outside parent model pool/);
  assert.equal(f.nativeCalls.length, 0);
});

test('identity capture never short-circuits later serial agent-created listeners', async () => {
  const f = fixture(); let created: ((event: any) => Promise<unknown>) | undefined;
  (f.ctx as unknown as { on(name: string, listener: (event: any) => Promise<unknown>): void }).on = (name, listener) => { if (name === 'agent/created') created = listener; };
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'openai-codex', model: 'gpt-6.1-sol', effort: 'medium', fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config);
  let laterListener = false;
  f.subagents.startActivation = async (spec: any) => {
    const session = Session.create(SessionId(spec.childId), [], { version: 4, id: SessionId(spec.childId), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
    (session as unknown as { append(type: string, data: unknown): void }).append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: spec.label });
    const serialResult = await created!({ agent: { session } });
    assert.equal(serialResult, undefined); if (serialResult === undefined) laterListener = true;
    assert.equal(sessionSettings(session).identity!.role, 'executor');
    return { childId: session.id };
  };
  await f.call('delegate_expert', { role: 'coder', prompt: 'x', description: 'x', retry_policy: { mode: 'until-cancelled' } });
  assert.equal(laterListener, true);
});


test('legacy execute inputs normalize before validation while the role registry stays configurable', async () => {
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'p', model: role, effort: null, fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config);
  const schema = f.tools.get('delegate_expert').parameters.properties;
  // Roles are deployment data now: the schema advertises a free-form role string
  // validated against the live registry, not a frozen enum.
  assert.equal(schema.role.enum, undefined); assert.equal(schema.tier, undefined);
  assert.equal(schema.role.type, 'string');
  for (const [role, tier, expected] of [['explore', 'hard', 'executor-light'], ['coder', 'default', 'executor'], ['coder', 'hard', 'mentor'], ['plan', 'default', 'mentor'], ['writing', 'hard', 'writer'], ['reviewer', 'hard', 'reviewer']]) {
    const result = JSON.parse(await f.call('delegate_expert', { role, tier, description: '任务', prompt: 'test' }));
    assert.equal(result.role, expected); assert.equal(result.tier, undefined);
    const args = f.nativeCalls.at(-1).arguments;
    assert.equal(args.model, expected);
    assert.match(args.description, new RegExp(`\\[${expected}:[a-f0-9-]+\\]$`));
    assert.equal(args.agent_preset, expected === 'reviewer' ? 'subagent-readonly' : undefined);
  }
});
test('manual body is read at dispatch and read-only roles cannot override their native restriction', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-dispatch-manual-')); t.after(() => rm(root, { recursive: true, force: true }));
  const f = fixture();
  const config = parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, { provider: 'p', model: role, effort: null, fallback: null }])) });
  registerExpertDelegationTool(f.ctx, () => config, () => 'subagent', undefined, () => root);
  const writeManual = (body: string) => writeFile(join(root, 'reviewer.md'), `---\nid: reviewer\nname: Reviewer\naccess: read\nwhenToUse: delivery\nbriefNeeds: criteria\n---\n${body}`);
  await writeManual('审查正文');
  await f.call('delegate_expert', { role: 'reviewer', prompt: '验收说明', description: '审查' });
  assert.equal(f.nativeCalls.at(-1).arguments.prompt, '[角色工作要求：Reviewer]\n只做阅读和分析，不改动文件或环境。\n审查正文\n[/角色工作要求]\n\n验收说明');
  assert.equal(f.nativeCalls.at(-1).arguments.agent_preset, 'subagent-readonly');
  await writeManual('更新正文');
  await f.call('delegate_expert', { role: 'reviewer', prompt: 'task', description: '审查' });
  assert.match(f.nativeCalls.at(-1).arguments.prompt, /更新正文/);
  await f.call('delegate_expert', { role: 'consultant', prompt: 'task', description: '咨询', provider: 'custom', model: 'm' });
  assert.equal(f.nativeCalls.at(-1).arguments.agent_preset, 'subagent-readonly');
  assert.match(f.nativeCalls.at(-1).arguments.prompt, /只做阅读和分析.*task/su);
  const count = f.nativeCalls.length;
  await assert.rejects(f.call('delegate_expert', { role: 'reviewer', prompt: 'task', description: '审查', agent_preset: 'subagent' }), /Read-only roles require/);
  assert.equal(f.nativeCalls.length, count);
  await f.call('delegate_expert', { role: 'mentor', prompt: 'task', description: '解决问题' });
  assert.equal(f.nativeCalls.at(-1).arguments.agent_preset, undefined);
});


for (const [legacy, tier, canonical] of [['explore', 'hard', 'executor-light'], ['coder', 'hard', 'mentor'], ['plan', 'default', 'mentor'], ['writing', 'default', 'writer']]) {
  test(`registered configure_provider_policy accepts legacy ${legacy}/${tier} before validating the live role registry`, async () => {
    const f = fixture(); registerPolicySessionTool(f.ctx);
    const session = Session.create(SessionId(`policy-${legacy}`), [], { version: 4, id: SessionId(`policy-${legacy}`), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.caller.session.id });
    f.agents.set(session.id, { id: session.id, session, status: 'idle' });
    const tool = f.tools.get('configure_provider_policy');
    // The role field is a free-form string validated against the configurable registry.
    assert.equal(tool.parameters.properties.expert_role.enum, undefined);
    assert.equal(tool.parameters.properties.expert_tier, undefined);
    const reply = JSON.parse(await f.call('configure_provider_policy', { session_id: session.id, expert_role: legacy, expert_tier: tier }));
    assert.deepEqual(reply.settings.identity, { role: canonical, source: 'delegation' });
    assert.deepEqual(await resolvePolicyIdentity(session), { role: canonical, source: 'delegation' });
    assert.equal(f.flushes(), 1);
    await assert.rejects(f.call('configure_provider_policy', { expert_role: legacy, expert_tier: tier }), /Only a parent/);
    await assert.rejects(f.call('configure_provider_policy', { session_id: 'foreign', expert_role: legacy, expert_tier: tier }), /must be resident/);
  });
}

test('delegate_expert invokes real dsh-tools ToolsService.execute using ToolBatchInput contract', async t => {
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('../package.json', import.meta.url));
  const load = (name: string) => import(req.resolve(name));
  const { Context } = await import(createRequire(req.resolve('@deepseek-ai/dsh-tools')).resolve('@deepseek-ai/cordis'));
  const { default: ToolsService, defineTool } = await load('@deepseek-ai/dsh-tools');
  const { NativeToolRegistry } = await load('@deepseek-ai/dsh-tools/pipeline');
  const { ToolCallId } = await load('@deepseek-ai/dsh-llm');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const name of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools']) {
    const mod = await load(name);
    await ctx.plugin(mod.default ?? mod);
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  ctx.tools.setRoot(new NativeToolRegistry());
  const forwarded: Array<Record<string, unknown>> = [];
  ctx.provide('subagents', {} as never);
  ctx.tools.register(defineTool({
    name: 'subagent',
    description: 'Native subagent fixture.',
    parameters: {
      description: { type: 'string', required: true },
      prompt: { type: 'string', required: true },
      provider: { type: 'string' },
      model: { type: 'string' },
      agent_preset: { type: 'string', enum: ['subagent-readonly'] },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true },
          subagentId: { type: 'string', required: true },
          name: { type: 'string', required: true },
        },
      },
      render: (_args: unknown, value: { name: string }) => [{ type: 'text', text: `started subagent ${value.name}` }],
    },
    execute: async (args: Record<string, unknown>) => {
      forwarded.push(args);
      return { kind: 'activation', subagentId: 'session-child-inherit', name: 'child-1' };
    },
  }));
  registerExpertDelegationTool(
    ctx,
    () => parseExpertRouting({ version: 2, roles: Object.fromEntries(EXPERT_ROLES.map(r => [r, { provider: 'openai', model: 'gpt-6.1', effort: null, fallback: null }])) }),
    () => 'subagent',
    undefined,
    () => undefined,
    () => ({ mode: 'inheritParent', access: 'write', tier: 'standard' }),
  );
  await new Promise(resolve => setTimeout(resolve, 20));
  const parentSession = Session.create(SessionId('session-parent-batch'));
  const agent = { id: parentSession.id, session: parentSession, status: 'running' };
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: ToolCallId('call-expert-1'),
      name: 'delegate_expert',
      arguments: JSON.stringify({ role: 'executor-light', description: 'Inherit check', prompt: 'Do work' }),
    }],
    signal: new AbortController().signal,
    agent: agent as never,
  });
  const outcome = batch.results[0]?.result;
  assert.ok(outcome && !outcome.isError, JSON.stringify(outcome));
  const payload = JSON.parse(String(outcome.value));
  assert.equal(payload.subagentId, 'session-child-inherit');
  assert.equal(payload.role, 'executor-light');
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0]!.provider, undefined);
  assert.equal(forwarded[0]!.model, undefined);
});
