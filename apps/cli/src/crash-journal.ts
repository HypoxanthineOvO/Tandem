/** Profile-local index of in-flight turns, protected by the Host maintenance writer lease. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CrashRecoveryConfig, CrashTurn, MaintenanceGoalLease } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

const id = z.string().min(1).transform(value => value as SessionId)
const turn = z.object({ sessionId: id, turn: z.number().int().positive(), child: z.boolean(), goal: z.boolean() })
const row = z.object({ sessionId: id, result: z.enum(['claimed', 'resumed', 'settled', 'waiting-check', 'failed', 'continuable']), code: z.string().optional() })
const fields = { turns: z.array(turn), crashes: z.array(z.number().int().nonnegative()), report: z.array(row) }
const question = z.object({ sessionId: id, callId: z.string().min(1) })
const goalLease = z.object({ goalId: z.string().min(1), revision: z.number().int().positive(), wasArmed: z.literal(true),
  roundsStarted: z.number().int().nonnegative(), reservation: z.object({ messageId: z.string().min(1),
    round: z.number().int().positive(), phase: z.enum(['queued', 'claimed', 'admitted']) }).optional() }) as z.ZodType<MaintenanceGoalLease>
const v2 = z.object({ version: z.literal(2), ...fields, questions: z.array(question) })
const goals = z.array(z.object({ sessionId: id, lease: goalLease }))
const v3 = z.object({ version: z.literal(3), ...fields, questions: z.array(question), goals })
const edge = z.object({ childId: id, parentId: id, rootId: id, activationId: z.string().uuid() })
const schema = z.object({ version: z.literal(4), ...fields, questions: z.array(question), goals, native: z.array(edge) })
const readable = z.discriminatedUnion('version', [z.object({ version: z.literal(1), ...fields }), v2, v3, schema])
export type CrashReportRow = z.infer<typeof row>

export class CrashJournal {
  private data: z.infer<typeof schema> = { version: 4, turns: [], crashes: [], report: [], questions: [], goals: [], native: [] }
  private unusable = false
  private tail = Promise.resolve()
  private closing = false
  readonly candidates: readonly CrashTurn[]

  constructor(private readonly path: string) {
    try {
      const saved = readable.parse(JSON.parse(readFileSync(path, 'utf8')))
      this.data = saved.version === 4 ? saved : { ...saved, version: 4, questions: saved.version === 1 ? [] : saved.questions,
        goals: saved.version === 3 ? saved.goals : [], native: [] }
    } catch (error: unknown) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.unusable = true
    }
    const indexed = new Map<SessionId, CrashTurn>(this.data.turns.map(value => [value.sessionId, value]))
    for (const { sessionId } of this.data.questions) {
      if (!indexed.has(sessionId)) indexed.set(sessionId, { sessionId, turn: 0, child: false, goal: false })
    }
    for (const { sessionId, lease } of this.data.goals) {
      const base = indexed.get(sessionId) ?? { sessionId, turn: 0, child: false, goal: true }
      indexed.set(sessionId, { ...base, goalLease: lease })
    }
    for (const { childId, parentId, rootId, activationId } of this.data.native) {
      const child = indexed.get(childId) ?? { sessionId: childId, turn: 0, child: true, goal: false }
      indexed.set(childId, { ...child, child: true, rootId, parentId })
      const parent = indexed.get(parentId) ?? { sessionId: parentId, turn: 0, child: parentId !== rootId, goal: false }
      indexed.set(parentId, { ...parent, rootId, nativeParent: true,
        nativeDependencies: [...parent.nativeDependencies ?? [], activationId] })
    }
    this.candidates = [...indexed.values()]
  }

  get available(): boolean { return !this.unusable }
  get report(): readonly CrashReportRow[] { return this.data.report }

  private write(update: (current: typeof this.data) => typeof this.data | undefined): Promise<void> {
    if (this.unusable || this.closing) return Promise.resolve()
    this.tail = this.tail.then(async () => {
      if (this.unusable) return
      try {
        const data = update(this.data)
        if (data === undefined) return
        const temp = `${this.path}.${randomUUID()}.tmp`
        const file = await open(temp, 'wx', 0o600)
        try { await file.writeFile(`${JSON.stringify(data)}\n`); await file.sync() } finally { await file.close() }
        await rename(temp, this.path)
        const dir = await open(dirname(this.path), 'r')
        try { await dir.sync() } finally { await dir.close() }
        this.data = data
      } catch (error: unknown) {
        this.unusable = true
        process.stderr.write(`dsh: crash/journal-io (${error instanceof Error ? error.name : 'unknown'}); restart recovery disabled.\n`)
      }
    })
    return this.tail
  }

  /** Wait for admitted updates before releasing the profile writer lease. */
  close(): Promise<void> {
    this.closing = true
    return this.tail
  }

  /** Wait for updates already queued by synchronous Goal state observers. */
  flush(): Promise<void> { return this.tail }

  /** Count an unclean restart and reset the projected rows before attempting any wake. */
  async start(config: CrashRecoveryConfig, now: number): Promise<boolean> {
    let count = config.maxCrashes
    await this.write(data => {
      const crashes = data.crashes.filter(time => time >= now - config.windowMs && time <= now)
      count = crashes.push(now)
      return { ...data, crashes, report: [] }
    })
    return this.available && count < config.maxCrashes
  }

  trackNative(value: z.infer<typeof edge>, active: boolean): Promise<void> {
    return this.write(data => {
      const others = data.native.filter(item => item.activationId !== value.activationId)
      if (!active && others.length === data.native.length) return
      return { ...data, native: active ? [...others, value] : others }
    })
  }

  trackGoal(sessionId: SessionId, lease: MaintenanceGoalLease | undefined): Promise<void> {
    return this.write(data => {
      const existing = data.goals.find(row => row.sessionId === sessionId)
      if (JSON.stringify(existing?.lease) === JSON.stringify(lease)) return
      const others = data.goals.filter(row => row.sessionId !== sessionId)
      return { ...data, goals: lease === undefined ? others : [...others, { sessionId, lease }] }
    })
  }

  trackQuestion(sessionId: SessionId, callId: string, pending: boolean): Promise<void> {
    return this.write(data => {
      const exists = data.questions.some(row => row.sessionId === sessionId && row.callId === callId)
      if (exists === pending) return
      return { ...data, questions: pending ? [...data.questions, { sessionId, callId }]
        : data.questions.filter(row => row.sessionId !== sessionId || row.callId !== callId) }
    })
  }

  clearQuestions(sessionId: SessionId): Promise<void> {
    return this.write(data => data.questions.some(row => row.sessionId === sessionId)
      ? { ...data, questions: data.questions.filter(row => row.sessionId !== sessionId) } : undefined)
  }

  async begin(turn: CrashTurn): Promise<(settled: boolean) => Promise<void>> {
    await this.write(data => ({ ...data, turns: [...data.turns.filter(item => item.sessionId !== turn.sessionId), turn] }))
    return async (settled) => { if (settled) await this.clear(turn) }
  }

  clear(turn: CrashTurn): Promise<void> {
    return this.write(data => ({ ...data, turns: data.turns.filter(item => item.sessionId !== turn.sessionId || item.turn !== turn.turn) }))
  }

  record(entry: CrashReportRow, clear?: CrashTurn): Promise<void> {
    return this.write(data => ({ ...data,
      turns: clear === undefined ? data.turns
        : data.turns.filter(item => item.sessionId !== clear.sessionId || item.turn !== clear.turn),
      report: [...data.report.filter(item => item.sessionId !== entry.sessionId), entry] }))
  }

  settleQuestion(entry: CrashReportRow): Promise<void> {
    return this.write(data => data.report.some(row => row.sessionId === entry.sessionId && ['crash/human-answer', 'crash/subagent-result'].includes(row.code ?? ''))
      ? { ...data, report: [...data.report.filter(item => item.sessionId !== entry.sessionId), entry] } : undefined)
  }
}
