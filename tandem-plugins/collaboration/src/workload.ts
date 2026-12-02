/** Own-session workload counters and cached token-meter samples. No read path measures context. */
import { SessionLogOffset, type Session } from '@deepseek-ai/dsh-session'
import { object, type ObservedEvent } from './util.ts'

/** A frozen Host sample. Null means no observation, not a measured zero. */
export interface WorkloadV1 {
  readonly v: 1
  readonly scope: 'own-session'
  /** Inclusive Session event seq; for ACP this is the parent receipt seq. */
  readonly asOfSeq: number | null
  readonly asOfMs: number | null
  readonly steps: number | null
  readonly context: Readonly<{ usedTokens: number; windowTokens?: number; basis: 'usage-anchored-estimate' | 'estimate' }> | null
  readonly compactions: number | null
  readonly elapsedMs: number | null
  readonly elapsedKind: 'active-turn-wall' | 'task-wall' | null
  readonly freshness: 'fresh' | 'stale' | 'unknown'
  /** ACP only: tool calls the external agent reported. Not a native step count. */
  readonly toolCalls?: number
  /** ACP only: token totals the agent reported for its completed prompts. */
  readonly tokens?: Readonly<{ input: number; output: number; total: number }>
}

/** Scalar part of an already measured token-meter result. `logRevision` is the exclusive offset. */
export interface WorkloadMeasurement {
  readonly logRevision: number
  readonly totalTokens: number
  readonly baseline: { readonly kind: 'usage' | 'estimated' | 'none' }
}

type WorkloadEvent = ObservedEvent & { sourceEventSeqs?: readonly number[]; surfaceOp?: string | { op: string } }
const schema = { v: 1, scope: 'own-session' } as const
const unknownSample: WorkloadV1 = Object.freeze({ ...schema, asOfSeq: null, asOfMs: null, steps: null, context: null, compactions: null, elapsedMs: null, elapsedKind: null, freshness: 'unknown' })
const contextIntervalMs = 5_000

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** @param sample - latest observation, if available. @returns the same values marked stale, or an unknown sample. */
export function staleWorkload(sample?: WorkloadV1): WorkloadV1 {
  return !sample ? unknownSample : sample.freshness === 'fresh' ? Object.freeze({ ...sample, freshness: 'stale' }) : sample
}

/**
 * @param receipt - latest parent-owned external receipt with the totals folded from its runs, if known.
 * @returns ACP workload without fabricated native telemetry: wall time of ended runs, reported tool calls and context.
 */
export function externalWorkload(receipt?: { seq?: number; at: number; elapsedMs: number | null; toolCalls?: number; context?: { usedTokens: number; windowTokens?: number }; tokens?: { input: number; output: number; total: number } }): WorkloadV1 {
  if (!receipt || !count(receipt.at)) return unknownSample
  const { seq, at, elapsedMs, toolCalls, context, tokens } = receipt
  const known = elapsedMs !== null || (toolCalls ?? 0) > 0 || context !== undefined || tokens !== undefined
  return Object.freeze({ ...unknownSample, asOfSeq: seq ?? null, asOfMs: at,
    elapsedMs, elapsedKind: elapsedMs === null ? null : 'task-wall',
    ...(context ? { context: Object.freeze({ ...context, basis: 'estimate' as const }) } : {}),
    ...(toolCalls !== undefined && toolCalls > 0 ? { toolCalls } : {}),
    ...(tokens ? { tokens: Object.freeze({ ...tokens }) } : {}),
    freshness: known ? 'fresh' : 'unknown' })
}

/** @param type - committed event discriminator. @returns whether the workload sample may advance. */
export function isWorkloadMilestone(type: string): boolean {
  return type === 'turn/start' || type === 'turn/end' || type === 'step/end' || type === 'request/context'
    || type === 'request/header' || type === 'compaction/end'
}

/** Incremental fold over one Session's own suffix. Inputs arrive in accepted log order. */
export class WorkloadFold {
  private asOfSeq: number | null = null
  private steps = 0
  private readonly closedSteps = new Set<string>()
  private openStep?: { turn: number; step: number }
  private openTurn?: { turn: number; at: number; retryOf?: { turn: number; step: number } }
  private spentMs = 0
  private sawTurn = false
  private elapsedIncomplete = false
  private reservedSummary?: { id: string; seq: number; replaced: boolean }
  private readonly compacted = new Set<string>()
  private pressure: WorkloadV1['context'] = null
  private route?: { provider: string; model: string }
  private window?: { provider: string; model: string; tokens?: number }

