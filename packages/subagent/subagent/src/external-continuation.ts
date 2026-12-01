/** Parent-owned remote continuation state. No local child Session is created. */
import { z } from 'zod'
import { pluginRecordOf, type Session, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import type { ContentBlock, MessageSource } from '@deepseek-ai/dsh-llm'
import type { AttributionV1 } from './input-attribution.ts'
import type { BatchAttempt, BatchResult } from './batch-records.ts'
import type { ExternalModelSelection, SubagentActivity, SubagentResult } from './types.ts'

const descriptorSchema = z.object({
  childId: z.string().min(1), provider: z.string().min(1), cwd: z.string().min(1), label: z.string().optional(),
  instructions: z.string().optional(), readonlyTask: z.boolean().optional(),
  selection: z.object({ model: z.string(), effort: z.string().optional() }).optional(),
  remoteSessionId: z.string().min(1).optional(), continuation: z.object({ state: z.string().optional() }).optional(),
})
/** Credential-free inputs retained between process activations. */
export interface ExternalDescriptor {
  childId: string; provider: string; cwd: string; label?: string; selection?: ExternalModelSelection
  instructions?: string; readonlyTask?: boolean; remoteSessionId?: string; continuation?: { state?: string }
}
/** One durable external execution edge, including model-visible follow-up input. */
export interface ExternalTurnRecord {
  descriptor: ExternalDescriptor; at: number; status: 'running' | 'completed' | 'error' | 'cancelled'
  source?: MessageSource
  attributionV1?: AttributionV1
  input?: readonly ContentBlock[]
  result?: SubagentResult
  activity?: SubagentActivity
  settlement?: ExternalTurnSettlement
}

/** Frozen parent delivery for a terminal external turn. */
export interface ExternalTurnSettlement {
  readonly message: UserMessage
  readonly batch?: { readonly attempt: BatchAttempt; readonly result: BatchResult }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * A direct parent's external execution or settlement, including the state needed to reattach.
     * @param data - turn edge and provider continuation receipt.
     */
    'subagent/external-turn': ExternalTurnRecord
  }
}

/**
 * Recognize both turn discriminators in a parent log already admitted by Session storage.
 * @param type - event discriminator from the admitted log.
 * @returns whether the event carries an external turn; the caller still validates its payload.
 */
export function isExternalTurnEventType(type: string): type is 'subagent/external-turn' | 'plugin:subagent/external-turn' {
  return type === 'subagent/external-turn' || type === 'plugin:subagent/external-turn'
}

/**
 * Append a required remote turn edge to its real parent.
 * @param parent - direct parent's Session.
 * @param record - turn edge and provider continuation receipt.
 * @returns the frozen event appended to the parent log.
 */
export function recordExternalTurn(parent: Session, record: ExternalTurnRecord): SessionEvent<'subagent/external-turn'> {
  return parent.append('subagent/external-turn', record)
}

/** Extract a current event or the read-only historical representation. */
function turnData(event: SessionEvent): unknown {
  if (event.type === 'subagent/external-turn') return event.data
  const legacy = pluginRecordOf(event)
  return legacy?.type === 'plugin:subagent/external-turn' ? legacy.data : undefined
}
/** Read only valid durable reattachment inputs belonging to this external child. */
export function externalDescriptor(events: readonly SessionEvent[], childId: string): ExternalDescriptor | undefined {
  let latest: ExternalDescriptor | undefined
  for (const event of events) {
    const data = turnData(event)
    if (data === null || typeof data !== 'object') continue
    const value = descriptorSchema.safeParse(Reflect.get(data, 'descriptor'))
    if (value.success && value.data.childId === childId) {
      const d = value.data
      latest = { childId: d.childId, provider: d.provider, cwd: d.cwd,
        ...(d.instructions === undefined ? {} : { instructions: d.instructions }),
        ...(d.readonlyTask === undefined ? {} : { readonlyTask: d.readonlyTask }),
        ...(d.label === undefined ? {} : { label: d.label }), ...(d.remoteSessionId === undefined ? {} : { remoteSessionId: d.remoteSessionId }),
        ...(d.continuation === undefined ? {} : { continuation: d.continuation.state === undefined ? {} : { state: d.continuation.state } }),
        ...(d.selection === undefined ? {} : { selection: { model: d.selection.model, ...(d.selection.effort === undefined ? {} : { effort: d.selection.effort }) } }) }
    }
  }
  return latest
}

