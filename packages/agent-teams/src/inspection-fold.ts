/** Replayable activity evidence; live stream frames supplement the durable suffix. */
import { object, snippet, text, type ObservedEvent } from './util.ts'
import { decodeEvent } from './runtime.ts'
import type { Position } from './authority.ts'
import type { CollabHealth } from './collab-snapshot.ts'
import { nativeOutcome } from './snapshot.ts'
export interface InspectionLimits { executorQuietMs: number; managerQuietMs: number; streamSilentMs: number; retryContinuousMs: number; recoveringMs: number }
export interface InspectionEvidence {
  lastActivity: number; lastAction: string; responsible: boolean; terminal: boolean
  requestSince?: number; lastOutput?: number
  /** Verified current wait, never an unresolved continued question on its own. */
  waiting?: string
  retry?: { since: number; attempt: number; nextAt?: number; network: boolean }
}
export function foldInspection(events: readonly ObservedEvent[], createdAt: number, delegated = false, acceptedSettlementAt?: number): InspectionEvidence {
  const state: InspectionEvidence = { lastActivity: createdAt, lastAction: '任务已创建', responsible: false, terminal: false }
  let settledBeforeTurn = false, freshWork = false, taskStatus: unknown
  const pendingResults = new Set<string>()
  const work = (at: number) => { if (acceptedSettlementAt === undefined || at > acceptedSettlementAt) freshWork = true }
  for (const raw of events) {
    const event = decodeEvent(raw)
    const d = object(event.data), at = event.time
    switch (event.type) {
      case 'subagent/descriptor': state.responsible = true; state.lastActivity = at; break
      case 'turn/start': settledBeforeTurn = (state.terminal || acceptedSettlementAt !== undefined && acceptedSettlementAt < at) && !freshWork; state.responsible = true; state.terminal = false; state.lastActivity = at; state.waiting = undefined; break
      case 'step/start': state.requestSince = at; state.lastOutput = at; break
      case 'request/context': case 'request/header': state.requestSince ??= at; break
      case 'tool/call': {
        state.requestSince = undefined; state.retry = undefined; state.lastActivity = at; state.lastAction = snippet('工具：' + String(d.name))
        if (d.name === 'send_message') {
          let args: Record<string, unknown> = {}
          try { args = object(JSON.parse(String(d.arguments))) } catch (_error) { work(at) }
          if (args.kind === 'question') work(at)
          if (args.kind === 'result' && nativeOutcome(args.result_status ?? 'completed') || args.kind === 'report' && args.report_kind === 'completed') pendingResults.add(String(d.callId))
        } else work(at)
        break
      }
      case 'tool/result': {
        state.lastActivity = at
        const result = object(d.message), callId = String(result.toolCallId)
        if (pendingResults.delete(callId) && result.isError !== true) { state.terminal = true; state.responsible = false; freshWork = false }
        break
      }
      case 'assistant/message': case 'assistant/attempt':
        state.requestSince = undefined; state.lastActivity = at
        if (event.type === 'assistant/message') { state.retry = undefined; state.lastAction = snippet(text(d.message)) || '模型输出' }
        break
      case 'turn/end':
        state.requestSince = undefined; state.retry = undefined
        state.lastActivity = at
        if (['aborted', 'error'].includes(String(object(d.reason).kind)) || delegated && nativeOutcome(d.reason)) { state.terminal = true; state.responsible = false; freshWork = false }
        else if (settledBeforeTurn && !freshWork && (nativeOutcome(d.reason) === 'completed' || object(d.reason).kind === 'end_turn')) { state.terminal = true; state.responsible = false }
        break
      case 'llm/retry': {
        const failure = object(d.failure), code = String(failure.code ?? '')
        state.retry = { since: state.retry?.since ?? at, attempt: typeof d.retry === 'number' ? d.retry : 1, nextAt: at + (typeof d.delayMs === 'number' ? d.delayMs : 0), network: /TRANSPORT|NETWORK|STREAM_CLOSED|INCOMPLETE_STREAM|ECONN|EOF|HANDSHAKE|TIMEOUT/i.test(code) }
        state.requestSince = undefined
        break
      }
      case 'llm/retry-started': state.requestSince = at; state.lastOutput = at; break
      case 'plugin:agent-teams/recovery-state':
        if (typeof d.startedAt === 'number' && typeof d.totalRetries === 'number' && d.totalRetries > 0) state.retry = { since: d.startedAt, attempt: d.totalRetries, network: false }
        break
      case 'plugin:agent-teams/model-route':
        state.lastAction = '路线回执：' + String(d.reasonCode ?? '已更新'); break
      case 'plugin:agent-teams/task-snapshot': {
        const status = object(d.fields).status
        if (status === 'completed' || status === 'failed') { state.terminal = true; state.responsible = false; freshWork = false }
        else if (status === 'in_progress' || status === 'blocked') { state.responsible = true; if (taskStatus === 'completed' || taskStatus === 'failed') work(at) }
        taskStatus = status
        break
      }
      default: break // Other plugins' records do not count as work (especially inspection itself).
    }
  }
  return state
}
/** Classify at exact deadlines; retries lasting strictly longer than budget are abnormal. */
export function classifyInspection(e: InspectionEvidence, kind: Position, now: number, limits: InspectionLimits): CollabHealth | undefined {
  if (e.terminal || !e.responsible) return undefined
  if (e.retry && now - e.retry.since > limits.retryContinuousMs) return { state: 'abnormal', since: e.retry.since, detail: `连续重试已超过 ${Math.floor(limits.retryContinuousMs / 60000)} 分钟` }
  if (e.requestSince !== undefined && now - (e.lastOutput ?? e.requestSince) >= limits.streamSilentMs) return { state: 'abnormal', since: e.lastOutput ?? e.requestSince, detail: '请求持续无输出' }
  if (e.waiting) return { state: 'waiting', since: e.lastActivity, detail: e.waiting }
  if (e.retry) return { state: e.retry.network ? 'network' : 'retrying', since: e.retry.since, detail: e.retry.network ? '网络异常，等待重试' : '等待重试', retry: { attempt: e.retry.attempt, ...(e.retry.nextAt === undefined ? {} : { nextAt: e.retry.nextAt }) } }
  const quiet = kind === 'manager' || kind === 'main' ? limits.managerQuietMs : limits.executorQuietMs
  if (e.requestSince === undefined && now - e.lastActivity >= quiet) return { state: 'abnormal', since: e.lastActivity, detail: '没有进行中的请求、重试、等待或完成记录' }
  return { state: 'working', since: e.lastActivity }
}