  /** Resume retains counters but cannot date the end of an open turn from an earlier lifecycle. */
  crossRestoreBoundary(): void {
    if (this.openTurn) this.elapsedIncomplete = true
    this.reservedSummary = undefined
  }

  /** @param event - one own event, after the inherited prefix. */
  consume(event: WorkloadEvent): void {
    if (event.seq !== undefined) {
      if (this.asOfSeq !== null && event.seq <= this.asOfSeq) return
      this.asOfSeq = event.seq
    }
    const data = object(event.data)
    switch (event.type) {
      case 'turn/start': {
        if (!count(event.time) || !count(data.turn)) break
        if (this.openTurn) this.elapsedIncomplete = true
        const { turn, step } = object(data.retryOf)
        this.openTurn = { turn: data.turn, at: event.time, ...(count(turn) && count(step) ? { retryOf: { turn, step } } : {}) }
        this.openStep = undefined
        this.sawTurn = true
        break
      }
      case 'step/start':
        if (count(data.turn) && count(data.step)) this.openStep = { turn: data.turn, step: data.step }
        break
      case 'step/end': {
        if (this.openStep && this.openStep.turn === data.turn && this.openStep.step === data.step) {
          const { turn, step } = this.openStep
          const logical = step === 1 && this.openTurn?.turn === turn ? this.openTurn.retryOf : undefined
          const key = logical ? `${logical.turn}:${logical.step}` : `${turn}:${step}`
          if (!this.closedSteps.has(key)) {
            this.closedSteps.add(key)
            this.steps++
          }
          this.openStep = undefined
        }
        break
      }
      case 'turn/end':
        if (this.openTurn?.turn === data.turn && this.openTurn) {
          if (count(event.time) && event.time >= this.openTurn.at && object(data.reason).kind !== 'interrupted') this.spentMs += event.time - this.openTurn.at
          else this.elapsedIncomplete = true
          this.openTurn = undefined
          this.openStep = undefined
        }
        break
      case 'session/end-seed':
        this.crossRestoreBoundary()
        break
      case 'request/header':
        this.setRoute(object(object(data.header).config))
        break
      case 'request/context': {
        if (typeof data.provider !== 'string' || typeof data.model !== 'string') break
        const tokens = count(data.contextWindow) && data.contextWindow > 0 ? data.contextWindow : undefined
        if (this.window?.provider !== data.provider || this.window.model !== data.model || this.window.tokens !== tokens) this.pressure = null
        this.window = { provider: data.provider, model: data.model, tokens }
        this.setRoute(data)
        break
      }
      case 'compaction/summary':
        this.reservedSummary = typeof data.compactionId === 'string' && event.seq !== undefined
          ? { id: data.compactionId, seq: event.seq, replaced: false } : undefined
        break
      case 'user/message':
        if (typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
          this.pressure = null
          if (this.reservedSummary && event.sourceEventSeqs?.includes(this.reservedSummary.seq)) this.reservedSummary.replaced = true
        }
        break
      case 'compaction/end': {
        const candidate = this.reservedSummary
        if (candidate && data.compactionId === candidate.id) {
          if (data.error === undefined && candidate.replaced) this.compacted.add(candidate.id)
          this.reservedSummary = undefined
        }
        break
      }
    }
  }

  private setRoute(data: Record<string, unknown>) {
    if (typeof data.provider !== 'string' || typeof data.model !== 'string') return
    if (this.route?.provider !== data.provider || this.route.model !== data.model) this.pressure = null
    this.route = { provider: data.provider, model: data.model }
  }

