import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { DEFAULT_EXPERT_ROUTING, EXPERT_ROLES, expertRoutingGuide, DelegationController, allowedExpertModels, validateRouting, type DelegationSnapshot, type NamespaceSnapshot } from '../src/delegation.js';
import { assertExternalTask, externalRouteCatalog } from '../src/external-routes.js';
import { externalTaskVisibility, recordExternalTask, type ExternalTaskRecord } from '../src/external-runtime.js';
import { externalRuntimeReader } from '../src/external-runtime-reader.js';
import { inspectAgentRuntime } from '../src/agent-runtime.js';
import { registerDelegateTool } from '../src/delegate-tool.js';
const models = ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash'].map(model => ({ provider: 'agy-acp', model, name: model, efforts: ['low', 'medium', 'high'], execution: 'external' as const, catalogSource: 'configured' as const }));
const route = { provider: 'agy-acp', model: 'gemini-4-argon', effort: 'high', fallback: null, onUnavailable: 'stop' as const };
test('external configured catalog is separate from LLM adapters and rejects unsupported roles/policies', () => {
  let llmReads = 0;
  const ctx = { get(name: string) { if (name === 'llm') { llmReads++; throw new Error('not an LLM route'); } return { getProvider: () => ({ capabilities: { externalModel: true }, externalModels: models.map(model => ({ id: model.model, name: model.name, efforts: model.efforts })) }) }; } };
  assert.equal(externalRouteCatalog(ctx as never, ['agy-acp']).length, 4); assert.equal(llmReads, 0);
  for (const role of ['reviewer', 'consultant', 'manager']) assert.throws(() => assertExternalTask(role, {}, route, models), /prohibited/);
  assert.throws(() => assertExternalTask('executor', { inherit_context: true }, route, models), /Omit inherit_context or choose a native provider/);
  assert.throws(() => assertExternalTask('executor', {}, { ...route, model: 'unknown' }, models), /Unknown external route/);
  assertExternalTask('writer', { fallback: { allow: false }, retry: { maxRetries: 0 } }, route, models);
});
test('expert settings save/read-back synchronizes external route and allowed pool; read-only roles and fallback denied', async () => {
  const config = structuredClone(DEFAULT_EXPERT_ROUTING);
  const ns = (name: string, value: Record<string, unknown>): NamespaceSnapshot => ({ ns: name, revision: 0, value, user: structuredClone(value), base: {} });
  const state: DelegationSnapshot = { source: ns('vsp-providers', { expertRouting: config }), pool: ns('pool', { enabled: true, allowedModels: allowedExpertModels(config) }) };
  const native = Object.values(config.roles).map(model => ({ ...model, name: model.model, efforts: ['low', 'medium', 'high'] }));
  const all = [...native, ...models]; let writes = 0;
  const controller = new DelegationController({ async read() { return structuredClone(state); }, async catalog() { return { models: all }; }, async mutate(name, ops, revision) {
    const ns = name === 'vsp-providers' ? state.source : state.pool; assert.equal(revision, ns.revision);
    for (const op of ops) { assert.equal(op.path.length, 1); if (op.op === 'set') ns.value[op.path[0]!] = structuredClone(op.value); else delete ns.value[op.path[0]!]; }
    ns.revision++; writes++;
  } });
  const before = await controller.get(); const next = structuredClone(config); next.roles.writer = route;
  const after = await controller.save({ revision: before.revision, config: next });
  assert.equal(after.sync.state, 'ready'); assert.deepEqual(after.config.roles.writer, route); assert.equal(writes, 2);
  assert.ok((state.pool.value.allowedModels as { provider: string }[]).some(model => model.provider === 'agy-acp'));
  assert.deepEqual((await controller.get()).config.roles.writer, route);
  for (const role of ['reviewer', 'consultant'] as const) { const bad = structuredClone(next); bad.roles[role] = route; assert.ok(validateRouting(bad, all).some(issue => issue.code === 'delegationExternalUnsupported')); }
  const fallback = structuredClone(next); fallback.roles.executor.fallback = { ...route }; assert.ok(validateRouting(fallback, all).some(issue => issue.code === 'delegationExternalUnsupported'));
});
test('external receipt readback keeps configured distinct from actual and authorizes only own recorded descendants', async () => {
  const session = Session.create(SessionId('main'));
  const record: ExternalTaskRecord = { childId: 'agy-child', provider: 'agy-acp', model: 'gemini-4-argon', effort: 'high', name: '检索', role: 'executor', at: 1, status: 'completed', modelReceipt: { readonly: 'instruction-only', sandbox: 'not-guaranteed', requested: { model: 'gemini-4-argon' }, configured: { model: 'gemini-4-argon', effort: 'high', source: 'acp-config-options', confirmedAt: '2026-11-15T12:00:00Z' } } };
  recordExternalTask(session, record);
  let disposed = 0;
  const readExternal = externalRuntimeReader({ async observeSession(id) { assert.equal(id, 'main'); return { cursor: 1, header: {}, events: session.ownEvents(), [Symbol.dispose]() { disposed++; } }; } });
  const deps = { async listDescendants() { return [{ kind: 'child' as const, id: 'agy-child', mode: 'external' as const, parentId: 'main', depth: 1 }]; }, readExternal, async readVisibility(input: { sessionIds: string[] }) { assert.ok(!input.sessionIds.includes('agy-child')); return { sessions: [{ sessionId: 'main', history: [] }] }; } };
  const result = await inspectAgentRuntime(deps, 'main', {}); const row = result.sessions.find(row => row.sessionId === 'agy-child')!;
  assert.equal(row.configured?.model, 'gemini-4-argon'); assert.equal(row.actual, undefined); assert.equal(row.external?.actualVerified, false); assert.equal(row.external?.sandbox, 'not-guaranteed'); assert.equal(row.external?.readonly, undefined); assert.equal(row.external?.modelReceipt?.readonly, 'instruction-only'); assert.equal(disposed, 1);
  await assert.rejects(inspectAgentRuntime(deps, 'main', { session_ids: ['foreign'] }), /forbidden/);
  assert.equal(externalTaskVisibility({ ...record, modelReceipt: { actual: { model: 'actual-model', source: 'independent-test', observedAt: 'now' } } }).actual?.model, 'actual-model');
  assert.ok(!session.snapshotEvents().some(event => event.type === 'request/header'));
});
test('unreadable optional external receipts cannot hide native runtime or trigger external Session observation', async () => {
  const observed: string[] = [];
  const readExternal = externalRuntimeReader({ async observeSession(id) { observed.push(id); if (id === 'unreadable-local') throw new Error('receipt read failure'); return { cursor: 1, header: {}, events: [], [Symbol.dispose]() {} }; } });
  const deps = { async listDescendants() { return [{ kind: 'child' as const, id: 'agy-child', mode: 'external' as const, parentId: 'main', depth: 1 }, { kind: 'child' as const, id: 'unreadable-local', mode: 'continuable' as const, parentId: 'main', depth: 1 }]; }, readExternal,
    async readVisibility(input: { sessionIds: string[] }) { assert.ok(!input.sessionIds.includes('agy-child')); return { sessions: [{ sessionId: 'main', actual: { provider: 'mock', model: 'native' }, history: [] }] }; } };
  const result = await inspectAgentRuntime(deps, 'main', {});
  assert.deepEqual(observed, ['main']); assert.equal(result.externalReceiptsUnavailable, undefined);
  assert.equal(result.sessions.find(row => row.sessionId === 'main')?.actual?.model, 'native'); assert.equal(result.sessions.find(row => row.sessionId === 'agy-child')?.unavailable, true);
  const failed = await inspectAgentRuntime({ ...deps, async readExternal() { throw new Error('optional reader unavailable'); } }, 'main', {});
  assert.equal(failed.sessions[0]?.actual?.model, 'native'); assert.deepEqual(failed.externalReceiptsUnavailable, ['main']);
});

