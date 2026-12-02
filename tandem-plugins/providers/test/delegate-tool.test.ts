import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Context, type FiberState } from '@deepseek-ai/cordis';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { DEFAULT_EXPERT_ROUTING, EXPERT_ROLES, expertRoutingGuide } from '../src/delegation.js';
import { delegationPreset, registerDelegationTools } from '../src/delegate-tool.js';
import { ownEvents, resolvePolicyIdentity, sessionSettings } from '../src/policy-session.js';
import { cleanEvalSelection, verifyCleanEvalRoute } from '../src/eval-clean-policy.js';
import { addCatalogModels, materializeExpertRoutingV4, migrateModelRouting, projectExpertRouting, modelSources, resolveModelRouting, type RoutingResolution } from '../src/model-routing.js';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';
import { LlmAdapter, LlmRuntime, ReasoningEffortId, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { requestedAgentOptions, preflightChildLlmRoute } from '../../../packages/subagent/subagent-delegation/src/model-selection.ts';
import { Config } from '../src/index.js';
import { ROLE_INFO } from '../src/role-identity.js';
import type { ExternalActivity } from '../src/external-activity.js';
import type { ExternalTaskRecord } from '../src/external-runtime.js';

// Structural service mock: this plugin's installed core links precede subagent-delegation.
// Dynamic request/hook fields intentionally mirror the external service rather than importing its new package.
function fixture(flags: { delegateTool?: boolean; legacyDelegateExpert?: boolean; cleanEvaluation?: boolean } = { delegateTool: true, legacyDelegateExpert: false }, manualDir?: string, resolution?: RoutingResolution, native?: { llm: LlmRuntime; pool?: { provider: string; model: string }[] }, external?: Promise<{ stopReason: string }>) {
  const tools = new Map<string, ToolDefinition>();
  const disposers: (() => void)[] = [];
  const parent = { id: SessionId('main'), session: Session.create(SessionId('main')), options: { provider: 'created', model: 'stale', reasoningEffort: 'low' } };
  const current = { provider: 'selected', model: 'current', reasoningEffort: 'high' };
  const starts: unknown[] = [];
  const calls: Record<string, any>[] = []; // consumer-neutral JSON fields and executable hooks supplied by the mock seam
  const children: Session[] = [];
  const order: string[] = [];
  let registration: object | undefined;
  let flushOk = true;
  let refusal: Error | undefined;
  let beforeStart: (() => void) | undefined;
  let beforeRequest: ((child: Session) => void | Promise<void>) | undefined;
  let serviceAvailable = true;
  let disposed = false;
  const service = {
    register(config: object) { registration = config; return Object.freeze({ token: Symbol() }); },
    async resolve(caller: typeof parent, request: Record<string, any>, policy: object, signal: AbortSignal) {
      assert.equal(caller, parent); assert.ok(policy); signal.throwIfAborted();
      if (refusal) throw refusal;
      if (native) {
        const modelRequest = { provider: request.provider, model: request.model, reasoning_effort: request.reasoningEffort };
        const selection = { ...current, reasoningEffort: ReasoningEffortId(current.reasoningEffort) };
        const childOptions = requestedAgentOptions(selection, undefined, modelRequest, true);
        await preflightChildLlmRoute(native.llm, selection, childOptions, signal);
      }
      calls.push(request);
      return request;
    },
    async start(request: Record<string, any>, signal: AbortSignal, hooks: { beforeChildStart(child: { session: Session }, signal: AbortSignal): Promise<void> }) {
      starts.push(hooks);
      beforeStart?.();
      const id = SessionId(`child-${children.length}`);
      if (request.externalProvider) return { childId: id, result: external };
      const child = Session.create(id, [], { version: 4, id, createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: parent.id, agentPreset: request.agentPreset });
      children.push(child);
      await hooks.beforeChildStart({ session: child, ctx: { get: () => ({ get: (name: string) => ['web_search', 'web_fetch'].includes(name) ? {} : undefined }) } } as never, signal);
      order.push('first-request');
      await beforeRequest?.(child);
      // Core owns compatible route inheritance; verify that VSP does not replace it with creation options.
      return { childId: id, selected: { ...current, ...request.provider === undefined ? {} : { provider: request.provider, model: request.model }, ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort } } };
    },
  };
  const services: Record<string, unknown> = {
    tools: { register(tool: ToolDefinition) { tools.set(tool.name, tool); return () => { tools.delete(tool.name); }; } },
    subagents: {}, subagentDelegation: service,
    privateBrowserTaskPolicy: { validate(role: string, readonly: boolean, browser: { mode?: string; proxyProfile?: string }) {
      if (readonly && browser.mode === 'shared' || browser.proxyProfile === 'unknown') throw new Error(`Browser request denied for ${role}.`);
    } },
    ...(native?.pool ? { subagentModelSelection: { current: () => ({ enabled: true, allowedModels: native.pool }) } } : {}),
  };
  const routes = resolution ? Object.values(resolution.modelRouting.models).flatMap(model => Object.values(model.implementations).map(impl => ({ provider: impl.provider, model: impl.model }))) : [];
  const sessions = { get: () => parent.session, async flush() { order.push('flush'); return flushOk; } };
  const ctx = {
    root: { sessions }, tools: services.tools,
    fiber: { get state() { return disposed ? null : 2 satisfies FiberState.ACTIVE; } },
    llm: native?.llm ?? { listProviders: () => [...new Set(routes.map(route => route.provider))].map(id => ({ id })), listModels: async (provider: string) => routes.filter(route => route.provider === provider).map(route => ({ id: route.model })), resolveModelInfo: async () => ({ reasoning: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id })) } }) },
    get(name: string) { return name === 'subagentDelegation' && !serviceAvailable ? undefined : services[name]; },
    inject(deps: string[], callback: (scope: Context) => void) { if (deps.every(dep => services[dep])) callback(ctx as never); },
    effect(setup: () => unknown) { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose as () => void); },
    on() {},
    sessions: { ...sessions, flush() {
      if (disposed) throw new Error('sessions accessed from an inactive scope');
      return sessions.flush();
    } },
    logger() { if (disposed) throw new Error('logger accessed from an inactive scope'); return { warn: (message: string) => order.push(message) }; },
  };
  const access = { async ensure() { order.push('inherit-policy'); }, async validate(_session: unknown, routes: readonly { provider: string; model: string }[]) { if (routes.some(route => route.provider === 'denied')) throw new Error('fallback outside parent pool'); } };
  registerDelegationTools(ctx as never, { ...flags, routing: () => resolution ? projectExpertRouting(resolution) : DEFAULT_EXPERT_ROUTING, ...(resolution ? { modelRouting: () => resolution } : {}), manualDir: () => manualDir, access,
    ...(external ? { externalProviders: ['fixture-acp'], externalModels: () => [{ provider: 'fixture-acp', model: 'fixture', name: 'Fixture', efforts: [], readonlyRoles: 'trust-instructions' }] } : {}) });
  const call = (args: object, signal = new AbortController().signal, callId = ToolCallId('call'), rootCallId = callId) => tools.get('delegate')!.execute(args, { agent: parent, signal, callId, rootCallId } as never);
  return { tools, call, calls, starts, children, order, current, parent, beforeStart(fn: typeof beforeStart) { beforeStart = fn; }, registration: () => registration, beforeRequest(fn: typeof beforeRequest) { beforeRequest = fn; }, failFlush() { flushOk = false; }, refuse(error: Error) { refusal = error; }, unavailable() { serviceAvailable = false; disposers[0]!(); }, dispose() { disposed = true; for (const dispose of disposers.reverse()) dispose(); } };
}

