/** External identities have no local Session: read only their catalog-authorized parent's own log. */
import { isExternalTurnEventType } from '@deepseek-ai/dsh-subagent'
import { externalReadonlyTask } from './external-readonly.ts'
import type { CollabNode } from './collab-snapshot.ts'
import type { AgentRoute } from './agent-runtime.ts'
import type { InspectionEvidence } from './inspection-fold.ts'
import { runOutcome } from './task-facts.ts'
import { object, type ObservedEvent } from './util.ts'
import { externalWorkload, workloadFields } from './workload.ts'

export interface ExternalIdentity { id: string; parentId: string; label?: string }
function safe(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) }
function route(value: unknown, provider: string | undefined): AgentRoute | undefined {
  const d = object(value)
  return provider && safe(d.model) && (d.effort === undefined || safe(d.effort))
    ? { provider, model: d.model, ...(safe(d.effort) ? { reasoningEffort: d.effort } : {}) } : undefined
}
/** Read only fixed permission labels from persisted external data. */
function deniedPermissions(value: unknown): NonNullable<CollabNode['external']>['permissionDenied'] {
  const d = object(value), kinds = ['read','search','edit','delete','move','execute','think','fetch','switch_mode','other','unknown']
  if (!Number.isSafeInteger(d.count) || (d.count as number) <= 0 || !['reject','read-only','allow'].includes(String(d.policy)) || !Array.isArray(d.kinds) || d.kinds.length === 0 || d.kinds.length > kinds.length || !d.kinds.every(k => typeof k === 'string' && kinds.includes(k))) return undefined
  return { count: d.count as number, kinds: [...new Set(d.kinds as string[])], policy: d.policy as 'reject' | 'read-only' | 'allow' }
}
export type ExternalStatusReasonCode =
  | 'pending-reconciliation'
  | 'cleanup-failed'
  | 'permission-denied'
  | 'telemetry-unavailable'
  | 'idle-continuable'
  | 'external-unknown'

export function externalStatusReason(input: {
  pending?: boolean
  cleanupFailed?: boolean
  denied?: NonNullable<CollabNode['external']>['permissionDenied']
  state: CollabNode['state']
  hasTelemetry: boolean
}): ExternalStatusReasonCode | undefined {
  if (input.pending) return 'pending-reconciliation'
  if (input.cleanupFailed) return 'cleanup-failed'
  if (input.denied) return 'permission-denied'
  if (input.state === 'running' && !input.hasTelemetry) return 'telemetry-unavailable'
  if (input.state === 'idle') return 'idle-continuable'
  if (input.state === 'unknown') return 'external-unknown'
  return undefined
}

export function formatExternalStatusReason(
  code: ExternalStatusReasonCode | undefined,
  locale: 'zh' | 'en' = 'zh',
  denied?: NonNullable<CollabNode['external']>['permissionDenied'],
): string | undefined {
  switch (code) {
    case 'pending-reconciliation':
      return locale === 'en'
        ? 'Possibly interrupted; awaiting reconciliation on root open'
        : '可能已中断，待根会话打开后对账；续聊暂不可用'
    case 'cleanup-failed':
      return locale === 'en'
        ? 'Cleanup failed; process quiescence unverified'
        : '清理失败；进程静止状态未核验'
    case 'permission-denied': {
      const count = denied?.count ?? 0
      const kinds = (denied?.kinds ?? []).join('/')
      const policy = denied?.policy ?? 'reject'
      return locale === 'en'
        ? `Permission denied (${count}×; ${kinds}; policy ${policy}); task incomplete`
        : `权限被拒绝（${count} 次；${kinds}；策略 ${policy}）；未完成任务`
    }
    case 'telemetry-unavailable':
      return locale === 'en'
        ? 'Running; activity telemetry unavailable'
        : '运行中；活动遥测不可用'
    case 'idle-continuable':
      return locale === 'en' ? 'Idle · continuable' : '空闲 · 可继续'
    case 'external-unknown':
      return locale === 'en' ? 'External status unknown / not loaded' : '外部状态未知/未载入'
    default:
      return undefined
  }
}