test('delegate external dispatch omits native options and forwards only batch metadata, refuses readonly roles, and persists backend receipt', async () => {
  const session = Session.create(SessionId('main')); const tools = new Map<string, ToolDefinition>();
  let resolveResult!: (result: { stopReason: string; modelReceipt: ExternalTaskRecord['modelReceipt']; cleanup?: ExternalTaskRecord['cleanup'] }) => void;
  const complete = { promise: new Promise<{ stopReason: string; modelReceipt: ExternalTaskRecord['modelReceipt']; cleanup?: ExternalTaskRecord['cleanup'] }>(resolve => { resolveResult = resolve; }), resolve: (result: { stopReason: string; modelReceipt: ExternalTaskRecord['modelReceipt']; cleanup?: ExternalTaskRecord['cleanup'] }) => resolveResult(result) };
  let started = 0; let dispatched: Record<string, unknown> | undefined;
  const ctx = { fiber: new Context().fiber, get: () => service, effect(fn: () => unknown) { fn(); }, inject(_deps: string[], fn: (scope: unknown) => void) { fn(ctx); }, root: { sessions: { get: () => session, async flush() { return true; } } }, logger: () => ({ warn() { assert.fail('receipt persistence warning'); } }) };
  const service = { register() { return {}; }, async resolve(_parent: unknown, request: Record<string, unknown>) { dispatched = request; return request; }, async start(_spec: unknown, _signal: unknown, hooks: unknown) { assert.deepEqual(hooks, { batchCallId: 'external-call' }); started++; return { childId: 'agy-child', result: complete.promise }; } };
  const toolsCtx = { ...ctx, get(name: string) {
    if (name === 'tools') return { register(tool: ToolDefinition) { tools.set(tool.name, tool); } };
    if (name === 'subagentModelSelection') return { current: () => ({ enabled: true, allowedModels: models }) };
    return name === 'subagentDelegation' ? service : undefined;
  } };
  ctx.inject = (_deps, fn) => fn(toolsCtx);
  registerDelegateTool(ctx as never, { externalProviders: ['agy-acp'], externalModels: () => models, routing: () => DEFAULT_EXPERT_ROUTING });
  const call = (args: object) => tools.get('delegate')!.execute(args, { agent: { session }, signal: new AbortController().signal, callId: 'external-call', rootCallId: 'external-call' } as never);
  for (const role of ['reviewer', 'consultant', 'manager']) await assert.rejects(call({ task: 'read', role, model_override_reason: 'user_requested', model: { provider: route.provider, model: route.model } }), /prohibited/);
  for (const unsupported of [{ agentPreset: 'subagent-readonly' }, { agent_preset: 'subagent-readonly' }, { agentOptions: { model: 'x' } }, { inherit_context: true }]) await assert.rejects(call({ task: 'read', model_override_reason: 'user_requested', model: { provider: route.provider, model: route.model }, ...unsupported }));
  await assert.rejects(call({ task: 'read', model_override_reason: 'user_requested', model: { provider: route.provider, model: 'unknown' } }), /not in the current Host model pool/);
  await call({ task: 'read', role: 'executor', model_override_reason: 'user_requested', model: { provider: route.provider, model: route.model }, effort: 'high' });
  assert.equal(dispatched?.agentPreset, undefined); assert.equal(dispatched?.provider, undefined); assert.deepEqual(dispatched?.externalModel, { model: route.model, effort: 'high' }); assert.equal(started, 1);
  assert.equal(typeof dispatched?.onActivity, 'function');
  const activityAt = Date.now();
  (dispatched!.onActivity as (value: { lastActivityAt: number; updateCounts: Record<string, number> }) => void)({ lastActivityAt: activityAt, updateCounts: { tool_call: 2 } });
  complete.resolve({ stopReason: 'error', cleanup: { status: 'failed', quiescence: 'unverified' }, modelReceipt: { configured: { model: route.model, source: 'acp-config-options', confirmedAt: 'now' } } });
  await complete.promise; await Promise.resolve();
  const settled = (session.ownEvents() as readonly { type: string; data: unknown }[]).filter(event => event.type === 'plugin:vsp/external-task').at(-1)?.data as ExternalTaskRecord | undefined;
  assert.equal(settled?.assignment?.overrideReason, 'user_requested'); assert.equal(settled?.assignment?.effectiveEffort, 'high');
  assert.equal(settled?.lastActivityAt, activityAt); assert.deepEqual(settled?.updateCounts, { tool_call: 2 });
  assert.equal(settled?.status, 'error'); assert.deepEqual(settled?.cleanup, { status: 'failed', quiescence: 'unverified' });
  const visibility = externalTaskVisibility(settled!); assert.equal(visibility.status, 'error'); assert.equal(visibility.configured?.model, route.model); assert.equal(visibility.actual, undefined); assert.equal(visibility.external?.cleanup?.quiescence, 'unverified');
});

