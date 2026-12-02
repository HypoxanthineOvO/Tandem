/** Live worker restrictions shared by schema discovery and direct execution. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { permissionPosition } from './authority.ts'
export const READONLY_ALLOW = ['read','read_image','glob','grep','bash','web_search','web_fetch','browser_bridge','browser_read','vault_list','vault_get','skill','working_directory','time','current_time','get_current_time','send_message','list_agents','collab_status','collab_update_task','agent_runtime','quota_status']
export const WORKER_DENY = [
  'delegate', 'delegate_expert', 'subagent', 'subagent_fork', 'workflow', 'ask_user_question', 'agent_teams_*',
  'configure_provider_policy', 'provider_capacity', 'quota_status', 'agent_runtime', 'interrupt', 'interrupt_agent', 'list_agents',
  'vault_request_secret', 'vault_save_metadata',
]
export interface PermissionConfig { readonlyAllow: string[]; workerDeny: string[] }
export function restrictWorker(ctx: Context, agent: Agent, readConfig: () => PermissionConfig | undefined): void {
  if (permissionPosition(agent.session.header) !== 'worker') return
  if (!ctx.get('tools')) throw new Error('collaboration worker permissions require tools')
  const scoped = agent.ctx.get('tools')
  if (!scoped) throw new Error('agent-scoped tools are unavailable')
  const continuity = (ctx.get('subagents') as { continuity?: { status(id?: string): { branchSessionId?: string } } } | undefined)?.continuity
  const allows = (name: string): boolean => {
    const config = readConfig()
    if (!config) return false
    if (name === 'collab_update_task') return agent.session.header.origin === 'subagent' && agent.session.header.parentSession !== undefined
    if (name === 'continuity_prepare' || name === 'continuity_commit' || name === 'continuity_commit_read') {
      return continuity?.status(agent.id).branchSessionId === agent.id
    }
    if (agent.session.header.agentPreset === 'subagent-readonly') return config.readonlyAllow.includes(name)
    return !config.workerDeny.some(pattern => pattern.endsWith('*') ? name.startsWith(pattern.slice(0,-1)) : name === pattern)
  }
  agent.ctx.effect(() => scoped.restrictDynamic(allows), 'hypo-collab: current worker tool permissions')
  // The registry rechecks visibility at body dispatch; this guard also prevents around wrappers from serving denied calls.
  agent.ctx.effect(() => scoped.guard(exec => scoped.get(exec.name, agent) === undefined
    ? `Tool "${exec.name}" is unavailable under the current worker permissions.` : undefined), 'hypo-collab: worker execution guard')
}