/** Coalesce running telemetry, preserve a trailing sample, and stop timers at settlement. */
export function externalActivityRecorder(intervalMs: number, publish: (activity: SubagentActivity) => void) {
  let latest: SubagentActivity | undefined, emittedAt: number | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const emit = (): void => { timer = undefined; if (!closed && latest !== undefined) { emittedAt = Date.now(); publish(latest) } }
  return {
    update(activity: SubagentActivity): void {
      if (closed) return
      latest = activity
      if (emittedAt === undefined || Date.now() - emittedAt >= intervalMs) { if (timer !== undefined) clearTimeout(timer); emit() }
      else if (timer === undefined) { timer = setTimeout(emit, intervalMs - (Date.now() - emittedAt)); timer.unref() }
    },
    finish(): SubagentActivity | undefined { closed = true; clearTimeout(timer); timer = undefined; return latest },
  }
}

/** Validate only the durable fields used to reconcile host restarts. */
export function externalTurnHeads(events: readonly SessionEvent[]) {
  const schema = z.object({ descriptor: descriptorSchema, at: z.number().finite(), status: z.enum(['running', 'completed', 'error', 'cancelled']) })
  return events.flatMap(event => {
    const parsed = schema.safeParse(turnData(event))
    return parsed.success ? [parsed.data] : []
  })
}

/** Read task-level access from this parent's history, preferring explicit facts over legacy role inference.
 * @param events Direct parent's own durable events.
 * @param childId External child to match.
 * @returns Task access, or undefined when no task-level evidence survives.
 */
export function externalReadonlyTask(events: readonly SessionEvent[], childId: string): boolean | undefined {
  const turn = z.object({ descriptor: descriptorSchema })
  const policy = z.object({ readonlyTask: z.boolean().optional() })
  const task = z.object({ childId: z.literal(childId), role: z.enum(['executor-light', 'executor', 'mentor', 'reviewer', 'consultant', 'writer', 'frontend', 'media', 'computer']) })
  let explicit: boolean | undefined, historical: boolean | undefined, role: boolean | undefined
  for (const event of events) {
    const data = turnData(event)
    if (data !== undefined) {
      const parsed = turn.safeParse(data)
      if (!parsed.success || parsed.data.descriptor.childId !== childId) continue
      const descriptor = parsed.data.descriptor
      explicit = descriptor.readonlyTask ?? explicit
      if (descriptor.continuation?.state !== undefined) {
        let value: unknown
        try { value = JSON.parse(descriptor.continuation.state) }
        catch (error: unknown) { continue /* Non-JSON provider state has no legacy ACP task fact. */ }
        const parsedPolicy = policy.safeParse(value)
        if (parsedPolicy.success) historical = parsedPolicy.data.readonlyTask ?? historical
      }
    } else {
      const record = pluginRecordOf(event)
      if (record?.type !== 'plugin:vsp/external-task') continue
      const parsed = task.safeParse(record.data)
      if (parsed.success) role = parsed.data.role === 'reviewer' || parsed.data.role === 'consultant'
    }
  }
  return explicit ?? historical ?? role
}

/** Reassert instruction-only access only when no task-level evidence survives. */
export function legacyReadonlyInstructions(events: readonly SessionEvent[], childId: string): string | undefined {
  const receipt = z.object({ readonly: z.literal('instruction-only') })
  const turn = z.object({ descriptor: z.object({ childId: z.literal(childId) }), result: z.object({ modelReceipt: receipt }) })
  const task = z.object({ childId: z.literal(childId), modelReceipt: receipt })
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (turn.safeParse(turnData(event)).success
      || record?.type === 'plugin:vsp/external-task' && task.safeParse(record.data).success) {
      return '本轮仍只做阅读和分析，请勿改动文件或环境。'
    }
  }
  return undefined
}