test('external delegates report ignored native policies and reject context inheritance and Manager tasks', async () => {
  const f = fixture(undefined, undefined, undefined, undefined, Promise.resolve({ stopReason: 'completed' }));
  const request = { task: 'External task', model: { provider: 'fixture-acp', model: 'fixture' }, model_override_reason: 'experiment' };
  await assert.rejects(f.call({ ...request, inherit_context: true }), /Omit inherit_context or choose a native provider/);
  await assert.rejects(f.call({ ...request, role: 'manager' }), /Choose a native provider for Manager tasks/);
  assert.equal(f.calls.length, 0);
  const output = await f.call({
    ...request,
    fallback: { allow: true, routes: [{ provider: 'denied', model: 'unknown' }] },
    retry: { maxRetries: -1 },
  });
  assert.ok(output && typeof output === 'object' && 'ignoredNativePolicy' in output);
  assert.deepEqual(output.ignoredNativePolicy, ['fallback', 'retry']);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.externalProvider, 'fixture-acp');
  assert.equal(f.calls[0]!.inheritContext, false);
  assert.equal(f.children.length, 0);
});

test('native task policy flags leave an automatically selected ACP fallback eligible', async () => {
  const routing = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  const role = routing.expertRouting.roles.executor!;
  for (const source of Object.keys(routing.modelRouting.models[role.model]!.implementations)) {
    routing.modelRouting.sources[source]!.enabled = false;
  }
  addCatalogModels(routing, [{ provider: 'fixture-acp', model: 'fixture', execution: 'external', name: 'Fixture', efforts: [] }]);
  role.onAllSourcesDown = { mode: 'fallback', models: ['local/fixture-acp/fixture'], returnAfterMinutes: 10 };
  const f = fixture(undefined, undefined, routing, undefined, Promise.resolve({ stopReason: 'completed' }));
  await f.call({ task: 'External fallback', fallback: { allow: false }, retry: { mode: 'until-cancelled' } });
  assert.equal(f.calls[0]!.externalProvider, 'fixture-acp');
  assert.deepEqual(f.calls[0]!.externalModel, { model: 'fixture' });
});

test('context inheritance prefers a native source of the same model over the first ACP source', async () => {
  const routing = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  addCatalogModels(routing, [{ provider: 'fixture-acp', model: 'fixture', execution: 'external', name: 'Fixture', efforts: [] }]);
  const modelId = 'local/fixture-acp/fixture';
  const model = routing.modelRouting.models[modelId]!;
  const provider = 'fixture-native';
  routing.modelRouting.sources[provider] = { id: provider, name: 'Native', kind: 'custom', enabled: true, accounts: [] };
  model.implementations[provider] = { provider, model: 'fixture' };
  const f = fixture(undefined, undefined, routing, undefined, Promise.resolve({ stopReason: 'completed' }));
  const args = { task: 'Check the earlier clue', model: { model: modelId }, model_override_reason: 'experiment' };
  await f.call(args);
  await f.call({ ...args, inherit_context: true });
  assert.equal(f.calls[0]!.externalProvider, 'fixture-acp');
  assert.equal(f.calls[1]!.provider, provider);
  assert.equal(f.calls[1]!.model, 'fixture');
  assert.equal(f.calls[1]!.inheritContext, true);
});

test('context inheritance on an ACP-only model suggests an executor-light native task', async () => {
  const routing = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  addCatalogModels(routing, [{ provider: 'fixture-acp', model: 'fixture', execution: 'external', name: 'Fixture', efforts: [] }]);
  const f = fixture(undefined, undefined, routing, undefined, Promise.resolve({ stopReason: 'completed' }));
  await assert.rejects(
    f.call({ task: 'Check the earlier clue', model: { model: 'local/fixture-acp/fixture' }, model_override_reason: 'experiment', inherit_context: true }),
    /Omit inherit_context or choose a native provider\. .*role="executor-light" with inherit_context=true/,
  );
  assert.equal(f.calls.length, 0);
});

