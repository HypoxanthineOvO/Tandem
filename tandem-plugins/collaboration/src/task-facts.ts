/** Fold execution and task evidence without ordering events from different logs by time. */
import type { CollabAcceptance, CollabExecution, CollabFactEvidence, CollabTaskFacts, CollabNode, CollabNodeState } from './collab-snapshot.ts'
import { addressedAgentMessage, taskOutcomeFromLogs } from './questions.ts'
import { object, type ObservedEvent } from './util.ts'

export function runOutcome(value: unknown): CollabExecution['lastRunOutcome'] {
  const key = typeof value === 'string' ? value : object(value).kind
  if (key === 'completed' || key === 'settled' || key === 'done' || key === 'end_turn' || key === 'success') return 'completed'
  if (key === 'aborted' || key === 'cancelled' || key === 'stopped' || key === 'interrupted') return 'cancelled'
  if (key === 'error' || key === 'failed' || key === 'max-tokens' || key === 'refusal') return 'error'
  return undefined
}

function evidence(source: string, sessionId: string, event?: { seq?: number }): CollabFactEvidence {
  return { source, sessionId, ...(event?.seq === undefined ? {} : { seq: event.seq }) }
}

/** Derive the legacy display state; active work and verified waits always precede task settlement. */
export function factState(execution: CollabExecution, task: CollabTaskFacts): CollabNodeState {
  if (execution.phase === 'running' || execution.phase === 'retrying') return 'running'
  if (execution.phase === 'queued') return 'queued'
  if (execution.phase === 'unknown') return 'unknown'
  if (execution.phase === 'waiting') {
    switch (execution.waitReason) {
      case 'children': return 'waiting-children'
      case 'user': return 'waiting-user'
      case 'parent': return 'asking-parent'
      case 'dependency': return 'queued'
      case 'background': return 'running'
      default: return 'unknown'
    }
  }
  if (execution.lastRunOutcome === 'error' || task.outcome === 'failed') return 'error'
  if (execution.lastRunOutcome === 'cancelled' || task.outcome === 'cancelled') return 'cancelled'
  return task.outcome === 'delivered' ? 'done' : 'idle'
}