/** Log order wins, including a newer record whose status cannot be confirmed. Never substitute catalog liveness. */
export function externalNode(row: ExternalIdentity, events: readonly ObservedEvent[] | undefined, viewer: string, lifecycle?: { rootOnline?: boolean; processStartedAt?: number; locale?: 'zh' | 'en' }): CollabNode {
  const records: ObservedEvent[] = []
  let previous: ReturnType<typeof object> = {}
  // Each run starts at a fresh `running` receipt and ends at its first terminal receipt; ended runs add wall time and tool calls.
  let start: number | undefined, runTools = 0, endedMs = 0, endedRuns = 0, toolCalls = 0, open = false
  let runTokens: { input: number; output: number; total: number } | undefined, tokens: { input: number; output: number; total: number } | undefined
  const addTokens = () => { if (runTokens) tokens = { input: (tokens?.input ?? 0) + runTokens.input, output: (tokens?.output ?? 0) + runTokens.output, total: (tokens?.total ?? 0) + runTokens.total }; runTokens = undefined }
  const observe = (data: Record<string, unknown>, fresh: boolean) => {
    const at = typeof data.at === 'number' && Number.isFinite(data.at) ? data.at : undefined
    const tools = object(object(data.activity ?? data).updateCounts).tool_call
    if (fresh) { toolCalls += runTools; runTools = 0; addTokens(); start = at; open = true }
    const reported = object(object(data.activity ?? data).tokens), counts = [reported.input, reported.output, reported.total]
    if (counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) runTokens = { input: reported.input as number, output: reported.output as number, total: reported.total as number }
    else if (data.status === 'running' && !open && endedRuns === 0 && runTools === 0) { start = at; open = true }
    // Counters are cumulative within a run, including its late settlement receipt.
    if (typeof tools === 'number' && Number.isSafeInteger(tools) && tools > runTools) runTools = tools
    if (open && data.status !== 'running' && runOutcome(data.status) !== undefined) {
      if (start !== undefined && at !== undefined && at >= start) { endedMs += at - start; endedRuns++ }
      open = false
    }
  }
  for (const event of events ?? []) {
    const data = object(event.data), descriptor = object(data.descriptor)
    if (event.type === 'plugin:vsp/external-task' && data.childId === row.id) { previous = data; records.push(event); observe(data, false) }
    else if (isExternalTurnEventType(event.type) && descriptor.childId === row.id) {
      const result = object(data.result)
      const fresh = data.status === 'running' && data.activity === undefined
      observe(data, fresh)
      const { actual: _actual, evidence: _evidence, permissionDenied: _permissionDenied, ...staticReceipt } = object(previous.modelReceipt)
      const modelReceipt = result.modelReceipt ?? (fresh ? staticReceipt : previous.modelReceipt)
      previous = { ...previous, ...object(descriptor.selection), provider: descriptor.provider, at: data.at, status: data.status,
        modelReceipt, cleanup: fresh ? undefined : result.cleanup ?? previous.cleanup, ...(fresh ? { lastActivityAt: undefined, updateCounts: undefined } : {}), ...object(data.activity), continuation: descriptor.continuation, remoteSessionId: descriptor.remoteSessionId }
      records.push({ ...event, data: previous })
    }
  }
  const latest = records.at(-1), d = object(latest?.data), receipt = object(d.modelReceipt)
  const readonlyTask = externalReadonlyTask(events ?? [], row.id) ?? receipt.readonly === 'instruction-only'
  const provider = safe(d.provider) ? d.provider : safe(d.backend) ? d.backend : undefined
  const cleanupFailed = object(d.cleanup).status === 'failed'
  const denied = deniedPermissions(receipt.permissionDenied)
  const status = cleanupFailed || denied && d.status !== 'running' ? 'error' : d.status
  // A remote session with a saved continuation is resumable: its prompt end_turn is an ordinary turn end (idle-continuable), not task completion.
  const continuable = (safe(receipt.remoteSessionId) && receipt.continuation !== undefined) || (safe(d.remoteSessionId) && d.continuation !== undefined)
  const observedState = status === 'running' ? 'running' : status === 'completed' ? continuable ? 'idle' : 'done' : ['error','failed'].includes(String(status)) ? 'error' : ['aborted','cancelled'].includes(String(status)) ? 'cancelled' : 'unknown'
  const at = typeof d.at === 'number' && Number.isFinite(d.at) ? d.at : latest?.time ?? 0
  const pending = observedState === 'running' && lifecycle?.rootOnline === false && lifecycle.processStartedAt !== undefined && at < lifecycle.processStartedAt
  const state = pending ? 'unknown' : observedState
  const startedAt = records[0]?.time ?? at
  const assigned = route(d, provider), configuredData = object(receipt.configured), actualData = object(receipt.actual)
  const configured = safe(configuredData.source) && safe(configuredData.confirmedAt) ? route(configuredData, provider) : undefined
  const actual = safe(actualData.source) && safe(actualData.observedAt) ? route(actualData, provider) : undefined
  const lastActivityAt = typeof d.lastActivityAt === 'number' && Number.isFinite(d.lastActivityAt) && d.lastActivityAt >= 0 && d.lastActivityAt <= at ? d.lastActivityAt : undefined
  const updateCounts = Object.fromEntries(Object.entries(object(d.updateCounts)).filter(([kind, count]) => safe(kind) && Number.isSafeInteger(count) && (count as number) >= 0)) as Record<string, number>
  const locale = lifecycle?.locale ?? 'zh'
  const reasonCode = externalStatusReason({ pending, cleanupFailed, denied, state, hasTelemetry: lastActivityAt !== undefined })
  const stateDetail = formatExternalStatusReason(reasonCode, locale, denied)
  const actionDetail = reasonCode === 'telemetry-unavailable' ? undefined : stateDetail
  const evidence = { source: latest?.type ?? 'external-receipt-unavailable', sessionId: row.parentId, ...(latest?.seq === undefined ? {} : { seq: latest.seq }) }
  const lastRunOutcome = runOutcome(status)
  addTokens()
  const usage = object(d.usage), used = usage.usedTokens, window = usage.windowTokens
  const context = typeof used === 'number' && Number.isSafeInteger(used) && used >= 0
    ? { usedTokens: used, ...(typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? { windowTokens: window } : {}) } : undefined
  const workload = externalWorkload(latest ? { seq: latest.seq, at, elapsedMs: endedRuns > 0 ? endedMs : null,
    toolCalls: toolCalls + runTools, ...(context ? { context } : {}), ...(tokens ? { tokens } : {}) } : undefined)
  return { ...workloadFields(workload), execution: { phase: state === 'running' || state === 'unknown' ? state : 'idle', ...(lastRunOutcome ? { lastRunOutcome } : {}), evidence },
    taskFacts: { attemptId: row.id, outcome: state === 'done' ? 'delivered' : state === 'error' ? 'failed' : state === 'cancelled' ? 'cancelled' : 'open', evidence },
    acceptance: { status: state === 'unknown' ? 'unknown' : 'pending', evidence: { source: 'no-acceptance-receipt', sessionId: row.parentId } },
    freshness: { status: state === 'unknown' ? 'partial' : 'fresh', snapshotRevision: latest?.seq ?? records.length, observedAt: at, ...(state === 'unknown' ? { reasonCode: pending ? 'pending-reconciliation' : 'external-receipt-unavailable' } : {}) },
    id: row.id, parentId: row.parentId, kind: 'worker', label: row.label ?? (safe(d.name) ? d.name : row.id), state,
    backend: { kind: 'external', agent: provider ?? 'external' }, ...(safe(d.role) ? { role: { id: d.role, label: d.role } } : {}),
    external: { ...(denied ? { permissionDenied: denied } : {}), ...(receipt.sandbox === 'not-guaranteed' ? { sandbox: 'not-guaranteed' as const } : {}), ...(pending ? { pendingReconciliation: true } : {}), ...(readonlyTask ? { readonly: 'instruction-only' } : {}), ...(lastActivityAt === undefined ? {} : { lastActivityAt, updateCounts }), status: pending ? 'pending-reconciliation' : state === 'unknown' ? 'unknown' : String(status), actualVerified: !!actual, ...(cleanupFailed ? { cleanup: { status: 'failed', quiescence: 'unverified' } } : {}) },
    runtime: { sessionId: row.id, history: [], ...(assigned ? { assigned } : {}), ...(configured ? { configured } : {}), ...(actual ? { actual } : {}) },
    activity: [], ...(latest ? { lastAction: { at, kind: 'state', text: actionDetail ?? (locale === 'en' ? `External task: ${String(status)}` : `外部任务：${String(status)}`) } } : {}),
    ...(stateDetail ? { stateDetail } : {}), ...(state === 'unknown' ? { partial: [pending ? 'external-pending-reconciliation' : events === undefined ? 'external parent log unavailable' : 'external status receipt unavailable or invalid'] } : {}),
    capabilities: { open: false, send: state !== 'running' && state !== 'unknown' && !cleanupFailed && continuable, interrupt: row.parentId === viewer && state === 'running' }, startedAt,
    ...(['done','error','cancelled'].includes(state) ? { endedAt: at } : {}) }
}
/** External backends do not expose native stream frames. Inspect verified backend activity, not absent local Agent frames. */
export function externalInspection(node: CollabNode): InspectionEvidence {
  if (node.external?.pendingReconciliation) return { lastActivity: node.lastAction?.at ?? node.startedAt, lastAction: '可能已中断，待根会话打开后对账', responsible: false, terminal: false, external: 'settled' }
  return { lastActivity: node.external?.lastActivityAt ?? node.lastAction?.at ?? node.startedAt,
    externalTelemetry: node.external?.lastActivityAt !== undefined, lastAction: node.lastAction?.text ?? '外部状态未载入',
    responsible: node.state === 'running' || node.state === 'unknown' || node.external?.cleanup?.status === 'failed',
    terminal: ['done','error','cancelled'].includes(node.state),
    external: node.external?.cleanup?.status === 'failed' ? 'cleanup-failed' : node.state === 'unknown' ? 'unknown' : node.state === 'running' ? 'running' : 'settled' }
}