test('disposing the delegate scope cancels ACP activity writes while settlement still flushes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  let resolveResult!: (result: { stopReason: string }) => void;
  const result = new Promise<{ stopReason: string }>(resolve => { resolveResult = resolve; });
  const f = fixture(undefined, undefined, undefined, undefined, result);
  await f.call({ task: 'External task', model: { provider: 'fixture-acp', model: 'fixture' }, model_override_reason: 'experiment' });
  const update = f.calls[0]!.onActivity as (activity: ExternalActivity) => void;
  update({ lastActivityAt: 1_000, updateCounts: { tool_call: 1 } });
  f.dispose();
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.order, ['flush']);
  update({ lastActivityAt: 31_000, updateCounts: { tool_call: 2 } });
  resolveResult({ stopReason: 'completed' });
  await result;
  await Promise.resolve();
  assert.deepEqual(f.order, ['flush', 'flush']);
  const receipts = ownEvents(f.parent.session).filter(event => event.type === 'plugin:vsp/external-task').map(event => event.data as ExternalTaskRecord);
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts.at(-1), { ...receipts[0], at: 31_000, status: 'completed', lastActivityAt: 1_000, updateCounts: { tool_call: 1 } });
});

test('config defaults preserve legacy deployment and candidate flags expose only delegate', () => {
  const defaults = Config({});
  assert.equal(defaults.agentTrigger, true); assert.equal(Config({ agentTrigger: false }).agentTrigger, false);
  assert.equal(defaults.delegateTool, false); assert.equal(defaults.legacyDelegateExpert, true); assert.equal(defaults.syncTeams, false);
  const old = fixture({}); assert.deepEqual([...old.tools.keys()], ['delegate_expert']);
  const candidate = fixture(); assert.deepEqual([...candidate.tools.keys()], ['delegate']);
  assert.deepEqual(candidate.registration(), { provider: 'spawn', forkProvider: 'fork', agentPreset: 'subagent', allowedAgentPresets: ['subagent', 'subagent-readonly', 'manager'], modelSelectionSettings: true, enforceHostModelPool: true, maxDepth: 2 });
  candidate.dispose(); assert.equal(candidate.tools.size, 0);
  const compatibility = fixture({ delegateTool: true }); assert.deepEqual([...compatibility.tools.keys()], ['delegate']);
});

test('delegate_eval preserves literal input and fixes the policy before the first request', async () => {
  const f = fixture({ cleanEvaluation: true, legacyDelegateExpert: false });
  const tool = f.tools.get('delegate_eval')!;
  const prompt = '  raw prompt\n\n ';
  const args = { prompt, provider: 'fixture-provider', model: 'fixture-model', effort: 'high' };
  const exec = { agent: f.parent, signal: new AbortController().signal } as never;
  f.beforeRequest(child => {
    assert.deepEqual(cleanEvalSelection(child), { provider: args.provider, model: args.model, effort: 'high', tools: 'none' });
    const fixed = sessionSettings(child, { sessions: { [child.id]: { allowFallback: true, allowChannelFallback: true, cpaFailover: 'always', routes: [{ provider: 'other', model: 'm' }] } } });
    assert.equal(fixed.allowFallback, false);
    assert.equal(fixed.allowChannelFallback, false);
    assert.equal(fixed.cpaFailover, 'never');
    assert.deepEqual(fixed.routes, []);
  });
  assert.deepEqual(await tool.execute(args, exec), { sessionId: 'child-0' });
  assert.deepEqual(f.calls[0], { prompt, provider: args.provider, model: args.model, reasoningEffort: 'high',
    agentPreset: 'eval-clean', inheritContext: false, source: 'service', delivery: 'parent', label: '测评 · 纯净' });
  assert.equal('batchCallId' in Object(f.starts[0]), false);
  assert.equal('maxDepth' in Object(f.registration()), false);
  const worker = { ...f.parent, session: Session.create(SessionId('worker'), [], { version: 4, id: SessionId('worker'), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: f.parent.id, agentPreset: 'subagent' }) };
  await assert.rejects(tool.execute(args, { agent: worker, signal: new AbortController().signal } as never), /Only Main and Manager/);
  await assert.rejects(tool.execute({ ...args, tools: 'bash' }, exec));
  assert.equal(f.calls.length, 1);
});

test('a clean evaluation pinned without effort refuses a later resolved high default', () => {
  const route = { provider: 'fixture', model: 'model' };
  assert.doesNotThrow(() => verifyCleanEvalRoute({ ...route, tools: 'none' }, route));
  assert.throws(() => verifyCleanEvalRoute({ ...route, tools: 'none' }, { ...route, reasoningEffort: ReasoningEffortId('high') }), { code: 'EVAL_ROUTE_CHANGED' });
});

test('delegate advertises only the approved English parameter surface and ignores undeclared authority fields', async () => {
  const f = fixture(); const tool = f.tools.get('delegate')!;
  assert.equal(tool.description, 'Delegate one scoped task and receive its result asynchronously. Role and position determine working methods and available permissions; the Host selects a route that can carry out the task. Use send_message for follow-ups; completion is reported without polling.');
  const parameters = tool.parameters as { properties: Record<string, { description?: string }> };
  assert.deepEqual(Object.keys(parameters.properties), ['task', 'role', 'name', 'files', 'scope', 'stop_when', 'timebox_minutes', 'verify_level', 'tier', 'model', 'model_override_reason', 'effort', 'inherit_context', 'browser', 'fallback', 'retry']);
  assert.equal(parameters.properties.task!.description, 'Goal, scope, constraints and expected output. When inherit_context=true, the child sees completed prior turns only. Include the new instruction from the current turn without copying earlier turns.');
  await f.call({ task: 'Review', role: 'reviewer', agent_preset: 'privileged', backend: 'external', cwd: '/extra-access', tier: 'hard' });
  assert.equal(f.calls[0]!.agentPreset, 'subagent-readonly'); assert.equal(f.calls[0]!.cwd, undefined);
});

