import { taskValidationText } from './task-files.ts'
/** Shared snapshot folding: durable outcomes, own route evidence and an explicit idle state. */
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { AgentExecution, AgentRuntime, AgentRoute } from './agent-runtime.ts'
import type { CollabNode, CollabNodeState, CollabQuestion, CollabActivity, CollabTaskCard, CollabTaskValidation } from './collab-snapshot.ts'
import { position, delegationParent } from './authority.ts'
import { foregroundQuestionWait, parentQuestionFromLogs } from './questions.ts'
import { factState, nativeFacts, setIdleWait } from './task-facts.ts'
import { object, text, snippet, detailText, type ObservedEvent } from './util.ts'
import { formatWorkload } from './workload.ts'
export interface NodeInput {
  header: SessionHeader; events: readonly ObservedEvent[]; viewer: string; label?: string
  mode?: 'one-shot' | 'continuable' | 'unknown' | 'external'; agentStatus?: 'running' | 'idle'
  task?: CollabTaskCard; questions: readonly CollabQuestion[]
  parentEvents?: readonly ObservedEvent[]; parentAcceptance?: { revision: number; status: string }
  observedAt?: number; taskValidation?: CollabTaskValidation
}
function boundedField(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n\0]/.test(value)
}
function receiptId(value: unknown, max = 128): value is string {
  return boundedField(value, max) && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value)
}
function route(value: unknown): AgentRoute | undefined {
  const { provider, model, reasoningEffort } = object(value)
  if (!boundedField(provider, 128) || !boundedField(model, 256)) return undefined
  return { provider, model, ...(boundedField(reasoningEffort, 64) ? { reasoningEffort } : {}) }
}
function sameSelection(a: AgentRoute, b: AgentRoute | undefined): boolean {
  return b !== undefined && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}
function dispatchReceipt(data: Record<string, unknown>, sessionId: string, current?: AgentExecution): AgentExecution | undefined {
  const { phase, attemptId, logicalRequestId, at, evidence, outcome, actualAccountId } = data
  const target = route(data.route)
  if (data.version !== 1 || data.sessionId !== sessionId || !receiptId(attemptId) || !receiptId(logicalRequestId, 320)
    || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || typeof data.dispatched !== 'boolean' || !target
    || (phase !== 'planned' && phase !== 'queued' && phase !== 'admitted' && phase !== 'dispatch' && phase !== 'firstOutput' && phase !== 'terminal')) return undefined
  const dispatched = data.dispatched && (evidence === 'transport' || evidence === 'response')
    && (phase === 'dispatch' || phase === 'terminal' || (phase === 'firstOutput' && current?.attemptId === attemptId && current.dispatched))
  const verified = dispatched ? route(data.actual) : undefined
  const actual = verified ? { ...verified, ...(receiptId(actualAccountId) ? { account: actualAccountId } : {}) }
    : dispatched && current?.attemptId === attemptId ? current.actual : undefined
  return { attemptId, phase, route: target, dispatched, ...(actual ? { actual } : {}),
    ...(phase === 'terminal' && (outcome === 'success' || outcome === 'error' || outcome === 'cancelled' || outcome === 'unknown') ? { outcome } : {}) }
}
const roles: Record<string, string> = { 'executor-light': 'Executor · Light', executor: 'Executor', mentor: 'Mentor', reviewer: 'Reviewer', consultant: 'Consultant', writer: 'Writer', frontend: 'Frontend', media: 'Media', computer: 'Computer', manager: 'Manager' }
/** Normalize a native stop vocabulary; whether it settles a TASK is the caller's decision, not this mapping. */
export function nativeOutcome(value: unknown): string | undefined {
  const data = object(value)
  const status = typeof value === 'string' ? value : String(data.status ?? data.state ?? data.outcome ?? data.kind ?? '')
  if (['settled', 'completed', 'done', 'success'].includes(status)) return 'completed'
  if (['error', 'failed'].includes(status)) return 'failed'
  if (['cancelled', 'aborted'].includes(status)) return 'cancelled'
  return undefined
}
export function inferState(input: { outcome?: string; taskStatus?: string; running?: boolean; waitingUser?: boolean; askingParent?: boolean; waitingChildren?: boolean; queued?: boolean }): CollabNodeState {
  if (input.waitingUser) return 'waiting-user'
  if (input.askingParent) return 'asking-parent'
  if (input.running) return 'running'
  if (['completed','done','success'].includes(input.outcome ?? '') || input.taskStatus === 'completed') return 'done'
  if (['error','failed'].includes(input.outcome ?? '') || input.taskStatus === 'failed') return 'error'
  if (['cancelled','aborted'].includes(input.outcome ?? '')) return 'cancelled'
  if (input.waitingChildren) return 'waiting-children'
  if (input.queued) return 'queued'
  return 'idle'
}
/** Provider token buckets replace same-attempt settlement samples; inherited events never enter this function. */
export function ownTokens(events: readonly ObservedEvent[]): number | undefined {
  let total = 0, known = false, previous: { key: string; tokens: number } | undefined
  for (const event of events) {
    const d = object(event.data)
    if (event.type === 'llm/retry-started') { previous = undefined; continue }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    let usage = d.usage
    if (usage === undefined && Array.isArray(d.stream)) {
      for (const record of d.stream) { const chunk = object(object(record).chunk); if (chunk.type === 'usage') usage = chunk.usage }
    }
    if (!usage) continue
    const u = object(usage), values = [u.inputTokens, u.outputTokens, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0]
    if (!values.every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) || typeof d.turn !== 'number' || typeof d.step !== 'number') return undefined
    const tokens = (values as number[]).reduce((a,b) => a+b,0), key = `${d.turn}:${d.step}`
    total += tokens - (previous?.key === key ? previous.tokens : 0)
    previous = { key, tokens }; known = true
  }
  return known ? total : undefined
}
function recentActivity(events: readonly ObservedEvent[]): CollabActivity[] {
  const activity: CollabActivity[] = []
  for (let index = events.length - 1; index >= 0 && activity.length < 12; index--) {
    const event = events[index]
    const d = object(event.data)
    if (event.type === 'tool/call') {
      activity.push({ at: event.time, kind: 'tool', text: snippet(String(d.name)) })
    } else if (event.type === 'assistant/message') {
      const line = detailText(text(d.message))
      if (line) activity.push({ at: event.time, kind: 'text', text: line })
    } else if (event.type === 'user/message' && ['user', 'agent-message'].includes(String(object(d.source).kind))) {
      const line = detailText(text(d))
      if (line) activity.push({ at: event.time, kind: 'message', text: line })
    }
  }
  return activity.reverse()
}