  /** @param measurement - meter output through the current log. @param effective - route and window recorded on the Session, including inherited context. */
  recordContext(measurement: WorkloadMeasurement, effective?: { provider: string; model: string; contextWindow?: number }): void {
    if (measurement.baseline.kind === 'none' || !count(measurement.totalTokens)) {
      this.pressure = null
      return
    }
    const window = this.window?.provider === this.route?.provider && this.window?.model === this.route?.model
      ? this.window?.tokens : undefined
    const windowTokens = effective && count(effective.contextWindow) && effective.contextWindow > 0 ? effective.contextWindow : window
    this.pressure = Object.freeze({ usedTokens: measurement.totalTokens, ...(windowTokens === undefined ? {} : { windowTokens }),
      basis: measurement.baseline.kind === 'usage' ? 'usage-anchored-estimate' : 'estimate' })
  }

  /** @param at - Host time at publication, not at rendering. @returns immutable metrics through the last consumed event. */
  sample(at: number): WorkloadV1 {
    const elapsedMs = this.elapsedIncomplete || !this.sawTurn ? null
      : this.spentMs + (this.openTurn ? Math.max(0, at - this.openTurn.at) : 0)
    return Object.freeze({ ...schema, asOfSeq: this.asOfSeq, asOfMs: at, steps: this.steps, context: this.pressure,
      compactions: this.compacted.size, elapsedMs, elapsedKind: 'active-turn-wall', freshness: this.elapsedIncomplete ? 'stale' : 'fresh' })
  }
}

interface ResidentFold {
  fold: WorkloadFold
  next: number
  sample?: WorkloadV1
  lastMeasuredAt?: number
  lastMeasuredRevision?: number
}

/** One Host's resident folds and bounded in-process cache of completed observations. */
export class WorkloadStore {
  private readonly folds = new WeakMap<Session, ResidentFold>()
  private readonly recent = new Map<string, { createdAt: number; sample: WorkloadV1 }>()

  constructor(private readonly now: () => number, private readonly coldCapacity: number) {}

  private consume(session: Session): ResidentFold {
    let state = this.folds.get(session)
    if (!state) {
      state = { fold: new WorkloadFold(), next: session.inheritedEventCount }
      this.folds.set(session, state)
    }
    // Reuse the resident suffix already in memory. This path is reachable from Host events only.
    for (const event of session.snapshotEvents(SessionLogOffset(state.next))) {
      if (event.seq === Number(session.firstLiveSeq) && event.seq > session.inheritedEventCount) state.fold.crossRestoreBoundary()
      state.fold.consume(event)
    }
    state.next = session.seq
    if (state.next === session.firstLiveSeq) state.fold.crossRestoreBoundary()
    return state
  }

  private publish(session: Session, state: ResidentFold, at: number) {
    const next = state.fold.sample(at)
    state.sample = next
    const id = session.id
    this.recent.delete(id)
    this.recent.set(id, { createdAt: session.header.createdAt, sample: next })
    const oldest = this.recent.keys().next()
    if (this.recent.size > this.coldCapacity && !oldest.done) this.recent.delete(oldest.value)
  }

  /** @param session - resident owner. @param measure - optional existing Host meter invoked at eligible milestones only. */
  observe(session: Session, measure?: () => WorkloadMeasurement | undefined): void {
    const previous = this.folds.get(session)
    const changed = previous?.next !== session.seq
    if (!changed && !measure) return
    const state = this.consume(session), at = this.now()
    const due = measure && state.lastMeasuredRevision !== session.seq && (state.lastMeasuredAt === undefined || at - state.lastMeasuredAt >= contextIntervalMs)
    if (due) {
      state.lastMeasuredAt = at
      const measurement = measure()
      if (measurement?.logRevision === session.seq) this.acceptContext(session, state, measurement, at)
    }
    if (changed || due) this.publish(session, state, at)
  }

  /** @param session - resident owner. @param measurement - result already measured at this exact revision. @returns true if published. */
  recordContext(session: Session, measurement: WorkloadMeasurement): boolean {
    if (measurement.logRevision !== session.seq) return false
    const previous = this.folds.get(session)
    if (previous?.lastMeasuredRevision === measurement.logRevision) return false
    const state = this.consume(session), at = this.now()
    this.acceptContext(session, state, measurement, at)
    this.publish(session, state, at)
    return true
  }