test('delegate validates browser overrides before starting and records only the named profile', async () => {
  const f = fixture();
  await assert.rejects(f.call({ task: 'Review', role: 'reviewer', browser: { mode: 'shared' } }), /Browser request denied/);
  await assert.rejects(f.call({ task: 'Execute', browser: { proxyProfile: 'unknown' } }), /Browser request denied/);
  assert.equal(f.calls.length, 0);
  const browser = { mode: 'isolated', proxyProfile: 'fixture' };
  await f.call({ task: 'Execute', browser });
  const identity = ownEvents(f.children[0]!).find(e => e.type === 'plugin:vsp/policy-identity');
  assert.deepEqual((identity?.data as { assignment?: { browser?: unknown } } | undefined)?.assignment?.browser, browser);
});

test('delegate defaults to Executor with independent context and a deterministic 24-codepoint label', async () => {
  const f = fixture();
  const task = '中文任务😀'.repeat(10) + '\nScope and acceptance';
  const { assignment, ...result } = await f.call({ task }) as { assignment: Record<string, unknown>; name: string };
  assert.equal(assignment.tier, 'standard'); assert.equal(assignment.verifyLevel, 'targeted');
  assert.deepEqual(result, { subagentId: 'child-0', role: 'executor', name: [...task.split('\n')[0]!].slice(0, 24).join('') });
  assert.deepEqual({ ...f.calls[0], prompt: f.calls[0]?.prompt[1]?.text }, { prompt: task, label: (result as { name: string }).name, agentPreset: 'subagent', inheritContext: false, source: 'service', delivery: 'parent', provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' });
});

test('every role uses its fixed preset even with inherited context', async () => {
  for (const role of [...EXPERT_ROLES, 'manager'] as const) {
    const f = fixture(); await f.call({ task: 'scope', role, name: '任务', inherit_context: true });
    assert.equal(f.calls[0]!.agentPreset, delegationPreset(role)); assert.equal(f.calls[0]!.inheritContext, true);
    assert.equal(f.calls[0]!.label, '任务');
    assert.equal(delegationPreset(role), role === 'manager' ? 'manager' : ['reviewer', 'consultant'].includes(role) ? 'subagent-readonly' : 'subagent');
  }
});

for (const version of [3, 4]) test(`delegate keeps built-in read-only presets even with stale v${version} role metadata`, async t => {
  const base = admissionRouting();
  const roles = ['reviewer', 'reviewer-doc', 'consultant'];
  for (const role of roles) {
    base.expertRouting.roles[role] = { ...base.expertRouting.roles[role]!, access: 'write', model: 'deepseek-flash', effort: null };
    // Simulate stale published metadata independently from the routing snapshot.
    const info = ROLE_INFO[role]!;
    t.after(() => { ROLE_INFO[role] = info; });
    ROLE_INFO[role] = { ...info, access: 'write' };
  }
  const expertRouting = version === 3 ? base.expertRouting : materializeExpertRoutingV4(base.expertRouting);
  const f = fixture(undefined, undefined, { ...base, expertRouting });
  t.after(() => f.dispose());
  for (const role of roles) {
    await f.call({ task: 'Read only', role });
    assert.equal(f.calls.at(-1)?.agentPreset, 'subagent-readonly');
  }
  await f.call({ task: 'Implement', role: 'executor' });
  assert.equal(f.calls.at(-1)?.agentPreset, 'subagent');
});

test('Manager leaves current Main route and effort inheritance to native resolution, independently of expert routing', async () => {
  const f = fixture(); await f.call({ task: 'Coordinate', role: 'manager' });
  assert.equal(f.calls[0]!.provider, undefined); assert.equal(f.calls[0]!.model, undefined); assert.equal(f.calls[0]!.reasoningEffort, undefined);
  assert.deepEqual(await resolvePolicyIdentity(f.children[0]!), { role: 'manager', source: 'delegation', tier: 'standard' });
  await f.call({ task: 'Coordinate', role: 'manager', effort: 'medium' });
  assert.equal(f.calls[1]!.reasoningEffort, 'medium');
  await f.call({ task: 'Coordinate', role: 'manager', model_override_reason: 'user_requested', model: { provider: 'custom', model: 'explicit' } });
  assert.equal(f.calls[2]!.provider, 'custom'); assert.equal(f.calls[2]!.model, 'explicit'); assert.equal(f.calls[2]!.reasoningEffort, undefined);
});

test('model overrides clear recommended effort only for a changed route', async () => {
  const f = fixture();
  await f.call({ task: 'x', model_override_reason: 'route_unavailable', model: { provider: 'custom', model: 'different' } }); assert.equal(f.calls[0]!.reasoningEffort, undefined);
  await f.call({ task: 'x', model_override_reason: 'experiment', model: { provider: 'openai-codex', model: 'gpt-6.1-sol' } }); assert.equal(f.calls[1]!.reasoningEffort, 'high');
  await f.call({ task: 'x', model_override_reason: 'route_unavailable', model: { provider: 'custom', model: 'different' }, effort: 'low' }); assert.equal(f.calls[2]!.reasoningEffort, 'low');
});

test('files are prepended as paths and only the external task includes the current role manual', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-delegate-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'reviewer.md'), '---\nid: reviewer\nname: Reviewer\naccess: read\nwhenToUse: Before delivery\nbriefNeeds: Scope\n---\nCheck acceptance with evidence.\n');
  const f = fixture(undefined, dir, undefined, undefined, Promise.resolve({ stopReason: 'completed' }));
  const task = '核对代码🙂\n```tex\n\\begin{align} 原样 \\end{align}\n```\n'.repeat(100);
  const args = { task, role: 'reviewer', files: ['/not/read/by/parent', 'with spaces.ts'] };
  await f.call(args);
  const prompt = f.calls[0]!.prompt;
  assert.ok(Array.isArray(prompt));
  assert.equal(prompt[0].type, 'text');
  const files = '先读这些文件：\n- /not/read/by/parent\n- with spaces.ts\n\n';
  assert.ok(prompt[0].text.startsWith(files + '[派工约定]'));
  assert.doesNotMatch(prompt[0].text, /\[角色工作要求/);
  assert.equal(prompt[1]?.type, 'text');
  assert.deepEqual(Buffer.from(prompt[1].text), Buffer.from(task));
  await f.call({ ...args, model: { provider: 'fixture-acp', model: 'fixture' }, model_override_reason: 'experiment' });
  const external = f.calls[1]!.prompt;
  assert.ok(Array.isArray(external));
  assert.ok(external[0].text.startsWith(files + '[角色工作要求：Reviewer]\n只做阅读和分析，不改动文件或环境。\nCheck acceptance with evidence.\n[/角色工作要求]\n\n[派工约定]'));
});

