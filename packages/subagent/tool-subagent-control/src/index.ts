/**
 * Shared messaging, inbox waiting, interruption, and child discovery tools.
 * They perform no lifecycle routing of their own —
 * residency, cold resume, and interrupt authorization belong to the subagent
 * service — and they live apart from the provider-bound
 * `@deepseek-ai/dsh-tool-subagent` instances so multiple delegation tools share
 * one control API.
 * @module @deepseek-ai/dsh-tool-subagent-control
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { markAdjacentAgentSendMessageTool } from '@deepseek-ai/dsh-subagent/internal'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { ROOT_AGENT_NAME } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent-team'
import { registerListAgents } from './list-agents.ts'
import { registerWaitAgent } from './wait-agent.ts'

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents', 'agents', 'systemPrompt']

/** Optional subagent control tools. */
export interface Config {
  /** Register `interrupt_agent`. Defaults to true; false leaves the service API available. */
  interrupt?: boolean
}

/** Loader schema for optional subagent control tools. */
export const Config: z<Config> = z.object({
  interrupt: z.boolean().default(true),
})

/** Empty model-supplied placeholders do not select a message destination. */
function messageTarget(value: string | null | undefined): string | undefined {
  return value?.trim() ? value : undefined
}

/**
 * Register the shared subagent control and discovery tools.
 * @param ctx - context carrying tools, subagents, live Agents, and prompt assembly.
 * @param config - optional tool registration settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const interrupt = config.interrupt !== false
  registerListAgents(ctx)
  registerWaitAgent(ctx)
  const sendMessage = defineTool({
    name: 'send_message',
    description:
      'Send a message to an agent. A working agent receives it at its next step; an idle agent starts a new turn with it. '
      + 'Returns delivery confirmation.',
    parameters: {
      agent: {
        type: 'string',
        description: 'Name or id of an agent in your tree. Use exactly one destination.',
      },
      agent_id: {
        oneOf: [{ type: 'string' }, { type: 'null' }],
        description: 'Exact session id. Fill only this or to; omit this field when using to:"parent".',
      },
      to: {
        oneOf: [{ type: 'string' }, { type: 'null' }],
        description: 'Unique task name, exact session id, or parent/main/self. Reply to your parent with to:"parent"; omit agent_id.',
      },
      kind: { type: 'string', enum: ['message', 'question', 'answer', 'report', 'result'] as const, description: 'Message purpose; defaults to message.' },
      reply_to: { type: 'string', description: 'Message id being answered or the system reminder authorizing this report.' },
      report_kind: { type: 'string', description: 'Report category; human-summary requires a matching system reminder.' },
      result_status: { type: 'string', description: 'Optional outcome status for a result.' },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the agent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
          batchId: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.batchId === undefined ? `message delivered to agent ${messageTarget(args.agent) ?? messageTarget(args.agent_id) ?? messageTarget(args.to)}` : `result queued for batch ${value.batchId}`,
      }],
    },
    async execute(args, exec) {
      const sender = exec.agent
      if (!sender) {
        throw new ToolContextUnavailableError('send_message requires a calling agent (exec.agent was undefined)')
      }
      const agentId = messageTarget(args.agent_id)
      const to = messageTarget(args.to) ?? messageTarget(args.agent)
      if (args.agent !== undefined && (args.to !== undefined || args.agent_id !== undefined)) throw new ToolArgsError(['Use exactly one destination field'])
      const received = `agent_id=${JSON.stringify(args.agent_id)}, to=${JSON.stringify(args.to)}`
      let targetId: SessionId
      if (to === undefined) {
        if (agentId === undefined) {
          throw new Error(`send_message requires a non-empty agent_id or to; received ${received}. To reply to your parent, use to:"parent" and omit agent_id.`)
        }
        targetId = brandString<SessionId>(agentId)
      } else {
        const resolved = await ctx.subagents.resolveTarget(sender, to, exec.signal)
        if (resolved.kind !== 'resolved') throw new Error(`send_message target could not be resolved; received ${received}: ${JSON.stringify(resolved)}`)
        targetId = resolved.id
        if (agentId !== undefined && agentId !== targetId) {
          throw new Error(`send_message destinations conflict; received ${received}; agent_id must be the exact session id, and to resolves to ${JSON.stringify(targetId)}. Provide only one destination.`)
        }
      }
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      return ctx.subagents.sendMessageWithReceipt(
        sender,
        targetId,
        message,
        { signal: exec.signal,
          ...(exec.callId === undefined ? {} : { effectId: `agent-message:${sender.id}:${exec.callId}` }),
          ...(args.kind === undefined ? {} : { kind: args.kind }),
          ...(args.reply_to === undefined ? {} : { replyTo: brandString<MessageId>(args.reply_to) }),
          ...(args.report_kind === undefined ? {} : { reportKind: args.report_kind }),
          ...(args.result_status === undefined ? {} : { resultStatus: args.result_status }),
        },
      )
    },
  })
  ctx.tools.register(markAdjacentAgentSendMessageTool(sendMessage))
  ctx.systemPrompt.context({
    name: 'subagent:identity',
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      if (agent === undefined) return ''
      try {
        const names = ctx.subagents.namesOf(agent)
        let identity = names.parent === undefined
          ? `You are the root agent. Your name is ${JSON.stringify(names.self)}.`
          : `You are a subagent delegated by agent ${JSON.stringify(names.parent)}.\n`
            + `Your name is ${JSON.stringify(names.self)}.\n`
            + `The root agent of your collaboration tree is ${JSON.stringify(ROOT_AGENT_NAME)}.`
        const guidance = ['To message other agents, use send_message({ agent: "<agent-name>", message: "..." }).']
        // Team mode coordinates results through shared tasks, so only plain delegation asks for a report.
        if (names.parent !== undefined && ctx.get('agentTeams')?.isEnabled(agent) !== true) {
          guidance.push('When you finish, use send_message to send a self-contained result to the agent that delegated you. '
            + 'Message any agent as soon as a finding changes what it should do next; sending a message does not end your turn.')
        }
        guidance.push('Use list_agents({}) to find your collaborator agents and their names.')
        identity += '\n\n' + guidance.join('\n')
        return identity
      } catch (error: unknown) {
        const rootUnavailable = typeof error === 'object' && error !== null
          && 'name' in error && error.name === 'SubagentError'
          && 'code' in error && error.code === 'UNAUTHORIZED'
        if (!rootUnavailable) throw error
        return `Your agent id is ${JSON.stringify(agent.id)}. Your subagent tree root is unavailable. `
          + 'Continue independent work; subagent discovery and messaging require an active root.'
      }
    },
  })
  if (!interrupt) return
  ctx.tools.register(defineTool({
    name: 'interrupt_agent',
    description:
      'Ask a subagent to stop its current work. This call returns without waiting for it to stop. '
      + 'You can continue a local subagent\'s conversation later with send_message. '
      + 'External executions stop their current turn. A direct parent can follow up when the backend supports continuation. Subagents it started will keep running.',
    parameters: {
      agent_id: { type: 'string', description: 'Session id of your direct child.' },
      agent: {
        type: 'string',
        description: 'The name of an agent created under you: your direct child or a deeper descendant.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
          reason: { type: 'string', enum: ['not-running'] },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.accepted
          ? `interrupt requested for agent ${args.agent ?? args.agent_id}`
          : `agent ${args.agent ?? args.agent_id} is not running; nothing to interrupt`,
      }],
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new ToolContextUnavailableError('interrupt_agent requires a calling agent (exec.agent was undefined)')
      }
      if (args.agent === undefined && args.agent_id === undefined || args.agent !== undefined && args.agent_id !== undefined) {
        throw new ToolArgsError(['Supply exactly one of agent or agent_id'])
      }
      const targetId = args.agent === undefined ? brandString<SessionId>(args.agent_id!) : await ctx.subagents.resolveName(caller, args.agent, exec.signal)
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      const receipt = ctx.subagents.interrupt(targetId, { kind: args.agent === undefined ? 'parent' : 'ancestor', agent: caller })
      return args.agent !== undefined ? { accepted: true } : receipt
    },
  }))
}
