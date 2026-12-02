import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { executeTool } from './execute-tool.ts'
import { READONLY_ALLOW, restrictWorker, WORKER_DENY } from '../src/tool-permissions.ts'

for (const agentPreset of ['subagent', 'subagent-readonly']) test(`${agentPreset} tool discovery and execution enforce the worker policy`, async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  const { agent } = await ctx.agents.create({ sessionId: SessionId(agentPreset), meta: { agentPreset } })
  const allowed = ['browser_bridge', 'browser_read', 'vault_list', 'vault_get']
  const denied = ['delegate', 'delegate_expert', 'subagent', 'subagent_fork', 'workflow', 'ask_user_question', 'agent_teams_create', 'vault_request_secret', 'vault_save_metadata']
  const executed: string[] = []
  for (const name of [...allowed, ...denied]) {
    ctx.tools.register(defineTool({
      name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { executed.push(name); return 'ok' },
    }))
  }
  restrictWorker(ctx, agent, () => ({ readonlyAllow: READONLY_ALLOW, workerDeny: WORKER_DENY }))
  const tools = agent.ctx.get('tools')!
  const visible = tools.getAll(agent).map(tool => tool.name)
  const signal = new AbortController().signal
  for (const name of [...allowed, ...denied]) {
    const canUse = allowed.includes(name)
    assert.equal(visible.includes(name), canUse, name)
    const result = await executeTool(tools, { name, arguments: {}, agent, signal, callId: ToolCallId(name) })
    assert.equal(result.isError, !canUse, name)
  }
  assert.deepEqual(executed, allowed)
})