export function nativeFacts(input: {
  id: string; parentId?: string; events: readonly ObservedEvent[]; parentEvents?: readonly ObservedEvent[]
  mode?: 'one-shot' | 'continuable' | 'unknown' | 'external'; agentStatus?: 'running' | 'idle'
  waitingUser: boolean; askingParent: boolean
  parentAcceptance?: { revision: number; status: string }
}): { execution: CollabExecution; taskFacts: CollabTaskFacts; acceptance: CollabAcceptance } {
  const { id, parentId, events, parentEvents } = input
  let mode = input.mode, descriptor: ObservedEvent | undefined, latestBoundary: ObservedEvent | undefined, park: ObservedEvent | undefined, retry: ObservedEvent | undefined
  let openTurn = false, turnId: number | undefined, requestId: string | undefined, lastRunOutcome: CollabExecution['lastRunOutcome']
  let attemptId = parentId ? id : undefined, attempt = 0
  type Turn = { outcome?: CollabExecution['lastRunOutcome']; attempt: number }
  let turn: Turn | undefined
  let attemptTurnCount = 0, assigned: ObservedEvent | undefined
  const calls = new Map<string, Turn>()
  for (const [index, event] of events.entries()) {
    const d = object(event.data)
    switch (event.type) {
      case 'subagent/descriptor':
        descriptor = event
        if (d.mode === 'one-shot' || d.mode === 'continuable') mode = d.mode
        break
      case 'turn/start':
        latestBoundary = event; openTurn = true; park = retry = undefined; requestId = undefined
        turnId = typeof d.turn === 'number' ? d.turn : undefined
        turn = { attempt }; attemptTurnCount++
        break
      case 'turn/end':
        if (openTurn && typeof d.turn === 'number' && turnId !== undefined && d.turn !== turnId) break
        latestBoundary = event; openTurn = false; park = retry = undefined
        turnId = typeof d.turn === 'number' ? d.turn : turnId
        lastRunOutcome = runOutcome(d.reason)
        if (turn) turn.outcome = lastRunOutcome
        break
      case 'user/message': {
        const meta = parentId && addressedAgentMessage(d, parentId, id)
        // Only a new Host-authored delegation reopens a prior attempt; ordinary human and Agent follow-ups do not.
        if (!meta || meta.kind !== 'delegation' || typeof meta.messageId !== 'string' || meta.messageId === attemptId) break
        attempt = index + 1; attemptId = meta.messageId; assigned = event; attemptTurnCount = turn && openTurn ? 1 : 0
        if (turn && openTurn) turn.attempt = attempt
        break
      }
      case 'tool/call':
        if (d.name === 'send_message' && typeof d.callId === 'string' && turn) calls.set(`agent-message:${id}:${d.callId}`, turn)
        retry = undefined
        break
      case 'tool/result': {
        const result = object(d.message), receipt = object(d.meta)
        if (result.isError !== true && typeof receipt.messageId === 'string' && turn) calls.set(receipt.messageId, turn)
        break
      }
      case 'request/context': case 'request/header':
        if (typeof d.requestId === 'string') requestId = d.requestId
        break
      case 'llm/retry': if (openTurn) retry = event; break
      case 'llm/retry-started': case 'assistant/message': retry = undefined; break
      case 'lifecycle/checkpoint': park = event; break
      case 'lifecycle/revoked': if (park && d.checkpointSeq === park.seq) park = undefined; break
    }
  }
  let phase: CollabExecution['phase'], waitReason: CollabExecution['waitReason'], executionSource: CollabFactEvidence
  const cursor = object(object(park?.data).cursor)
  if (input.waitingUser || (input.askingParent && input.agentStatus !== 'running' && !openTurn)) {
    phase = 'waiting'; waitReason = input.waitingUser ? 'user' : 'parent'
    executionSource = input.waitingUser ? evidence('user-question/batch', id) : evidence('parent-inbox', parentId ?? id)
  } else if (retry && input.agentStatus !== 'idle' && !park) {
    phase = 'retrying'; executionSource = evidence(retry.type, id, retry)
  } else if (input.agentStatus === 'running') {
    phase = 'running'; executionSource = evidence('agent/status', id)
  } else if (openTurn && cursor.kind === 'retry-model' && cursor.turn === turnId) {
    phase = 'retrying'; executionSource = evidence('lifecycle/checkpoint', id, park)
  } else if (openTurn && park) {
    phase = 'unknown'; executionSource = evidence('lifecycle/checkpoint', id, park)
  } else if (openTurn && input.agentStatus === undefined) {
    phase = 'running'; executionSource = evidence('turn/start', id, latestBoundary)
  } else if (openTurn || parentId && !parentEvents && mode !== 'one-shot') {
    phase = 'unknown'; executionSource = evidence(openTurn ? 'open-turn-without-driver' : 'parent-log-unavailable', id)
  } else if (input.agentStatus === 'idle' || latestBoundary || !parentId) {
    phase = 'idle'; executionSource = evidence(input.agentStatus === 'idle' ? 'agent/status' : latestBoundary?.type ?? 'session/header', id, latestBoundary)
  } else {
    phase = 'unknown'; executionSource = evidence('turn-receipt-unavailable', id)
  }
  const execution: CollabExecution = { phase, ...(waitReason ? { waitReason } : {}), ...(turnId === undefined ? {} : { turnId }), ...(requestId ? { requestId } : {}),
    ...(lastRunOutcome === undefined ? {} : { lastRunOutcome }), evidence: executionSource }
  const taskFacts: CollabTaskFacts = parentId ? { attemptId, outcome: 'open', evidence: evidence(assigned?.type ?? descriptor?.type ?? 'session/header', id, assigned ?? descriptor) }
    : { outcome: 'unassigned', evidence: evidence('session/header', id) }
  const acceptance: CollabAcceptance = parentId ? { status: parentEvents ? 'pending' : 'unknown', evidence: evidence(parentEvents ? 'no-acceptance-receipt' : 'parent-log-unavailable', parentId) }
    : { status: 'notRequired', evidence: evidence('session/header', id) }
  if (!parentId) return { execution, taskFacts, acceptance }

  const parentResults = parentEvents ? taskOutcomeFromLogs(parentEvents, id, parentId) : []
  for (const receipt of parentResults) {
    const result = runOutcome(receipt.status)
    if (!result) continue
    if (receipt.explicit) {
      const linked = (receipt.effectId && calls.get(receipt.effectId)) || (receipt.messageId && calls.get(receipt.messageId)) || undefined
      if (linked && linked.attempt !== attempt || !linked && attempt !== 0) continue
      const closingTurn = linked ?? (attemptTurnCount === 1 ? turn : undefined)
      const closed = closingTurn?.outcome !== undefined && !(closingTurn === turn && input.agentStatus === 'running' && !openTurn)
      taskFacts.outcome = !closed || result === 'completed' && closingTurn.outcome !== 'completed' ? 'reported' : result === 'completed' ? 'delivered' : result === 'error' ? 'failed' : 'cancelled'
      taskFacts.parentReceiptId = receipt.messageId
      taskFacts.evidence = evidence('parent-inbox', parentId, receipt)
    } else if (!openTurn && input.agentStatus !== 'running' && attempt === 0 && mode === 'one-shot') {
      taskFacts.outcome = result === 'completed' ? 'delivered' : result === 'error' ? 'failed' : 'cancelled'
      taskFacts.evidence = evidence('plugin:hypo-collab/result', parentId, receipt)
    }
  }
  if (taskFacts.outcome === 'open' && mode === 'one-shot' && !openTurn && input.agentStatus !== 'running' && lastRunOutcome !== undefined) {
    taskFacts.outcome = lastRunOutcome === 'completed' ? 'delivered' : lastRunOutcome === 'cancelled' ? 'cancelled' : 'failed'
    taskFacts.evidence = evidence('turn/end', id, latestBoundary)
  }
  const reportedAt = parentResults.find(receipt => receipt.messageId === taskFacts.parentReceiptId && receipt.explicit)?.index
  if (input.parentAcceptance && parentEvents && reportedAt !== undefined && (taskFacts.outcome === 'delivered' || taskFacts.outcome === 'failed')) {
    const { revision, status } = input.parentAcceptance
    const index = parentEvents.findLastIndex(event => event.type === 'plugin:hypo-collab/task-snapshot' && object(event.data).revision === revision)
    if (index > reportedAt && (status === 'completed' || status === 'failed')) {
      acceptance.status = status === 'completed' ? 'accepted' : 'returned'
      if (status === 'completed') acceptance.acceptedRevision = revision
      acceptance.evidence = evidence('validated-parent-task-card', parentId, parentEvents[index])
    }
  }
  return { execution, taskFacts, acceptance }
}

/** Add a verified non-interactive wait without overriding execution or an explicit foreground wait. */
export function setIdleWait(node: CollabNode, reason: 'children' | 'dependency' | 'background', source: string): void {
  if (node.execution?.phase !== 'idle' || !node.taskFacts) return
  node.execution = { ...node.execution, phase: 'waiting', waitReason: reason, evidence: { source, sessionId: node.id } }
  node.state = factState(node.execution, node.taskFacts)
}