export function foldNode(input: NodeInput): CollabNode {
  const { header, events } = input, kind = position(header), parentId = delegationParent(header), activity = recentActivity(events)
  const runtime: AgentRuntime = { sessionId: header.id, history: [] }
  const observedAttempts = new Set<string>()
  // The model of the latest attempt that left this Host, whatever its outcome; reset when the request header changes.
  let lastDispatched: AgentRuntime['observedModel']
  let label = input.label, mode = input.mode
  for (const event of events) {
    const d = object(event.data)
    if (event.type === 'subagent/descriptor') {
      if (typeof d.label === 'string') label ??= d.label
      if (d.mode === 'continuable' || d.mode === 'one-shot') mode = d.mode
    }
    else if (event.type === 'plugin:vsp/policy-identity' || event.type === 'plugin:vsp/policy-settings') {
      const identity = object(d.identity ?? (event.type.endsWith('policy-identity') ? d : undefined))
      if (typeof identity.role === 'string' && roles[identity.role]) runtime.role = { id: identity.role, label: roles[identity.role], source: typeof identity.source === 'string' ? identity.source : 'delegation' }
    } else if (event.type === 'model/selection') {
      const next = route(d)
      if (next) runtime.nextModel = sameSelection(next, runtime.prepared) ? undefined : next
    } else if (event.type === 'request/header') {
      const prepared = route(object(d.header).config)
      if (prepared) {
        runtime.prepared = prepared
        if (sameSelection(prepared, runtime.nextModel)) delete runtime.nextModel
        delete runtime.execution; delete runtime.dispatched; delete runtime.actual
        lastDispatched = undefined
      }
    } else if (event.type === 'plugin:vsp/request-execution') {
      const execution = dispatchReceipt(d, header.id, runtime.execution)
      if (!execution) continue
      if (execution.attemptId !== runtime.execution?.attemptId && observedAttempts.has(execution.attemptId)) continue
      if (runtime.execution?.attemptId === execution.attemptId && runtime.execution.phase === 'terminal') continue
      observedAttempts.add(execution.attemptId)
      runtime.execution = execution
      runtime.dispatched = execution.dispatched ? execution.route : undefined
      runtime.actual = execution.actual
      if (execution.actual) lastDispatched = { route: execution.actual, evidence: 'actual', dispatched: execution.route }
      else if (execution.dispatched) lastDispatched = { route: execution.route, evidence: 'dispatched' }
    }
    else if (event.type === 'plugin:vsp/model-route') {
      const previous = route(d.previous), actual = route(d.actual)
      if (d.sessionId === header.id && previous && actual && typeof d.reasonCode === 'string' && typeof d.at === 'number') runtime.history.push({ sessionId: header.id, previous, actual, reasonCode: d.reasonCode, at: d.at })
    }
  }
  // An attempt still before dispatch is "preparing" (shown from `prepared` / `execution`), never the previous round's model.
  const pending = runtime.execution && !runtime.execution.dispatched && runtime.execution.phase !== 'terminal'
  if (lastDispatched && !pending) runtime.observedModel = lastDispatched
  const parentQuestion = parentId && input.parentEvents ? parentQuestionFromLogs(header.id, parentId, events, input.parentEvents) : undefined
  const waitingUser = kind !== 'worker' && foregroundQuestionWait(header.id, events, input.questions, input.agentStatus === 'running')
  const facts = nativeFacts({ id: header.id, parentId, events, parentEvents: input.parentEvents, mode, agentStatus: input.agentStatus,
    waitingUser, askingParent: parentQuestion !== undefined, parentAcceptance: input.parentAcceptance })
  const reasonCode = facts.execution.phase === 'unknown' ? facts.execution.evidence.source : parentId && !input.parentEvents ? 'parent-log-unavailable' : undefined
  const validation = input.task?.validation ?? input.taskValidation
  const freshness: NonNullable<CollabNode['freshness']> = {
    status: reasonCode || validation?.status === 'invalid' ? 'partial' : validation?.status === 'stale' ? 'stale' : 'fresh',
    snapshotRevision: events.at(-1)?.seq ?? events.length, observedAt: input.observedAt ?? events.at(-1)?.time ?? header.createdAt,
    ...(reasonCode || validation?.reasonCode ? { reasonCode: reasonCode ?? validation?.reasonCode } : {}),
  }
  const node: CollabNode = { id: header.id, ...(parentId ? { parentId: parentId } : {}), kind, label: label ?? (kind === 'main' ? 'Main' : header.id),
    ...(runtime.role ? { role: { id: runtime.role.id, label: runtime.role.label } } : kind === 'manager' ? { role: { id: 'manager', label: 'Manager' } } : {}),
    ...facts, freshness, state: factState(facts.execution, facts.taskFacts),
    current: input.viewer === header.id, runtime: { ...runtime, history: runtime.history.slice(-40) }, backend: input.mode === 'external' ? { kind: 'external', agent: 'external' } : { kind: 'native' },
    activity, ...(activity.length ? { lastAction: activity.at(-1) } : {}), ...(input.task ? { task: input.task } : {}), ...(parentQuestion ? { parentQuestion } : {}),
    capabilities: { open: true, send: mode === 'continuable' || mode === undefined, interrupt: parentId === input.viewer }, startedAt: header.createdAt,
    ...(parentId ? { childAddress: { parentSessionId: parentId, childSessionId: header.id, mode: mode === 'one-shot' || mode === 'continuable' ? mode : 'unknown' } } : {}) }
  if ((!node.task || node.task.validation?.status === 'invalid') && parentId) {
    const first = events.find(event => event.type === 'user/message'
      && ['subagent-delegation', 'user'].includes(String(object(object(event.data).source).kind)))
    const data = object(first?.data), source = object(data.source), origin = object(data.attributionV1)
    const signed = origin.category === 'delegation' && origin.senderSessionId === parentId && origin.recipientSessionId === header.id
    const legacy = source.kind === 'user' && source.rpcId === undefined && data.attributionV1 === undefined
    const body = signed && Array.isArray(data.content) ? { content: data.content.slice(1) } : legacy ? data : undefined
    const goal = body === undefined ? '' : detailText(text(body).split('Your parent agent id is')[0] ?? '')
    if (goal) node.task = { goal, acceptance: [], artifacts: [], status: node.state === 'done' ? 'completed' : node.state === 'error' ? 'failed' : 'in_progress', ...(node.task?.validation ? { validation: node.task.validation } : {}) }
  }
  if (node.state === 'done') node.endedAt = events.findLast(event => event.type === 'turn/end')?.time
  const tokens = ownTokens(events)
  if (tokens !== undefined) node.metrics = { tokens }
  return node
}
function routeText(route: AgentRoute): string {
  return `${route.provider}/${route.model}${route.reasoningEffort ? ' ' + route.reasoningEffort : ''}`
}

