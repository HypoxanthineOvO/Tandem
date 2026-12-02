/** Replayable activity evidence; live stream frames supplement the durable suffix. */
import { object, snippet, text, type ObservedEvent } from './util.ts'
import type { Position } from './authority.ts'
import type { CollabHealth } from './collab-snapshot.ts'
import { nativeOutcome } from './snapshot.ts'
export interface InspectionLimits { executorQuietMs: number; managerQuietMs: number; streamSilentMs: number; retryContinuousMs: number; recoveringMs: number }
export interface InspectionEvidence {
  lastActivity: number; lastAction: string; responsible: boolean; terminal: boolean
  requestSince?: number; lastOutput?: number
  /** Oldest tool/call still missing its tool/result; a synchronous tool keeps the node active however long it runs. */
  tool?: { name: string; at: number }
  externalTelemetry?: boolean
  external?: 'running' | 'settled' | 'unknown' | 'cleanup-failed'
  /** Verified current wait, never an unresolved continued question on its own. */
  waiting?: string
  retry?: { since: number; attempt: number; nextAt?: number; network: boolean }
}
export function foldInspection(events: readonly ObservedEvent[], createdAt: number, delegated = false, acceptedSettlementAt?: number): InspectionEvidence {
  const state: InspectionEvidence = { lastActivity: createdAt, lastAction: '任务已创建', responsible: false, terminal: false }
  let lastAssistant: ObservedEvent | undefined
  let settledBeforeTurn = false, freshWork = false, oneShot = delegated
  // Interactive waits are covered by the verified wait path, not by tool-running wording.
  const openTools = new Map<string, { name: string; at: number }>()
  const work = (at: number) => { if (acceptedSettlementAt === undefined || at > acceptedSettlementAt) freshWork = true }
  for (const event of events) {
    const d = object(event.data), at = event.time
    switch (event.type) {
      case 'subagent/descriptor': state.responsible = true; state.lastActivity = at; oneShot = d.mode === 'one-shot'; break
      case 'turn/start': settledBeforeTurn = (state.terminal || acceptedSettlementAt !== undefined && acceptedSettlementAt < at) && !freshWork; state.responsible = true; state.terminal = false; state.lastActivity = at; state.waiting = undefined; openTools.clear(); break
      case 'step/start': state.requestSince = at; state.lastOutput = at; break
      case 'request/context': case 'request/header': state.requestSince ??= at; break
      case 'tool/call': {
        lastAssistant = undefined
        state.requestSince = undefined; state.retry = undefined; state.lastActivity = at; state.lastAction = snippet('工具：' + String(d.name))
        if (String(d.name) !== 'ask_user_question') openTools.set(String(d.callId), { name: snippet(String(d.name)) ?? 'tool', at })
        if (d.name === 'send_message') {
          let args: Record<string, unknown> = {}
          try { args = object(JSON.parse(String(d.arguments))) } catch (_error) { work(at) }
          if (args.kind === 'question') work(at)
        } else work(at)
        break
      }
      case 'tool/result': {
        state.lastActivity = at
        const result = object(d.message), callId = String(result.toolCallId)
        openTools.delete(callId)
        break
      }
      case 'assistant/message': case 'assistant/attempt':
        state.requestSince = undefined; state.lastActivity = at
        if (event.type === 'assistant/message') { state.retry = undefined; lastAssistant = event }
        break
      case 'turn/end':
        state.requestSince = undefined; state.retry = undefined
        state.lastActivity = at
        openTools.clear()
        if (['aborted', 'error'].includes(String(object(d.reason).kind)) || oneShot && nativeOutcome(d.reason)) { state.terminal = true; state.responsible = false; freshWork = false }
        else if (settledBeforeTurn && !freshWork && (nativeOutcome(d.reason) === 'completed' || object(d.reason).kind === 'end_turn')) { state.terminal = true; state.responsible = false }
        break
      case 'llm/retry': {
        const failure = object(d.failure), code = String(failure.code ?? '')
        state.retry = { since: state.retry?.since ?? at, attempt: typeof d.retry === 'number' ? d.retry : 1, nextAt: at + (typeof d.delayMs === 'number' ? d.delayMs : 0), network: /TRANSPORT|NETWORK|STREAM_CLOSED|INCOMPLETE_STREAM|ECONN|EOF|HANDSHAKE|TIMEOUT/i.test(code) }
        state.requestSince = undefined
        break
      }
      case 'llm/retry-started': state.requestSince = at; state.lastOutput = at; break
      case 'plugin:vsp/recovery-state':
        if (typeof d.startedAt === 'number' && typeof d.totalRetries === 'number' && d.totalRetries > 0) state.retry = { since: d.startedAt, attempt: d.totalRetries, network: false }
        break
      case 'plugin:vsp/model-route':
        lastAssistant = undefined
        state.lastAction = '路线回执：' + String(d.reasonCode ?? '已更新'); break
      case 'plugin:hypo-collab/task-snapshot': {
        const status = object(d.fields).status
        if (status === 'in_progress' || status === 'blocked') state.responsible = true
        break
      }
      default: break // Other plugins' records do not count as work (especially inspection itself).
    }
  }
  if (lastAssistant) state.lastAction = snippet(text(object(lastAssistant.data).message)) || '模型输出'
  if (openTools.size) state.tool = openTools.values().next().value
  return state
}
/** Classify at exact deadlines; retries lasting strictly longer than budget are abnormal. */
export function classifyInspection(e: InspectionEvidence, kind: Position, now: number, limits: InspectionLimits): CollabHealth | undefined {
  if (e.external === 'cleanup-failed') return { state: 'abnormal', since: e.lastActivity, detail: '外部任务清理失败；进程静止状态未核验' }
  if (e.external === 'unknown') return { state: 'abnormal', since: e.lastActivity || now, detail: '外部状态未知/未载入，无法确认任务状态' }
  if (e.terminal || !e.responsible) return undefined
  if (e.external === 'running') return e.externalTelemetry && now - e.lastActivity >= limits.executorQuietMs
    ? { state: 'abnormal', since: e.lastActivity, detail: '外部任务已超过无活动阈值，未收到新的session/update' }
    : { state: 'working', since: e.lastActivity, detail: e.externalTelemetry ? '外部任务活动正常' : '活动遥测不可用' }
  if (e.retry && now - e.retry.since > limits.retryContinuousMs) return { state: 'abnormal', since: e.retry.since, detail: `连续重试已超过 ${Math.floor(limits.retryContinuousMs / 60000)} 分钟` }
  if (e.requestSince !== undefined && now - (e.lastOutput ?? e.requestSince) >= limits.streamSilentMs) return { state: 'abnormal', since: e.lastOutput ?? e.requestSince, detail: '请求持续无输出' }
  if (e.waiting) return { state: 'waiting', since: e.lastActivity, detail: e.waiting }
  // An unfinished synchronous tool is real work; silence never turns it into "no activity". Verified waits (users, parents, children) rank above it.
  if (e.tool !== undefined) return { state: 'working', since: e.tool.at, detail: `工具执行中：${e.tool.name}` }
  if (e.retry) return { state: e.retry.network ? 'network' : 'retrying', since: e.retry.since, detail: e.retry.network ? '网络异常，等待重试' : '等待重试', retry: { attempt: e.retry.attempt, ...(e.retry.nextAt === undefined ? {} : { nextAt: e.retry.nextAt }) } }
  const quiet = kind === 'manager' || kind === 'main' ? limits.managerQuietMs : limits.executorQuietMs
  if (e.requestSince === undefined && e.tool === undefined && now - e.lastActivity >= quiet) return { state: 'abnormal', since: e.lastActivity, detail: '没有进行中的请求、重试、等待或完成记录' }
  return { state: 'working', since: e.lastActivity }
}
