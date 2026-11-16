/** Shared snapshot folding: durable outcomes, own route evidence and an explicit idle state. */
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { AgentRuntime, AgentRoute } from './agent-runtime.ts'
import type { CollabNode, CollabNodeState, CollabQuestion, CollabActivity, CollabTaskCard } from './collab-snapshot.ts'
import { position, delegationParent } from './authority.ts'
import { foregroundQuestionWait } from './questions.ts'
import { foldRuntime, legacyRuntime, decodeEvent } from './runtime.ts'
import { object, text, snippet, detailText, type ObservedEvent } from './util.ts'
export interface NodeInput {
  header: SessionHeader; events: readonly ObservedEvent[]; viewer: string; label?: string
  mode?: 'one-shot' | 'continuable' | 'external'; agentStatus?: 'running' | 'idle'; outcome?: string; outcomeAt?: number
  task?: CollabTaskCard; questions: readonly CollabQuestion[]
  parentQuestionsKnown?: boolean; acceptedParentQuestion?: { text: string; at: number }
}
function route(value: unknown): AgentRoute | undefined {
  const r = object(value)
  if (typeof r.provider !== 'string' || typeof r.model !== 'string' || !r.provider || !r.model) return undefined
  return { provider: r.provider, model: r.model, ...(typeof r.reasoningEffort === 'string' ? { reasoningEffort: r.reasoningEffort } : {}) }
}
const roles: Record<string, string> = { 'executor-light': 'Executor · Light', executor: 'Executor', mentor: 'Mentor', reviewer: 'Reviewer', consultant: 'Consultant', writer: 'Writer', frontend: 'Frontend', media: 'Media', computer: 'Computer', manager: 'Manager' }
/** Native settled child turns are terminal; residency alone is not completion. */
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
  for (const raw of events) {
    const event = {...decodeEvent(raw), time:raw.time}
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
export function foldNode(input: NodeInput): CollabNode {
  const { header, events } = input, kind = position(header), parentId = delegationParent(header), activity: CollabActivity[] = []
  const runtime: AgentRuntime = foldRuntime(header.id, events)
  let label = input.label, parentQuestion: CollabNode['parentQuestion'], outcome: string | undefined, queued = false, turnOpen = false, lastTurnStart = 0, resultSettled = false
  const openQuestions = new Map<string, { text: string; at: number }>()
  const pendingResults = new Map<string, string>()
  const pendingQuestions = new Map<string, { text: string; at: number }>()
  for (const raw of events) {
    const event = {...decodeEvent(raw), time:raw.time}
    const d = object(event.data)
    if (event.type === 'subagent/descriptor' && typeof d.label === 'string') label ??= d.label
    else if (event.type === 'turn/start') { turnOpen = true; outcome = undefined; resultSettled = false; lastTurnStart = event.time }
    else if (event.type === 'turn/end') {
      turnOpen = false
      const reason = object(d.reason).kind
      if (reason === 'aborted') outcome = 'cancelled'
      if (reason === 'error') outcome = 'error'
      if (parentId && nativeOutcome(d.reason)) outcome = nativeOutcome(d.reason)
    } else if (event.type === 'tool/call') {
      activity.push({ at: event.time, kind: 'tool', text: snippet(String(d.name)) })
      if (d.name === 'send_message') {
        let args: Record<string, unknown> = {}
        try { args = object(JSON.parse(String(d.arguments))) } catch (_error) { /* Broken tool arguments carry no trustworthy message intent. */ }
        if (args.kind === 'question' && (args.to === 'parent' || args.agent_id === parentId)) pendingQuestions.set(String(d.callId), { text: snippet(String(args.message ?? args.content ?? '向上级提问')), at: event.time })
        if (args.kind === 'result' || (args.kind === 'report' && args.report_kind === 'completed')) pendingResults.set(String(d.callId), typeof args.result_status === 'string' ? args.result_status : 'completed')
      }
    } else if (event.type === 'tool/result') {
      const message = object(d.message)
      const callId = String(message.toolCallId)
      if (message.isError === true) { pendingQuestions.delete(callId); pendingResults.delete(callId) }
      else {
        const question = pendingQuestions.get(callId)
        if (question) { openQuestions.set(callId, question); pendingQuestions.delete(callId) }
        if (pendingResults.has(callId)) { outcome = pendingResults.get(callId); resultSettled = true; openQuestions.clear(); pendingResults.delete(callId) }
      }
    } else if (event.type === 'assistant/message') {
      const line = detailText(text(d.message)); if (line) activity.push({ at: event.time, kind: 'text', text: line })
    } else if (event.type === 'user/message') {
      const source = object(d.source), metadata = object(source.message)
      if (source.kind === 'agent-message' && source.senderSessionId === parentId && metadata.kind === 'answer' && metadata.replyTo === undefined) openQuestions.clear()
      const line = ['user', 'agent-message'].includes(String(source.kind)) ? detailText(text(d)) : ''; if (line) activity.push({ at: event.time, kind: 'message', text: line })
    } else if (event.type === 'plugin:agent-teams/result' && d.nodeId === header.id && typeof d.status === 'string') outcome = d.status
    else if (event.type === 'plugin:agent-teams/wait') queued = d.kind === 'queued'
  }
  if (input.outcome !== undefined && (input.outcomeAt ?? Number.MAX_SAFE_INTEGER) >= lastTurnStart)  { outcome = input.outcome; resultSettled = true }
  parentQuestion = input.parentQuestionsKnown ? input.acceptedParentQuestion : [...openQuestions.values()].at(-1)
  if ((!turnOpen || resultSettled) && nativeOutcome(outcome)) parentQuestion = undefined
  const waitingUser = kind !== 'worker' && foregroundQuestionWait(header.id, events, input.questions, input.agentStatus === 'running')
  const node: CollabNode = { id: header.id, ...(parentId ? { parentId: parentId } : {}), kind, label: label ?? (kind === 'main' ? 'Main' : header.id),
    ...(runtime.role ? { role: { id: runtime.role.id, label: runtime.role.label } } : kind === 'manager' ? { role: { id: 'manager', label: 'Manager' } } : {}),
    state: inferState({ outcome, taskStatus: input.task?.status, running: !resultSettled && (input.agentStatus === 'running' || (input.agentStatus === undefined && turnOpen)), waitingUser, askingParent: parentQuestion !== undefined, queued }),
    current: input.viewer === header.id, runtime: { ...runtime, history: runtime.history.slice(-40) }, backend: input.mode === 'external' ? { kind: 'external', agent: 'external' } : { kind: 'native' },
    activity: activity.slice(-12), ...(activity.length ? { lastAction: activity.at(-1) } : {}), ...(input.task ? { task: input.task } : {}), ...(parentQuestion ? { parentQuestion } : {}),
    capabilities: { open: true, send: input.mode !== 'one-shot' && input.mode !== 'external', interrupt: parentId === input.viewer }, startedAt: header.createdAt,
    ...(parentId ? { childAddress: { parentSessionId: parentId, childSessionId: header.id, mode: input.mode === 'one-shot' ? 'one-shot' : input.mode === 'continuable' ? 'continuable' : 'unknown' } } : {}) }
  if (!node.task && parentId) {
    const prompt = events.find(event => event.type === 'user/message' && object(object(event.data).source).kind === 'user')
    const goal = prompt ? detailText(text(prompt.data).split('Your parent agent id is')[0] ?? '') : ''
    if (goal) node.task = { goal, acceptance: [], artifacts: [], status: node.state === 'done' ? 'completed' : node.state === 'error' ? 'failed' : 'in_progress' }
  }
  const tokens = ownTokens(events)
  if (tokens !== undefined) node.metrics = { tokens }
  return node
}
/** Compact model-facing rendering of the SAME snapshot used by the browser. */
export function snapshotText(snapshot: import('./collab-snapshot.ts').CollabSnapshot): string {
  return Object.values(snapshot.nodes).map(n => `${n.id} | parent=${n.parentId ?? '-'} | ${n.label} (${n.role?.label ?? n.kind}) | ${n.state} | actual=${n.runtime?.actual ? `${n.runtime.actual.dispatch.provider}/${n.runtime.actual.dispatch.model}${n.runtime.actual.dispatch.effort ? ' '+n.runtime.actual.dispatch.effort : ''}` : '未知'}${n.task ? ` | task=${n.task.goal}; ${n.task.status}${n.task.progress ? ` ${n.task.progress.done}/${n.task.progress.total}` : ''}${n.task.stale ? ' (stale)' : ''}` : ''}${n.health ? ` | health=${n.health.state}` : ''}`).join('\n')
}

/** Fold active descendants from leaves to root, independent of record insertion order. */
export function summarizeChildWaits(nodes: Record<string, CollabNode>): void {
  const children = new Map<string, CollabNode[]>(), visited = new Set<string>()
  for (const node of Object.values(nodes)) if (node.parentId) children.set(node.parentId, [...children.get(node.parentId) ?? [], node])
  const visit = (node: CollabNode): boolean => {
    if (visited.has(node.id)) return ['running','queued','waiting-children','asking-parent','waiting-user'].includes(node.state)
    visited.add(node.id)
    const active = (children.get(node.id) ?? []).map(visit).some(Boolean)
    if (active && ['idle', 'done'].includes(node.state)) node.state = 'waiting-children'
    return ['running','queued','waiting-children','asking-parent','waiting-user'].includes(node.state)
  }
  for (const node of Object.values(nodes)) visit(node)
}