test('provider opt-in admits instruction-only reviewers and consultants, never Manager or fallback', () => {
  const configured = models.map(model => ({ ...model, provider: 'another-acp', readonlyRoles: 'trust-instructions' as const }));
  const selected = { ...route, provider: 'another-acp', effort: 'medium' };
  for (const role of ['reviewer', 'consultant'] as const) {
    assertExternalTask(role, {}, selected, configured);
    const config = structuredClone(DEFAULT_EXPERT_ROUTING); config.roles[role] = selected;
    const native = Object.values(DEFAULT_EXPERT_ROUTING.roles).map(model => ({ ...model, name: model.model, efforts: ['low', 'medium', 'high'] }));
    assert.deepEqual(validateRouting(config, [...native, ...configured]), []);
    assert.ok(validateRouting(config, [...native, ...configured.map(model => ({ ...model, readonlyRoles: 'reject' as const }))]).some(issue => issue.code === 'delegationExternalUnsupported'));
  }
  assert.throws(() => assertExternalTask('manager', {}, selected, configured), /prohibited/);
  const row: ExternalTaskRecord = { childId: 'review', provider: 'another-acp', model: selected.model, role: 'reviewer', name: 'review', at: 1, status: 'completed', modelReceipt: { readonly: 'instruction-only', sandbox: 'not-guaranteed' } };
  assert.equal(externalTaskVisibility(row).external?.readonly, 'instruction-only');
  assert.equal(externalTaskVisibility(row).external?.actualVerified, false);
});