test('identity and validated fallback/retry are flushed before the first request; no label nonce', async () => {
  const f = fixture();
  f.beforeRequest(async child => {
    assert.deepEqual(f.order, ['inherit-policy', 'flush', 'first-request']);
    assert.deepEqual(await resolvePolicyIdentity(child), { role: 'media', source: 'delegation', tier: 'standard' });
    const policy = sessionSettings(child);
    assert.equal(policy.allowFallback, false); assert.equal(policy.allowChannelFallback, false); assert.equal(policy.cpaFailover, 'never');
    assert.deepEqual(policy.routes, [{ provider: 'custom', model: 'target' }]);
    assert.equal(policy.retry?.goalMaxRetries, 3); assert.equal(policy.retry?.goalMaxElapsedMs, 1000);
  });
  await f.call({ task: 'Make slides', role: 'media', name: '幻灯片', fallback: { allow: false, allow_channel: false, cpa_failover: 'never', routes: [{ provider: 'custom', model: 'target' }] }, retry: { maxRetries: 3, maxElapsedMs: 1000 } });
  assert.equal(f.calls[0]!.label, '幻灯片');
  const record = ownEvents(f.children[0]!).find(e => e.type === 'plugin:vsp/policy-identity');
  assert.equal((record?.data as { assignment?: { tier: string } })?.assignment?.tier, 'standard');
});

test('invalid tool JSON and policy options cannot start a child', async () => {
  const f = fixture();
  for (const args of [{}, { task: '' }, { task: 'x', role: 'admin' }, { task: 'x', name: '' }, { task: 'x', model: { provider: 'p' } }, { task: 'x', model: { provider: '', model: '' } }, { task: 'x', files: [123] }, { task: 'x', inherit_context: 'yes' }, { task: 'x', fallback: { routes: [] } }, { task: 'x', retry: { maxRetries: -1 } }, { task: 'x', retry: { mode: 'until-cancelled', fallbackOnTransient: true } }, { task: 'x', fallback: { allow: true, routes: [{ provider: 'denied', model: 'm' }] } }]) await assert.rejects(f.call(args), JSON.stringify(args));
  assert.equal(f.children.length, 0);
});

test('service admission refusal is returned unchanged and flush failure prevents first request', async () => {
  const f = fixture(); const denied = new Error('Only Main may delegate Manager'); f.refuse(denied);
  await assert.rejects(f.call({ task: 'x', role: 'manager' }), error => error === denied);
  const broken = fixture(); broken.failFlush(); await assert.rejects(broken.call({ task: 'x' }), /could not be persisted/); assert.ok(!broken.order.includes('first-request'));
  const cancelled = fixture(); const abort = new AbortController(); abort.abort(); await assert.rejects(cancelled.call({ task: 'x' }, abort.signal)); assert.equal(cancelled.children.length, 0);
  const absent = fixture(); absent.unavailable(); await assert.rejects(absent.call({ task: 'x' }), /service is unavailable/);
});

test('legacy protocol keeps only role principles and defers availability to the current session', () => {
  const guide = expertRoutingGuide(DEFAULT_EXPERT_ROUTING, {}, undefined, true);
  assert.match(guide, /按当前会话提供的动作选择角色/); assert.doesNotMatch(guide, /只有主线可派|trust-instructions/);
  assert.doesNotMatch(guide, /delegate_expert|原生 Subagent|才用 fork/);
  // Roles and dispatch principles only: no model, provider or fallback tables leak into the guide.
  assert.match(guide, /executor \(Executor\) \[可写\]/);
  assert.doesNotMatch(guide, /（渠道 [a-z0-9-]+）|effort=[a-z]+/);
});

