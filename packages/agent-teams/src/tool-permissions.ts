/** Execution-layer filtering at awaited Agent creation; inherited/global tools only. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { permissionPosition } from './authority.ts'
export const READONLY_ALLOW = ['read','read_image','glob','grep','web_search','web_fetch','skill','working_directory','time','current_time','get_current_time','send_message','list_agents','collab_status','agent_runtime']
export const WORKER_DENY = ['delegate','delegate_expert','subagent','subagent_fork','workflow','ask_user_question']
export interface PermissionConfig { readonlyAllow: string[]; workerDeny: string[] }
export function restrictWorker(ctx: Context, agent: Agent, config: PermissionConfig): void {
  if (permissionPosition(agent.session.header) !== 'worker') return
  const tools = ctx.get('tools')
  if (!tools) throw new Error('collaboration worker permissions require tools')
  const names = tools.schemas().map(schema => schema.name)
  const readonlyAllow = [...config.readonlyAllow, ...(names.includes('quota_status') ? ['quota_status'] : [])]
  const scoped = agent.ctx.get('tools')
  if (!scoped) throw new Error('agent-scoped tools are unavailable')
  if (agent.session.header.agentPreset === 'subagent-readonly') {
    // An allow mask would also hide preset-layer tools absent from the global registry.
    const deny = names.filter(name => !readonlyAllow.includes(name))
    if (deny.length) agent.ctx.effect(() => scoped.restrict({ deny }), 'hypo-collab: readonly forbidden global tool deny-list')
  } else {
    const deny = names.filter(name => config.workerDeny.some(pattern => pattern.endsWith('*') ? name.startsWith(pattern.slice(0,-1)) : name === pattern))
    if (deny.length) agent.ctx.effect(() => scoped.restrict({ deny }), 'hypo-collab: worker delegation/question deny-list')
  }
}