test('external prompts use natural role requirements and only readonly roles retain a short continuation reminder', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-external-prompt-'));
  t.after(async () => { assert.ok(dir.startsWith(join(tmpdir(), 'vsp-external-prompt-'))); await rm(dir, { recursive: true, force: true }); });
  for (const role of ['writer', 'reviewer', 'consultant']) await writeFile(join(dir, `${role}.md`), `---\nid: ${role}\nname: ${role}\naccess: ${role === 'writer' ? 'write' : 'read'}\nwhenToUse: 本次任务\nbriefNeeds: 范围与要求\n---\n请结合材料给出清楚、具体的结果。\n`);
  const session = Session.create(SessionId('main')); const tools = new Map<string, ToolDefinition>();
  const requests: Record<string, unknown>[] = [];
  const configured = models.map(model => ({ ...model, provider: 'another-acp', readonlyRoles: 'trust-instructions' as const }));
  const service = { register() { return {}; }, async resolve(_parent: unknown, request: Record<string, unknown>) { requests.push(request); return request; }, async start() { return { childId: `remote-${requests.length}` }; } };
  const ctx = { get(name: string) {
    if (name === 'tools') return { register(tool: ToolDefinition) { tools.set(tool.name, tool); } };
    if (name === 'subagentModelSelection') return { current: () => ({ enabled: true, allowedModels: configured }) };
    return name === 'subagentDelegation' ? service : undefined;
  }, effect(fn: () => unknown) { fn(); }, inject(_deps: string[], fn: (scope: unknown) => void) { fn(ctx); }, root: { sessions: { get: () => session, async flush() { return true; } } }, logger: () => ({ warn() { assert.fail('receipt persistence warning'); } }) };
  registerDelegateTool(ctx as never, { externalProviders: ['another-acp'], externalModels: () => configured, routing: () => DEFAULT_EXPERT_ROUTING, manualDir: () => dir });
  const snapshots: Record<string, object> = {};
  for (const role of EXPERT_ROLES) {
    await tools.get('delegate')!.execute({ role, task: '请核对任务要求并给出结果。', files: ['材料.md'], model_override_reason: 'experiment', model: { provider: 'another-acp', model: route.model }, effort: 'medium' }, { agent: { session }, signal: new AbortController().signal } as never);
    const request = requests.at(-1)!;
    const readonly = role === 'reviewer' || role === 'consultant';
    assert.equal(request.externalReadonlyTask, readonly);
    assert.equal(request.continuationInstructions, readonly ? '本轮仍只做阅读和分析，请勿改动文件或环境。' : undefined);
    const blocks = request.prompt;
    assert.ok(Array.isArray(blocks));
    assert.deepEqual(blocks[1], { type: 'text', text: '请核对任务要求并给出结果。' });
    const prompt = blocks.map(block => block.text).join('');
    assert.doesNotMatch(prompt, /\[外部 ACP|\[\/?角色手册|DSH|sandbox|instruction-only/);
    assert.equal(prompt.split('只做阅读和分析').length - 1, readonly ? 1 : 0);
    if (['writer', 'reviewer', 'consultant', 'executor'].includes(role)) snapshots[role] = { prompt, continuationInstructions: request.continuationInstructions ?? null, externalReadonlyTask: request.externalReadonlyTask };
  }
  assert.deepEqual(snapshots, JSON.parse(readFileSync(new URL('./external-prompts.expected.json', import.meta.url), 'utf8')));
});

test('guide lists external roles like native ones and never leaks their provider or model', () => {
  const config = structuredClone(DEFAULT_EXPERT_ROUTING);
  config.roles.reviewer = { ...route, provider: 'custom-acp' };
  // Role manuals resolve from the live home when present; keep the slice deterministic.
  const previous = process.env.DSH_HOME; delete process.env.DSH_HOME;
  let guide: string;
  try { guide = expertRoutingGuide(config, {}, undefined, true, new Set(['custom-acp'])); }
  finally { if (previous !== undefined) process.env.DSH_HOME = previous; }
  assert.match(guide, /需要强制只读时，选具备相应能力的目标/);
  assert.doesNotMatch(guide, /trust-instructions|外部执行器/);
  assert.doesNotMatch(guide, /reviewer 外部 ACP：|只有 manager 禁止外部路线|直接父级用 send_message 续聊/);
  assert.doesNotMatch(guide, /custom-acp\/gemini-4-argon|effort=[a-z]+|（渠道 /);
  const copy = guide.split('\n').filter(line => line.startsWith('reviewer ('));
  assert.deepEqual(copy, JSON.parse(readFileSync(new URL('./external-guide.expected.json', import.meta.url), 'utf8')));
});
test('new external turn preserves readonly, sandbox and configured evidence; resets actual and activity; errors retain static markers', async () => {
  const session = Session.create(SessionId('main'));
  const configured = { model: 'gemini-4-argon', source: 'acp-config-options' as const, confirmedAt: 'now' };
  recordExternalTask(session, { childId: 'agy-child', provider: 'agy-acp', model: 'gemini-4-argon', name: 'Review', role: 'reviewer', at: 1, status: 'completed', lastActivityAt: 1, updateCounts: { tool: 99 }, modelReceipt: { readonly: 'instruction-only', sandbox: 'not-guaranteed', configured, actual: { model: 'old', source: 'request', observedAt: 'old' } } });
  const descriptor = { childId: 'agy-child', provider: 'agy-acp', cwd: '/tmp', selection: { model: 'gemini-4-argon' } };
  const reader = externalRuntimeReader({ async observeSession() { return { cursor: 1, header: {}, events: session.ownEvents(), [Symbol.dispose]() {} }; } });
  for (const status of ['running', 'error'] as const) {
    session.append('subagent/external-turn', { descriptor, at: 2, status });
    const result = await reader(['main']); const row = result.sessions[0]!;
    assert.equal(row.configured?.model, configured.model); assert.equal(row.actual, undefined);
    assert.equal(row.external?.readonly, 'instruction-only'); assert.equal(row.external?.sandbox, 'not-guaranteed');
    assert.equal(row.external?.lastActivityAt, undefined); assert.equal(row.external?.updateCounts, undefined);
  }
});

test('runtime shows pre-process running as interrupted pending reconciliation but leaves current-process turns alone', async () => {
  const session = Session.create(SessionId('main'));
  const reader = externalRuntimeReader({ async observeSession() { return { cursor: 1, header: {}, events: session.ownEvents(), [Symbol.dispose]() {} }; } }, 2000);
  recordExternalTask(session, { childId: 'agy-child', provider: 'agy-acp', model: 'gemini-4-argon', name: 'Review', role: 'reviewer', at: 1000, status: 'running' });
  const stale = (await reader(['main'])).sessions[0]!;
  assert.equal(stale.status, 'interrupted'); assert.equal(stale.external?.pendingReconciliation, true); assert.match(stale.external?.detail!, /可能已中断，待根会话打开后对账/);
  recordExternalTask(session, { childId: 'agy-child', provider: 'agy-acp', model: 'gemini-4-argon', name: 'Review', role: 'reviewer', at: 3000, status: 'running' });
  const current = (await reader(['main'])).sessions[0]!;
  assert.equal(current.status, 'running'); assert.equal(current.external?.pendingReconciliation, undefined);
});

test('denied permissions survive detached runtime reads, override success, and reset on the next turn', async () => {
  const session = Session.create(SessionId('main'));
  const denied = { count: 2, kinds: ['edit', 'execute'], policy: 'read-only' as const };
  recordExternalTask(session, { childId: 'child', provider: 'another-acp', model: 'model', name: 'Writer', role: 'writer', at: 10, status: 'completed', modelReceipt: { sandbox: 'not-guaranteed', permissionDenied: denied } });
  const reader = externalRuntimeReader({ async observeSession() { return { cursor: 1, header: {}, events: session.ownEvents(), [Symbol.dispose]() {} }; } }, 0);
  const result = (await reader(['main'])).sessions[0]!;
  assert.equal(result.status, 'error'); assert.deepEqual(result.external?.permissionDenied, denied);
  assert.deepEqual(result.external?.modelReceipt?.permissionDenied, denied);
  assert.equal(result.external?.readonly, undefined); assert.equal(result.external?.sandbox, 'not-guaranteed');
  assert.match(result.external?.detail ?? '', /权限被拒绝.*未完成任务/);
  session.append('subagent/external-turn', { descriptor: { childId: 'child', provider: 'another-acp', cwd: '/tmp', readonlyTask: false }, at: 20, status: 'running' });
  const next = (await reader(['main'])).sessions[0]!;
  assert.equal(next.status, 'running'); assert.equal(next.external?.permissionDenied, undefined);
  assert.equal(next.external?.modelReceipt?.permissionDenied, undefined);
});

// Package-local copy of local-plugins/external-readonly-cases.json; keep it in sync with collaboration.
interface ReadonlyCase { name: string; readonlyTask?: boolean; policy?: boolean; role?: string; state?: string; marked?: boolean; expected: boolean }
const readonlyCases: ReadonlyCase[] = JSON.parse(readFileSync(new URL('./fixtures/external-readonly-cases.json', import.meta.url), 'utf8'));
for (const c of readonlyCases) test(`runtime task readonly projection: ${c.name}`, async () => {
  const modelReceipt: ExternalTaskRecord['modelReceipt'] = { sandbox: 'not-guaranteed', ...(c.marked === false ? {} : { readonly: 'instruction-only' }) };
  const descriptor = { childId: 'child', provider: 'custom-acp', cwd: '/tmp', selection: { model: 'model' },
    ...(c.readonlyTask === undefined ? {} : { readonlyTask: c.readonlyTask }),
    continuation: { state: c.state ?? JSON.stringify(c.policy === undefined ? {} : { readonlyTask: c.policy }) } };
  const prior: ExternalTaskRecord = { childId: 'child', provider: 'custom-acp', model: 'model', role: c.role ?? 'unknown', name: 'task', at: 1, status: 'completed', modelReceipt };
  const inherited = { type: 'plugin:subagent/external-turn', time: 0, data: { descriptor: { ...descriptor, readonlyTask: !c.expected }, at: 0, status: 'completed' } };
  const events: { type: string; time: number; data: unknown }[] = [inherited, { type: 'plugin:vsp/external-task', time: 1, data: prior },
    { type: 'plugin:subagent/external-turn', time: 2, data: { descriptor, at: 2, status: 'completed', result: { modelReceipt } } }];
  const historical = structuredClone(events);
  let disposed = 0;
  const reader = externalRuntimeReader({ async observeSession(id) { assert.equal(id, 'parent'); return { cursor: 1, header: {}, inheritedEventCount: 1, events, [Symbol.dispose]() { disposed++; } }; } }, 0);
  for (const running of [false, true]) {
    if (running) {
      // Sparse subsequent descriptors must not erase the previous explicit task/policy fact.
      const { readonlyTask: _readonlyTask, continuation: _continuation, ...sparse } = descriptor;
      events.push({ type: 'subagent/external-turn', time: 3, data: { descriptor: sparse, at: 3, status: 'running' } });
      events.push({ type: 'plugin:subagent/external-turn', time: 4, data: { descriptor: { ...descriptor, childId: 'foreign', readonlyTask: !c.expected }, at: 4, status: 'running' } });
    }
    const row = (await reader(['parent'])).sessions.find(row => row.sessionId === 'child')!;
    assert.equal(row.external?.readonly, c.expected ? 'instruction-only' : undefined);
    assert.equal(row.external?.sandbox, 'not-guaranteed');
    assert.equal(row.external?.modelReceipt?.readonly, c.marked === false ? undefined : 'instruction-only');
    assert.equal(row.status, running ? 'running' : 'completed');
  }
  assert.equal(disposed, 2); assert.deepEqual(events.slice(0, historical.length), historical);
});


test('external-history-page-cost: a page reads only selected external parents and reuses matching revisions', async () => {
  const native = Array.from({ length: 100 }, (_, i) => ({ kind: 'child' as const, id: `parent-${i}`, parentId: 'root', depth: 1, mode: 'continuable' as const }));
  const external = native.map((parent, i) => ({ kind: 'child' as const, id: `external-${i}`, parentId: parent.id, depth: 2, mode: 'external' as const }));
  const reads: string[] = [];
  const revisions: string[] = [];
  let catalogReads = 0;
  let disposals = 0;
  let revision = 1;
  const readExternal = externalRuntimeReader({ async observeSession(id, options) {
    reads.push(id);
    assert.equal(options.projectionMode, 'none');
    const childId = `external-${id.slice('parent-'.length)}`;
    return { cursor: revision, header: {}, events: [{ type: 'plugin:vsp/external-task', data: { childId, at: 1, name: 'Synthetic ACP', role: 'executor', provider: 'mock', model: 'configured', status: 'completed', modelReceipt: { configured: { model: 'configured', source: 'acp-config-options', confirmedAt: 'now' } } } }], [Symbol.dispose]() { disposals++; } };
  } }, 0, async id => { revisions.push(id); return { source: 'test', revision }; });
  const deps = {
    async listDescendants() { catalogReads++; return [...native, ...external]; },
    readExternal,
    async readVisibility({ sessionIds }: { sessionIds: string[] }) { return { sessions: sessionIds.map(sessionId => ({ sessionId, history: [] })) }; },
  };
  await inspectAgentRuntime(deps, 'root', { session_ids: ['root'], limit: 1 });
  assert.equal(catalogReads, 0);
  assert.deepEqual(reads, []);
  await assert.rejects(inspectAgentRuntime(deps, 'root', { session_ids: ['external-99', 'foreign'], limit: 1 }), /forbidden/);
  assert.deepEqual(reads, []);
  const args = { limit: 1, offset: 200 };
  const first = await inspectAgentRuntime(deps, 'root', args);
  assert.equal(first.total, 201);
  assert.equal(first.sessions[0]?.sessionId, 'external-99');
  assert.equal(first.sessions[0]?.configured?.model, 'configured');
  assert.equal(first.sessions[0]?.actual, undefined);
  await inspectAgentRuntime(deps, 'root', args);
  assert.deepEqual(reads, ['parent-99']);
  assert.equal(disposals, 1);
  revision++;
  await inspectAgentRuntime(deps, 'root', args);
  assert.deepEqual(reads, ['parent-99', 'parent-99']);
  assert.deepEqual(revisions, ['parent-99', 'parent-99', 'parent-99']);
  assert.equal(disposals, 2);
});
