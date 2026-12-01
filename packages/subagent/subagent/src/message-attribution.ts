/** Resolve an Agent's input signature only from its own session and verified tree edges. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { attributedInput } from './input-attribution.ts'
import type { ContentBlock, MessageId } from '@deepseek-ai/dsh-llm'
import type { AttributionV1 } from './input-attribution.ts'
import { pluginRecordOf, type SessionId } from '@deepseek-ai/dsh-session'
import type { TreeNode } from './tree-routing.ts'

const roleLabels: Readonly<Record<string, string>> = {
  manager: 'Manager', executor: 'Executor', 'executor-light': 'Executor · Light', mentor: 'Mentor', reviewer: 'Reviewer',
  'reviewer-doc': '文稿审查', consultant: 'Consultant', writer: 'Writer', frontend: 'Frontend', media: 'Media', computer: 'Computer',
}

/**
 * Sender information at admission, from own descriptor and the Host's VSP role record.
 * @param sender - exact live Agent; root position is not an expert role.
 * @param recipient - resolved actual destination, not a tool parameter alias.
 * @param relation - position checked by the caller's tree operation.
 * @param category - purpose selected by the dispatch path.
 * @param relatedMessageId - optional Host correlation supplied with the delivery.
 * @returns attribution metadata and a role label for rendering, when known.
 */
export function agentAttribution(sender: Agent, recipient: SessionId, relation: AttributionV1['relation'], category: AttributionV1['category'], relatedMessageId?: MessageId) {
  const isChild = sender.session.header.origin === 'subagent' && sender.session.header.parentSession !== undefined
  const events = isChild ? sender.session.snapshotEvents(sender.session.inheritedEventCount) : []
  const descriptor = events.findLast(event => event.type === 'subagent/descriptor')
  const identity = events.findLast(event => pluginRecordOf(event)?.type === 'plugin:vsp/policy-identity')
  const value = identity === undefined ? undefined : pluginRecordOf(identity)?.data
  const candidate = typeof value === 'object' && value !== null && 'role' in value ? value.role : undefined
  const roleId = typeof candidate === 'string' && Object.hasOwn(roleLabels, candidate) ? candidate
    : isChild && sender.session.header.agentPreset === 'manager' ? 'manager' : undefined
  const attribution: AttributionV1 = {
    senderKind: 'agent', senderSessionId: sender.id,
    displayName: isChild ? descriptor?.data.label ?? '来源未确认' : '主线', relation, category, recipientSessionId: recipient,
    ...(roleId === undefined ? {} : { roleId }), ...(relatedMessageId === undefined ? {} : { relatedMessageId }),
  }
  return { attribution, roleLabel: roleId === undefined ? undefined : roleLabels[roleId] }
}

/**
 * Compare two previously verified root-first paths. The recipient's viewpoint is fixed at admission.
 * @param sender - sender ancestry in the authorized tree.
 * @param target - recipient ancestry in the authorized tree.
 * @returns sender position relative to the recipient.
 */
export function treeRelation(sender: readonly TreeNode[], target: readonly TreeNode[]): AttributionV1['relation'] {
  const from = sender.at(-1)?.id, to = target.at(-1)?.id
  if (from === undefined || to === undefined || sender[0]?.id !== target[0]?.id) return 'unknown'
  if (from === to) return 'self'
  if (target.some(node => node.id === from)) return 'superior'
  if (sender.some(node => node.id === to)) return 'subordinate'
  return 'peer'
}

/**
 * Sign the first submission from the exact parent to a new child; original task blocks are opaque.
 * @param parent - spawning Agent.
 * @param childId - reserved recipient identity.
 * @param content - original task and any separate guidance blocks.
 * @returns identified, signed task input for native inboxes or external projection.
 */
export function delegationMessage(parent: Agent, childId: SessionId, content: readonly ContentBlock[]) {
  const { attribution, roleLabel } = agentAttribution(parent, childId, 'superior', 'delegation')
  return createUserMessage({ ...attributedInput(content, attribution, roleLabel),
    source: { kind: 'subagent-delegation', form: 'relay', senderSessionId: parent.id } })
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'subagent-delegation': { readonly kind: 'subagent-delegation'; readonly form: 'relay'; readonly senderSessionId: SessionId }
  }
}