test('v3 delegated children retain every same-model source and all cross-model role fallbacks', async () => {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  const family = r.modelRouting.families.gpt!;
  for (const id of ['fixture-gpt-a', 'fixture-gpt-b']) {
    r.modelRouting.sources[id] = { id, name: id, enabled: true, kind: 'relay', accounts: [] };
    r.modelRouting.models['gpt-6.1-sol']!.implementations[id] = { provider: id, model: 'gpt-6.1-sol' };
    family.policy.steps.push({ source: id, when: ['auth', 'quota', 'failures', 'unavailable'] });
  }
  r.expertRouting.roles.executor!.onAllSourcesDown = { mode: 'fallback', models: ['k3.1-pro', 'glm-5.3'], returnAfterMinutes: 7 };
  const f = fixture(undefined, undefined, r);
  await f.call({ task: 'Use the configured full role policy' });
  const child = f.children[0]!, policy = sessionSettings(child);
  assert.equal(policy.routes, undefined);
  assert.equal(policy.allowFallback, undefined);
  assert.equal(policy.modelId, 'gpt-6.1-sol');
  const routes = [
    ...modelSources(r.modelRouting, 'gpt-6.1-sol'),
    ...modelSources(r.modelRouting, 'k3.1-pro'),
    ...modelSources(r.modelRouting, 'glm-5.3'),
  ].map(({ provider, model }) => ({ provider, model }));
  const runtime: PolicyRuntime = {
    listProviders: () => [...new Set(routes.map(r => r.provider))].map(id => ({ id, name: id })),
    listModels: async provider => routes.filter(r => r.provider === provider).map(r => ({ id: r.model, name: r.model })),
    resolveModelInfo: async () => ({}), stream: async function* () {},
  };
  const controller = createProviderPolicyController(runtime, { modelRouting: () => r, config: { retry: { maxRetries: routes.length - 1 } } });
  const signal = new AbortController().signal, event = { agent: { session: child }, turn: 1, step: 1, signal };
  const failed: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_UNAVAILABLE', status: 404, message: 'missing model' } } };
  for (const [index, expected] of routes.entries()) {
    const actual = await controller.request(event, async () => routes[0]!);
    assert.deepEqual(actual, expected);
    for await (const _chunk of controller.stream({ ...expected, sessionId: child.id, signal, messages: [] }, async function* () { yield failed; })) { /* consume failure */ }
    assert.deepEqual(await controller.requestError({ ...event, provider: expected.provider }, async () => undefined), index < routes.length - 1 ? { kind: 'retry' } : undefined);
  }
  assert.ok(routes.filter(r => r.model === 'gpt-6.1-sol').length >= 3);
  controller.clear(); f.dispose();
});
test('v3 delegation writes session routes only for an explicit caller override', async () => {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING)), f = fixture(undefined, undefined, r);
  const routes = [{ provider: 'example-alt-relay', model: 'k3.1-pro' }];
  await f.call({ task: 'Explicit fallback', fallback: { allow: true, routes } });
  assert.deepEqual(sessionSettings(f.children[0]!).routes, routes);
  f.dispose();
});

class AdmissionAdapter extends LlmAdapter {
  constructor(public models = ['deepseek-flash']) { super(); }
  override async listModels(provider: string) { return this.models.map(id => ({ provider, id, name: id })); }
  async *stream(): AsyncIterable<StreamChunk> { assert.fail('Admission must not send model requests'); }
}
function admissionRouting() {
  const routing = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  for (const role of ['frontend', 'media']) routing.expertRouting.roles[role] = { ...routing.expertRouting.roles[role]!, model: 'deepseek-flash', effort: null };
  routing.modelRouting.families.deepseek!.policy.steps = [{ source: 'deepseek-official', when: [] }];
  const id = 'example-alt-relay';
  routing.modelRouting.sources[id] = { id, name: 'Fixture relay', enabled: true, kind: 'relay', accounts: [] };
  routing.modelRouting.models['deepseek-flash']!.implementations[id] = { provider: id, model: 'deepseek-flash' };
  return routing;
}
test('automatic role and model-only delegates pass native admission when the policy primary is unregistered', async () => {
  const ctx = new Context(), llm = new LlmRuntime(ctx);
  const remove = llm.registerAdapter(['example-alt-relay'], new AdmissionAdapter());
  const native = { llm, pool: [{ provider: 'example-alt-relay', model: 'deepseek-flash' }] };
  const f = fixture(undefined, undefined, admissionRouting(), native);
  try {
    for (const args of [{ role: 'frontend' }, { role: 'media' }, { model_override_reason: 'experiment', model: { model: 'deepseek-flash' } }]) await f.call({ task: 'admission only', ...args });
    assert.equal(f.children.length, 3);
    assert.ok(f.calls.every(call => call.provider === 'example-alt-relay' && call.model === 'deepseek-flash'));
    assert.deepEqual(f.children.map(child => sessionSettings(child).explicitProvider), [false, false, true]);
    assert.ok(f.children.every(child => sessionSettings(child).modelId === 'deepseek-flash'));
  } finally { f.dispose(); remove(); await ctx.fiber.dispose(); }
});
test('automatic delegation samples the current Host pool and does not grant a catalog-only route', async () => {
  const ctx = new Context(), llm = new LlmRuntime(ctx), remove = llm.registerAdapter(['deepseek-official', 'example-alt-relay'], new AdmissionAdapter());
  const native = { llm, pool: [{ provider: 'example-alt-relay', model: 'deepseek-flash' }] };
  const f = fixture(undefined, undefined, admissionRouting(), native);
  try {
    await f.call({ task: 'current pool', role: 'frontend' });
    assert.equal(f.calls[0]!.provider, 'example-alt-relay');
    native.pool.splice(0);
    await assert.rejects(f.call({ task: 'revoked', role: 'frontend' }), /no available permitted source/);
    assert.equal(f.children.length, 1);
  } finally { f.dispose(); remove(); await ctx.fiber.dispose(); }
});
test('explicit provider remains exact and uses the same current pool as automatic selection', async () => {
  const ctx = new Context(), llm = new LlmRuntime(ctx), remove = llm.registerAdapter(['example-alt-relay'], new AdmissionAdapter());
  const native = { llm, pool: [{ provider: 'example-alt-relay', model: 'deepseek-flash' }] };
  const routing = admissionRouting(), f = fixture(undefined, undefined, routing, native);
  try {
    await assert.rejects(f.call({ task: 'exact unavailable', model_override_reason: 'experiment', model: { provider: 'deepseek-official', model: 'deepseek-flash' } }), /not in the current Host model pool/i);
    assert.equal(f.children.length, 0);
    await f.call({ task: 'exact available', model_override_reason: 'experiment', model: { provider: 'example-alt-relay', model: 'deepseek-flash' } });
    const policy = sessionSettings(f.children[0]!);
    assert.equal(policy.explicitProvider, true);
    assert.equal(policy.allowFallback, false);
    assert.equal(policy.allowChannelFallback, false);
    assert.deepEqual(policy.intentRoute, { provider: 'example-alt-relay', model: 'deepseek-flash' });
    routing.modelRouting.sources['example-alt-relay']!.enabled = false;
    await assert.rejects(f.call({ task: 'disabled', user_specified: true, model_override_reason: 'experiment', model: { provider: 'example-alt-relay', model: 'deepseek-flash' } }), { code: 'route-unavailable' });
    assert.equal(f.children.length, 1);
  } finally { f.dispose(); remove(); await ctx.fiber.dispose(); }
});
test('automatic delegation refreshes model discovery rather than caching an unavailable primary', async () => {
  const ctx = new Context(), llm = new LlmRuntime(ctx), primary = new AdmissionAdapter([]);
  const removePrimary = llm.registerAdapter(['deepseek-official'], primary), removeRelay = llm.registerAdapter(['example-alt-relay'], new AdmissionAdapter());
  const native = { llm, pool: [{ provider: 'example-alt-relay', model: 'deepseek-flash' }, { provider: 'deepseek-official', model: 'deepseek-flash' }] };
  const f = fixture(undefined, undefined, admissionRouting(), native);
  try {
    await f.call({ task: 'primary unavailable', role: 'frontend' });
    primary.models.push('deepseek-flash');
    await f.call({ task: 'primary recovered', role: 'frontend' });
    assert.deepEqual(f.calls.map(call => call.provider), ['example-alt-relay', 'deepseek-official']);
  } finally { f.dispose(); removePrimary(); removeRelay(); await ctx.fiber.dispose(); }
});

