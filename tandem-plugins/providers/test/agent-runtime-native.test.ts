import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { registerAgentRuntimeTool } from '../src/agent-runtime-tool.js';
import { registerRecoveryGuide } from '../src/recovery-guide.js';
import { createRouteVisibilityReader } from '../src/route-visibility.js';
const req = createRequire(new URL('../package.json', import.meta.url));
const load = (name: string) => import(req.resolve(name));
const { Context } = await import(createRequire(req.resolve('@deepseek-ai/dsh-tools')).resolve('@deepseek-ai/cordis'));
test('native tool registration, prompt assembly and execution read the real nested session catalog', async () => {
const ctx = new Context();
try {
  for (const name of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-working-directory', '@deepseek-ai/dsh-session-query', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tools']) {
    const mod = await load(name); await ctx.plugin(mod.default ?? mod);
  }
  const nativeRegistry = await import(new URL('../../../packages/core/tool-registry-native/lib/index.js', import.meta.url).href);
  await ctx.plugin(nativeRegistry.default ?? nativeRegistry);
  const { SessionId } = await load('@deepseek-ai/dsh-session');
  const { ToolCallId } = await load('@deepseek-ai/dsh-llm');
  const root = ctx.sessions.create(SessionId('runtime-root'), { meta: { cwd: tmpdir() } });
  const child = ctx.sessions.create(SessionId('runtime-child'), { meta: { cwd: tmpdir(), origin: 'subagent', parentSession: root.id } });
  const nested = ctx.sessions.create(SessionId('runtime-nested'), { meta: { cwd: tmpdir(), origin: 'subagent', parentSession: child.id } });
  for (const [parent, own] of [[root, child], [child, nested]]) {
    parent.append('subagent/catalog', { version: 0, childId: own.id, childCreatedAt: own.header.createdAt, mode: 'one-shot', label: 'Offline runtime check' });
    own.append('agent-preset/selected', { agentPreset: 'reviewer' });
    own.append('subagent/descriptor', { version: 3, provider: 'local', mode: 'one-shot', label: 'Offline runtime check' });
  }
  const previous = { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'high' };
  const actual = { provider: 'kimi-coding', model: 'k3.1-pro' };
  const receipt = { version: 1, sessionId: nested.id, requested: previous, previous, actual, reasonCode: 'CPA_UNAVAILABLE', at: Date.now(), turn: 1, step: 1, attempt: 1 };
  nested.append('plugin:vsp/model-route', receipt);
  root.append('plugin:vsp/model-route', receipt);
  nested.append('request/header', { header: { config: actual }, reason: 'initial' });
  registerAgentRuntimeTool(ctx, createRouteVisibilityReader(ctx.sessionQuery));
  registerRecoveryGuide(ctx, () => ({}), () => []);
  await new Promise(resolve => setTimeout(resolve, 30));
  const assembly = await ctx.systemPrompt.assemble();
  const runtime = assembly.tools.find((tool: { name: string }) => tool.name === 'agent_runtime');
  assert.match(runtime?.description ?? '', /Report unverified when actual is absent/);
  assert.match(runtime?.description ?? '', /historyTruncated/);
  assert.ok(!assembly.sections.find((section: { name: string }) => section.name === 'vsp:recovery-capacity')?.text);
  const { defineTool } = await load('@deepseek-ai/dsh-tools');
  const unregister = ctx.tools.register(defineTool({
    name: 'delegate_expert', description: 'Delegate a fixture task.', parameters: {},
    output: { schema: { type: 'string' } }, execute: async () => 'done',
  }));
  try {
    const coordinator = await ctx.systemPrompt.assemble();
    const recovery = coordinator.sections.find((section: { name: string }) => section.name === 'vsp:recovery-capacity');
    assert.match(recovery?.text ?? '', /provider_capacity/);
    assert.equal(recovery?.interpolate, false);
  } finally {
    unregister();
  }
  const exec = async ({ name, arguments: args, callId, agent, signal }: { name: string; arguments: object; callId: string; agent: object; signal: AbortSignal }) => {
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', name, id: callId, arguments: JSON.stringify(args) }], signal, agent });
    return batch.results[0].result;
  };
  const result = await exec({ signal: new AbortController().signal, callId: ToolCallId('runtime-check'), name: 'agent_runtime', arguments: {}, agent: { id: root.id, session: root, ctx } });
  assert.equal(result.isError, false, JSON.stringify(result));
  const value = JSON.parse(result.value);
  assert.deepEqual(value.sessions.map((row: { sessionId: string }) => row.sessionId), [root.id, child.id, nested.id]);
  assert.equal(value.sessions[2].parentId, child.id);
  assert.equal(value.sessions[2].depth, 2);
  assert.deepEqual(value.sessions[2].prepared, actual);
   assert.equal(value.sessions[2].actual, undefined);
  assert.equal(value.sessions[2].role.id, 'reviewer');
  assert.equal(value.sessions[2].history[0].reasonCode, 'CPA_UNAVAILABLE');
  assert.equal(value.sessions[0].history.length, 0);
  const rejected = await exec({ signal: new AbortController().signal, callId: ToolCallId('runtime-denied'), name: 'agent_runtime', arguments: { session_ids: ['foreign'] }, agent: { id: root.id, session: root, ctx } });
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected.content), /agent-runtime-session-forbidden/);
  const childResult = await exec({ signal: new AbortController().signal, callId: ToolCallId('runtime-child-check'), name: 'agent_runtime', arguments: {}, agent: { id: child.id, session: child, ctx } });
  assert.equal(childResult.isError, false);
  assert.deepEqual(JSON.parse(childResult.value).sessions.map((row: { sessionId: string }) => row.sessionId), [child.id, nested.id]);
  const parentRejected = await exec({ signal: new AbortController().signal, callId: ToolCallId('runtime-parent-denied'), name: 'agent_runtime', arguments: { session_ids: [root.id] }, agent: { id: child.id, session: child, ctx } });
  assert.equal(parentRejected.isError, true);
  assert.match(JSON.stringify(parentRejected.content), /agent-runtime-session-forbidden/);
} finally { await ctx.fiber.dispose(); }
});