/** Compact model-facing rendering of the SAME snapshot used by the browser. */
export function snapshotText(snapshot: import('./collab-snapshot.ts').CollabSnapshot): string {
  return Object.values(snapshot.nodes).map(n => `${n.id} | parent=${n.parentId ?? '-'} | ${n.label} (${n.role?.label ?? n.kind}) | ${n.state}${n.execution ? ` | execution=${n.execution.phase}${n.execution.waitReason ? '/' + n.execution.waitReason : ''}${n.execution.lastRunOutcome ? '; last-run=' + n.execution.lastRunOutcome : ''}` : ''}${n.taskFacts ? ` | delivery=${n.taskFacts.outcome}` : ''}${n.acceptance ? ` | acceptance=${n.acceptance.status}` : ''}${n.freshness && n.freshness.status !== 'fresh' ? ` | freshness=${n.freshness.status}` : ''}${n.backend.kind === 'external' ? ` | external=${n.backend.agent}; status=${n.external?.status ?? 'unknown'}${n.stateDetail ? '; '+n.stateDetail : ''}${n.runtime?.configured ? ` | configured=${n.runtime.configured.provider}/${n.runtime.configured.model}${n.runtime.configured.reasoningEffort ? ' '+n.runtime.configured.reasoningEffort : ''}` : n.runtime?.assigned ? ` | requested=${n.runtime.assigned.provider}/${n.runtime.assigned.model}${n.runtime.assigned.reasoningEffort ? ' '+n.runtime.assigned.reasoningEffort : ''}` : ''}` : ''}${n.runtime?.prepared ? ` | prepared=${routeText(n.runtime.prepared)}` : ''}${n.runtime?.dispatched ? ` | dispatched=${routeText(n.runtime.dispatched)}` : ''} | actual=${n.runtime?.actual ? routeText(n.runtime.actual) : n.backend.kind === 'external' ? '未核验' : '未知'}${n.task ? ` | task=${n.task.goal}; ${n.task.status}${n.current && n.task.source?.digest ? `; revision=${n.task.source.revision}; digest=${n.task.source.digest}` : ''}${n.task.progress ? ` ${n.task.progress.done}/${n.task.progress.total}` : ''}${n.task.stale ? ' (stale)' : ''}` : ''}${n.task?.validation && n.task.validation.status !== 'valid' ? ` | task-validation=${taskValidationText(n.task.validation)}` : ''}${n.health ? ` | health=${n.health.state}` : ''}${n.workload && formatWorkload(n.workload) ? ` | ${formatWorkload(n.workload)}` : n.workloadText ? ` | ${n.workloadText.zh}` : ''}`).join('\n')
}

