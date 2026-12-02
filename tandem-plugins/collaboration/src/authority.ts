/** Position is derived from durable creation metadata, never a role label or current tool list. */
import { SubagentAdmissionPolicy, type SubagentAdmissionRequest, type SubagentAdmissionDecision } from '@deepseek-ai/dsh-subagent'
import { HumanInteractionPolicy, type HumanInteractionAdmission, type HumanInteractionDecision } from '@deepseek-ai/dsh-user-questions'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
export type Position = 'main' | 'manager' | 'worker'
/** A fork source is not a delegation parent; match native tree-routing semantics. */
export function delegationParent(header: Pick<SessionHeader, 'origin' | 'parentSession'>): SessionId | undefined {
  return header.origin === 'subagent' ? header.parentSession : undefined
}
export function position(header: Pick<SessionHeader, 'parentSession' | 'origin' | 'agentPreset'>): Position {
  if (header.origin !== 'subagent') return 'main'
  return header.agentPreset === 'manager' ? 'manager' : 'worker'
}
/** Inherited worker/Manager presets retain their capability limits in independent forks. */
export function permissionPosition(header: Pick<SessionHeader, 'parentSession' | 'origin' | 'agentPreset'>): Position {
  if (header.agentPreset === 'manager') return 'manager'
  if (header.agentPreset === 'subagent' || header.agentPreset === 'subagent-readonly') return 'worker'
  return position(header)
}
export function admission(kind: Position, preset: string | undefined, depth: number, maxManagers: number): SubagentAdmissionDecision {
  if (depth > 2) return { allow: false, reason: '协作树最多两层子代理（Main → Manager → 执行类）。' }
  if (kind === 'worker') return { allow: false, reason: '执行类不能创建子代理；有需要请联系直接上级。' }
  if (preset === 'manager' && kind !== 'main') return { allow: false, reason: '只有 Main 可以创建 Manager。' }
  return preset === 'manager' ? { allow: true, quotaGroup: { id: 'manager', max: maxManagers } } : { allow: true }
}
export class CollaborationAdmission extends SubagentAdmissionPolicy {
  constructor(ctx: Context, private readonly config: { maxManagers: number }) { super(ctx) }
  check(request: SubagentAdmissionRequest): SubagentAdmissionDecision {
    return admission(permissionPosition(request.parent.session.header), request.preset, request.depth, this.config.maxManagers)
  }
  nativeCapability(request: SubagentAdmissionRequest): { role: 'worker' | 'manager'; access: 'read' | 'write' } | undefined {
    if (!this.check(request).allow) return
    switch (request.preset) {
      case 'manager': return { role: 'manager', access: 'write' }
      case 'subagent-readonly': return { role: 'worker', access: 'read' }
      case 'subagent': return { role: 'worker', access: 'write' }
      default: return undefined
    }
  }
}
export class CollaborationHumanPolicy extends HumanInteractionPolicy {
  check({ session }: HumanInteractionAdmission): HumanInteractionDecision {
    return permissionPosition(session.header) === 'worker' ? { allowed: false, reason: '执行类不能直接问用户；请用 send_message(kind:question) 问直接上级。' } : { allowed: true }
  }
}