test('model reason is paired even for a canonical or identical model; effort has its own marker', async () => {
  const f = fixture(undefined, undefined, admissionRouting());
  const task = 'Take only the requested route';
  const model = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
  for (const args of [
    { model }, { model: { model: 'gpt-6.1-sol' } }, { model: 'gpt-6.1-sol', model_override_reason: 'experiment' },
    { model, model_override_reason: ['user_requested', 'experiment'] }, { model, model_override_reason: 'user_requested,experiment' },
    { model_override_reason: 'route_unavailable' }, { effort: 'unsupported' },
    { model, model_override_reason: 'experiment', effort: 'unsupported' },
  ]) await assert.rejects(f.call({ task, ...args }), JSON.stringify(args));
  assert.equal(f.children.length, 0);
  const solo = await f.call({ task, effort: 'low' }) as { assignment: Record<string, unknown> };
  assert.equal(solo.assignment.effortOverride, 'low');
  assert.equal(solo.assignment.effectiveEffort, 'low');
  assert.equal(solo.assignment.overrideReason, undefined);
  assert.equal(solo.assignment.requested, undefined);
  for (const reason of ['user_requested', 'route_unavailable', 'experiment']) {
    const result = await f.call({ task, model, model_override_reason: reason }) as { assignment: Record<string, unknown> };
    assert.deepEqual(result.assignment.requested, model);
    assert.equal(result.assignment.overrideReason, reason);
    assert.equal(result.assignment.effortOverride, undefined);
  }
});

test('scope rejects absolute and parent globs; constraints are logged without changing preset', async () => {
  const f = fixture(), task = 'Read and report';
  for (const write of ['/absolute', 'D:\\outside', 'D:cwd', '../outside', 'pkg/../../outside', 'pkg/{ok,../bad}', '', ' ']) {
    await assert.rejects(f.call({ task, scope: { write: [write], exclude: [] } }), /workspace-relative/);
  }
  await assert.rejects(f.call({ task, timebox_minutes: 1.5 }), /positive integer/);
  await assert.rejects(f.call({ task, stop_when: [' '] }), /nonempty/);
  const scope = { write: [], exclude: ['deploy/**'] }, stopWhen = ['清单完整即报告'];
  const result = await f.call({ task, role: 'reviewer', tier: 'fast', scope, stop_when: stopWhen, timebox_minutes: 5, verify_level: 'none' }) as { assignment: Record<string, unknown> };
  assert.deepEqual(result.assignment.scope, scope);
  assert.deepEqual(result.assignment.stopWhen, stopWhen);
  assert.equal(result.assignment.timeboxMinutes, 5);
  assert.equal(result.assignment.verifyLevel, 'none');
  assert.equal(result.assignment.tier, 'fast');
  assert.match(f.calls[0]?.prompt[0]?.text, /本任务不改项目文件.*\n.*清单完整即报告/u);
  assert.equal(f.calls[0]?.agentPreset, 'subagent-readonly');
  const identity = ownEvents(f.children[0]!).find(e => e.type === 'plugin:vsp/policy-identity');
  assert.deepEqual((identity?.data as { assignment: unknown }).assignment, result.assignment);
});

test('delegate inherits from the only configured provider without a pool and retains the role preset', async t => {
  const resolution = resolveModelRouting(undefined, undefined, {}, () => assert.fail('legacy routing was read'));
  const ctx = new Context(), llm = new LlmRuntime(ctx);
  const selections: object[] = [];
  t.mock.method(llm, 'resolveCallConfig', async (options: { provider: string; model: string; reasoningEffort?: string }) => { selections.push(options); });
  const dispose = llm.registerAdapter(['selected'], new AdmissionAdapter(['current']));
  const f = fixture(undefined, undefined, resolution, { llm });
  t.after(async () => { f.dispose(); dispose(); await ctx.fiber.dispose(); });
  assert.deepEqual(llm.listProviders().map(provider => provider.id), ['selected']);
  for (const [role, preset] of [['executor', 'subagent'], ['executor-light', 'subagent'], ['reviewer', 'subagent-readonly'], ['reviewer-doc', 'subagent-readonly'], ['manager', 'manager']]) {
    await f.call({ task: 'Read the selected model', role, tier: 'hard' });
    const request = f.calls.at(-1)!;
    assert.equal(request.agentPreset, preset);
    assert.equal(request.provider, undefined);
    assert.equal(request.model, undefined);
    assert.equal(request.reasoningEffort, undefined);
    assert.deepEqual(selections.at(-1), f.current);
  }
});