/** Fold active descendants from leaves to root, independent of record insertion order. */
export function summarizeChildWaits(nodes: Record<string, CollabNode>): void {
  const children = new Map<string, CollabNode[]>(), visited = new Set<string>()
  const isActive = (node: CollabNode) => ['running', 'queued', 'waiting-children', 'asking-parent', 'waiting-user'].includes(node.state)
  for (const node of Object.values(nodes)) if (node.parentId) children.set(node.parentId, [...children.get(node.parentId) ?? [], node])
  const visit = (node: CollabNode): boolean => {
    if (visited.has(node.id)) return isActive(node)
    visited.add(node.id)
    const descendants = children.get(node.id) ?? []
    const active = descendants.map(visit).some(Boolean)
    if (active) {
      if (node.execution) setIdleWait(node, 'children', 'active-descendant')
      else if (['idle', 'done', 'error', 'cancelled'].includes(node.state)) node.state = 'waiting-children'
    }
    if (node.freshness?.status === 'fresh' && descendants.some(child => child.state === 'unknown' || child.freshness?.status === 'partial')) {
      node.freshness = { ...node.freshness, status: 'partial', reasonCode: 'descendant-unverified' }
    }
    return isActive(node) || active
  }
  for (const node of Object.values(nodes)) visit(node)
}