  private acceptContext(session: Session, state: ResidentFold, measurement: WorkloadMeasurement, at: number) {
    const header = session.requestHeader()?.config, request = session.requestContext()
    const effective = header && request && request.provider === header.provider && request.model === header.model ? request : undefined
    state.fold.recordContext(measurement, effective)
    state.lastMeasuredAt = at
    state.lastMeasuredRevision = measurement.logRevision
  }

  /** @param session - resident owner. Seed once from the already loaded own suffix. */
  attach(session: Session): void { if (!this.folds.has(session)) this.observe(session) }

  /** @param session - resident owner. @returns the exact published sample, or unknown before observation. */
  readResident(session: Session): WorkloadV1 { return this.folds.get(session)?.sample ?? unknownSample }

  /** @param id - already authorized node. @param createdAt - verified Session incarnation. @returns a stale in-process sample or unknown. */
  readCold(id: string, createdAt: number | undefined): WorkloadV1 {
    const cached = this.recent.get(id)
    return staleWorkload(cached && cached.createdAt === createdAt ? cached.sample : undefined)
  }

  /** Forget cold samples when the owning Host closes. */
  clear(): void { this.recent.clear() }
}

function tokens(amount: number): string {
  const unit = amount >= 1_000_000 ? ['M', 1_000_000] as const : amount >= 1_000 ? ['K', 1_000] as const : undefined
  return unit ? `${unit[0] === 'K' ? Math.round(amount / unit[1]) : Math.round(amount / unit[1] * 10) / 10}${unit[0]}` : String(amount)
}

/**
 * @param sample - frozen workload. @param locale - label language.
 * @returns a one-line label with only the measured values; empty when nothing was measured.
 * A cold sample is the last value this Host observed; a settled Session does not change it, so no age is shown.
 */
export function formatWorkload(sample: WorkloadV1, locale: 'zh' | 'en' = 'zh'): string {
  const zh = locale === 'zh'
  const context = sample.context && `${tokens(sample.context.usedTokens)}${sample.context.windowTokens === undefined ? '' : `/${tokens(sample.context.windowTokens)}`}`
  const totalSeconds = Math.floor((sample.elapsedMs ?? 0) / 1000)
  const seconds = totalSeconds % 60, minutes = Math.floor(totalSeconds / 60) % 60, hours = Math.floor(totalSeconds / 3600)
  const duration = zh ? (hours ? `${hours}小时${minutes ? `${minutes}分` : ''}` : minutes ? `${minutes}分${seconds ? `${seconds}秒` : ''}` : `${seconds}秒`)
    : (hours ? `${hours}h${minutes ? ` ${minutes}m` : ''}` : minutes ? `${minutes}m${seconds ? ` ${seconds}s` : ''}` : `${seconds}s`)
  const task = sample.elapsedKind === 'task-wall'
  const parts = zh ? [
    sample.steps ? `${sample.steps} 步` : '',
    sample.toolCalls ? `工具调用 ${sample.toolCalls} 次` : '',
    sample.tokens ? `Token ${tokens(sample.tokens.total)}` : '',
    context ? `上下文约 ${context}` : '',
    sample.compactions ? `压缩 ${sample.compactions} 次` : '',
    sample.elapsedMs !== null ? `${task ? '用时' : '回合内'} ${duration}` : '',
  ] : [
    sample.steps ? `${sample.steps} ${sample.steps === 1 ? 'step' : 'steps'}` : '',
    sample.toolCalls ? `${sample.toolCalls} tool ${sample.toolCalls === 1 ? 'call' : 'calls'}` : '',
    sample.tokens ? `${tokens(sample.tokens.total)} tokens` : '',
    context ? `Context ≈ ${context}` : '',
    sample.compactions ? `${sample.compactions} ${sample.compactions === 1 ? 'compaction' : 'compactions'}` : '',
    sample.elapsedMs !== null ? `${task ? 'Time' : 'In turns'} ${duration}` : '',
  ]
  return parts.filter(Boolean).join(' · ')
}

/** @param workload - the Host sample. @returns additive wire fields for clients without a shared source import. */
export function workloadFields(workload: WorkloadV1) {
  const zh = formatWorkload(workload)
  return { workload: workload.asOfMs === null ? undefined : workload, workloadText: zh ? { zh, en: formatWorkload(workload, 'en') } : undefined }
}