test('an inheriting executor starts on the parent relay and retains same-model failover', async t => {
  const model = 'gpt-6.1-sol';
  const relay = { provider: 'work-relay', model };
  const codex = { provider: 'openai-codex', model };
  const resolution = resolveModelRouting(undefined, undefined, {}, () => assert.fail('legacy routing was read'));
  addCatalogModels(resolution, [{ ...relay, name: model, efforts: [] }]);
  const f = fixture(undefined, undefined, resolution);
  Object.assign(f.current, relay);
  const runtime: PolicyRuntime = {
    listProviders: () => [codex, relay].map(({ provider }) => ({ id: provider, name: provider })),
    listModels: async () => [{ id: model, name: model }],
    resolveModelInfo: async () => ({}),
    stream: async function* () {},
  };
  const controller = createProviderPolicyController(runtime, { modelRouting: () => resolution });
  t.after(() => { controller.clear(); f.dispose(); });
  f.beforeRequest(async child => {
    const parent = { ...f.current, reasoningEffort: ReasoningEffortId(f.current.reasoningEffort) };
    const options = requestedAgentOptions(parent, undefined, f.calls[0]!, true);
    const inherited = { provider: options?.provider ?? parent.provider, model: options?.model ?? parent.model };
    assert.deepEqual(inherited, relay);
    const event = { agent: { session: child }, turn: 1, step: 1, signal: new AbortController().signal };
    assert.deepEqual(await controller.request(event, async () => inherited), relay);
    const failed: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', message: 'Fixture quota exhausted' } } };
    for await (const chunk of controller.stream({ ...relay, sessionId: child.id, messages: [] }, async function* () { yield failed; })) {
      assert.deepEqual(chunk, failed);
    }
    assert.deepEqual(await controller.requestError({ ...event, provider: relay.provider }, async () => undefined), { kind: 'retry' });
    assert.deepEqual(await controller.request(event, async () => inherited), codex);
  });
  await f.call({ task: 'Use the parent model', role: 'executor' });
  assert.equal(f.calls[0]!.provider, undefined);
});

test('the next delegate in the same parent uses the hot tier; a start-time change does not start stale work', async () => {
  const base = admissionRouting(), experts = materializeExpertRoutingV4(base.expertRouting);
  const r: RoutingResolution = { ...base, expertRouting: experts, settingsRevision: 'rev1' };
  experts.roles.frontend!.defaultTier = 'hard';
  experts.roles.frontend!.tiers.hard = { model: 'deepseek-flash', effort: 'low' };
  const f = fixture(undefined, undefined, r);
  const first = await f.call({ task: 'Before', role: 'frontend' }) as { assignment: Record<string, unknown> };
  assert.equal(f.calls[0]?.reasoningEffort, 'low');
  experts.roles.frontend!.tiers.hard.effort = 'high';
  r.settingsRevision = 'rev2';
  const second = await f.call({ task: 'After', role: 'frontend' }) as { assignment: Record<string, unknown> };
  assert.equal(f.calls[1]?.reasoningEffort, 'high');
  assert.equal(first.assignment.effectiveEffort, 'low');
  assert.equal(first.assignment.settingsRevision, 'rev1');
  assert.equal(second.assignment.tier, 'hard');
  assert.equal(second.assignment.settingsRevision, 'rev2');
  assert.equal(second.assignment.effectiveEffort, 'high');
  assert.notEqual(first.assignment.attemptId, second.assignment.attemptId);
  assert.equal((await resolvePolicyIdentity(f.children[1]!))?.tier, 'hard');
  f.beforeStart(() => { experts.roles.frontend!.tiers.hard.effort = 'low'; r.settingsRevision = 'rev3'; });
  await assert.rejects(f.call({ task: 'Race', role: 'frontend' }), { code: 'routing-changed' });
  assert.equal(f.order.filter(event => event === 'first-request').length, 2);
});

test('native batch metadata uses the actual static call id and omits nested calls', async () => {
  const f = fixture(), signal = new AbortController().signal;
  await f.call({ task: 'Direct' }, signal, ToolCallId('root'));
  await f.call({ task: 'Nested' }, signal, ToolCallId('nested'), ToolCallId('root'));
  assert.equal((f.starts[0] as { batchCallId?: string }).batchCallId, 'root');
  assert.equal(Object.hasOwn(f.starts[1] as object, 'batchCallId'), false);
});

test('a revoked assigned role cannot borrow role-free policy on the next request', async () => {
  const base = admissionRouting(), experts = materializeExpertRoutingV4(base.expertRouting);
  const r: RoutingResolution = { ...base, expertRouting: experts };
  const f = fixture(undefined, undefined, r);
  await f.call({ task: 'Check frontend', role: 'frontend', tier: 'hard' });
  const child = f.children[0]!;
  delete experts.roles.frontend;
  assert.deepEqual(await resolvePolicyIdentity(child), { role: 'frontend', tier: 'hard', source: 'delegation' });
  const route = { provider: 'deepseek-official', model: 'deepseek-flash' };
  const runtime: PolicyRuntime = {
    listProviders: () => [{ id: route.provider, name: route.provider }],
    listModels: async () => [{ id: route.model, name: route.model }],
    resolveModelInfo: async () => ({}), stream: async function* () {},
  };
  const controller = createProviderPolicyController(runtime, { modelRouting: () => r, config: {} });
  try {
    await assert.rejects(controller.request({ agent: { session: child }, turn: 1, step: 1, signal: new AbortController().signal }, async () => route), /No configured route allowed/);
  } finally { controller.clear(); f.dispose(); }
});
