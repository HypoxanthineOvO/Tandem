/** Per-profile maintenance journal and exact live-owner admission fence. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { CrashRecovery, CrashRecoveryConfig, CrashTurn, HostMaintenanceAccess, HostMaintenanceStatus, MaintenanceBlocker, MaintenanceCheckpoint, MaintenanceGoalLease, MaintenanceGoalOwner, MaintenanceNode, MaintenanceReopen, MaintenanceRestorer } from '@deepseek-ai/dsh-agent'
import { CrashJournal } from './crash-journal.ts'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

const id = z.string().min(1).max(256).transform(value => value as SessionId)
const str = z.string().min(1).max(256)
const count = z.number().int().nonnegative()
const cursor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('next-input') }), z.object({ kind: z.literal('settled') }),
  z.object({ kind: z.literal('before-model'), turn: count, step: count }),
  z.object({ kind: z.literal('next-step'), turn: count, step: count }),
  z.object({ kind: z.literal('retry-model'), turn: count, step: count, notBefore: count, inputCommitted: z.boolean().optional() }),
  z.object({ kind: z.literal('remaining-tools'), turn: count, step: count, assistantSeq: count, remainingCallIds: z.array(str).nonempty(), concluded: z.literal(true).optional() }),
  z.object({ kind: z.literal('wait'), waitRef: str }),
])
const member = z.object({
  operationId: str, owner: str, rootId: id, sessionId: id, parentId: id.optional(),
  logGeneration: count, checkpointSeq: count, cursor,
  goalRef: z.object({ goalId: str, revision: count, wasArmed: z.literal(true), roundsStarted: count,
    reservation: z.object({ messageId: str, round: count, phase: z.enum(['queued', 'claimed', 'admitted']) }).optional() }).optional(),
}) as z.ZodType<MaintenanceCheckpoint>
const scope = z.discriminatedUnion('kind', [z.object({ kind: z.literal('host') }), z.object({ kind: z.literal('tree'), rootId: id })])
const reportRow = z.object({ sessionId: id, result: z.enum(['claimed', 'resumed', 'settled', 'waiting-check', 'failed']), code: str.optional() })
const blockers = z.object({ code: str, sessionId: id.optional() }) as z.ZodType<MaintenanceBlocker>
const permitSchema = z.object({
  permitId: str, requestId: str, operationId: str, claimRevision: count, claimedAt: count, expiresAt: count, consumedAt: count.optional(),
  state: z.enum(['claimed', 'cancelled', 'expired', 'consumed']), releasedHostEpoch: str.optional(), releasedAt: count.optional(),
})
export const claimSchema = z.object({ operationId: str, expectedRevision: count, hostEpoch: str, pid: count,
  profileFingerprint: str, membersDigest: str, total: count, requestId: str, ttlMs: z.number().int().min(1).max(600_000) }).strict()
export const permitActionSchema = z.object({ operationId: str, expectedRevision: count, hostEpoch: str, permitId: str }).strict()
export const prepareSchema = z.object({ requestId: str, expectedHostEpoch: str, scope, reason: z.literal('restart') }).strict()
const journal = z.object({
  protocolVersion: z.literal(1), profileFingerprint: str, hostEpoch: str, pid: count,
  operationId: str, revision: count, requestId: str, principal: str, scope, requestedAt: count.optional(),
  permit: permitSchema.optional(),
  resumeOnRestart: z.literal(true), state: z.enum(['requested', 'draining', 'ready', 'resuming', 'resumed', 'blocked', 'withdrawn']),
  total: count, blockers: z.array(blockers), members: z.array(member),
  membersDigest: str.nullable(), report: z.array(reportRow),
})
type Journal = z.infer<typeof journal>
type Scope = Journal['scope']
export interface PrepareMaintenance {
  requestId: string
  expectedHostEpoch: string
  scope: Scope
  principal: string
  reason: 'restart'
}
export interface MaintenanceProfile { home: string; profile: string; profileDir: string }

/** Explicit maintenance refusal, suitable for the local control protocol. */
export class MaintenanceError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options) }
}

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
function syncDir(dir: string): void {
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function persist(path: string, value: Journal): void {
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temp, path)
  syncDir(dirname(path))
}
function readJournal(path: string): Journal | undefined {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return journal.parse(JSON.parse(raw))
}
function belongs(scope: Scope, rootId: SessionId | undefined): boolean { return scope.kind === 'host' || scope.rootId === rootId }
function ordered<T extends { sessionId: SessionId; rootId: SessionId; parentId?: SessionId | undefined }>(
  rows: readonly T[],
): T[] | undefined {
  const recognized = new Map<SessionId, SessionId>()
  const open = [...rows]
  const result: T[] = []
  while (open.length > 0) {
    const index = open.findIndex(row => row.parentId === undefined
      ? row.sessionId === row.rootId : recognized.get(row.parentId) === row.rootId)
    if (index === -1) return undefined
    const [row] = open.splice(index, 1)
    if (row === undefined || recognized.has(row.sessionId)) return undefined
    recognized.set(row.sessionId, row.rootId)
    result.push(row)
  }
  return result
}
function complete(record: Journal): boolean {
  return record.blockers.length === 0 && record.total === record.members.length
    && ordered(record.members) !== undefined && record.membersDigest === digest(record.members)
    && record.members.every(row => row.operationId === record.operationId && belongs(record.scope, row.rootId))
    && (record.scope.kind === 'host' || record.members.some(row => row.sessionId === row.rootId))
}

/** One launch and journal writer. Configuration reload does not replace this instance. */
export class HostMaintenance implements HostMaintenanceAccess {
  private readonly nodes = new Map<SessionId, MaintenanceNode>()
  private readonly restorers = new Map<string, MaintenanceRestorer>()
  private readonly probes = new Map<string, (rootId?: SessionId) => readonly MaintenanceBlocker[]>()
  private readonly tickets = new Map<symbol, { rootId: SessionId; done: Promise<void>; kind: string }>()
  private readonly thaws = new Set<() => void>()
  private readonly parks = new Set<(rootId?: SessionId) => void>()
  private readonly releasing = new Set<SessionId>()
  private readonly crash: CrashJournal
  private crashOwner?: { config: CrashRecoveryConfig; open: (turn: CrashTurn, inspectOnly: boolean) => Promise<CrashRecovery> }
  private crashReport = false
  private crashWork?: Promise<void>
  private opening: SessionId | undefined
  private goalOwner?: MaintenanceGoalOwner
  private nativeChildProof?: (sessionId: SessionId) => boolean
  private drain: Promise<ReturnType<HostMaintenance['status']>> | undefined
  private recovery: Promise<void> | undefined
  private withdrawDrain: (() => void) | undefined
  private hmrRequested = false
  private unhealthy = false
  private closed = false
  private readonly epoch = randomUUID()
  private permitTimer?: ReturnType<typeof setTimeout>
  private readonly statusListeners = new Set<(status: HostMaintenanceStatus) => void>()
  private controlError: string | null = null

  controlUnavailable(code: string): void { this.controlError = code }

  constructor(private readonly path: string, readonly profileFingerprint: string,
    private current: Journal | undefined, private readonly release: () => Promise<void>) {
    this.crash = new CrashJournal(join(dirname(path), 'crash.json'))
  }

  registerCrashRecovery(config: CrashRecoveryConfig, open: (turn: CrashTurn, inspectOnly: boolean) => Promise<CrashRecovery>): () => void {
    const owner = { config, open }
    if (this.crashOwner !== undefined) throw new MaintenanceError('crash/duplicate-owner', 'Crash recovery already has an owner')
    this.crashOwner = owner
    return () => { if (this.crashOwner === owner) delete this.crashOwner }
  }

  beginCrashTurn(sessionId: SessionId, turn: number, child: boolean): Promise<(settled: boolean) => Promise<void>> {
    return this.crash.begin({ sessionId, turn, child, goal: this.goalOwner?.capture(sessionId) !== undefined })
  }

  trackCrashNative(edge: Parameters<NonNullable<HostMaintenanceAccess['trackCrashNative']>>[0], active: boolean): Promise<void> {
    return this.crash.trackNative(edge, active)
  }

  flushCrashJournal(): Promise<void> { return this.crash.flush() }

  admittedCrashGoal(events: readonly SessionEvent[], turn: number): boolean {
    return this.goalOwner?.admitted?.(events, turn) ?? false
  }

  trackCrashGoal(sessionId: SessionId, lease?: MaintenanceGoalLease): void {
    if (!this.retiring()) void this.crash.trackGoal(sessionId, lease)
  }

  restoreCrashGoal(sessionId: SessionId, lease: MaintenanceGoalLease): boolean {
    return this.goalOwner?.restore(sessionId, lease, true) ?? false
  }

  trackCrashQuestion(sessionId: SessionId, callId: string, pending: boolean): Promise<void> {
    return this.crash.trackQuestion(sessionId, callId, pending)
  }

  settleCrashQuestion(sessionId: SessionId, result: 'resumed' | 'failed', code?: string): void {
    void this.crash.settleQuestion({ sessionId, result, ...(code === undefined ? {} : { code }) })
  }

  status(): HostMaintenanceStatus {
    this.expirePermit()
    return this.statusSnapshot()
  }

  /** Register an observer for committed changes; use status() once for a baseline. */
  observeStatus(listener: (status: HostMaintenanceStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => { this.statusListeners.delete(listener) }
  }

  private statusSnapshot(): HostMaintenanceStatus {
    const b = this.current
    const rows = new Map<SessionId, { sessionId: SessionId; result: 'pending' | Journal['report'][number]['result']; code?: string }>()
    for (const member of b?.members ?? []) rows.set(member.sessionId, { sessionId: member.sessionId, result: 'pending' })
    if (b?.state === 'draining') {
      for (const node of this.inventory(b.scope)) rows.set(node.sessionId, { sessionId: node.sessionId, result: 'pending' })
    }
    for (const blocker of b?.blockers ?? []) {
      if (blocker.sessionId !== undefined) rows.set(blocker.sessionId, { sessionId: blocker.sessionId, result: 'failed', code: blocker.code })
    }
    for (const { sessionId, result, code } of b?.report ?? []) {
      rows.set(sessionId, { sessionId, result, ...(code === undefined ? {} : { code }) })
    }
    const sessions = [...rows.values()]
    return { protocolVersion: 1 as const, profileFingerprint: this.profileFingerprint,
      hostEpoch: this.epoch, pid: process.pid, operationId: b?.operationId ?? null,
      operationHostEpoch: b?.hostEpoch ?? null, operationPid: b?.pid ?? null,
      scope: b?.scope ?? null, state: this.unhealthy ? 'blocked' : this.hmrRequested && !this.journalProtects() ? 'hmr-pending' : b?.state ?? 'idle', revision: b?.revision ?? 0,
      total: b?.state === 'draining' ? sessions.length : b?.total ?? 0,
      safe: b?.members.length ?? 0, membersDigest: b?.membersDigest ?? null, sessions,
      frozen: this.hmrRequested || (b !== undefined && this.protects(b.scope.kind === 'tree' ? b.scope.rootId : undefined)),
      blockers: this.unhealthy ? [{ code: 'maintenance/journal-io' }] : [...(b?.blockers ?? []),
        ...(b?.state === 'draining' ? [...new Set([...this.tickets.values()].filter(t => belongs(b.scope, t.rootId)).map(t => t.kind))]
          .map(code => ({ code })) : [])],
      permit: b?.permit === undefined ? null : { ...b.permit }, controlError: this.controlError,
      activationGate: b?.hostEpoch !== this.epoch && b?.permit?.state === 'consumed' && b.permit.releasedAt === undefined ? 'awaiting-release' : 'open',
    } as const
  }

  private write(next: Journal): void {
    if (this.closed || this.unhealthy) throw new MaintenanceError('maintenance/journal-io', 'Maintenance storage is unavailable')
    try { persist(this.path, next) }
    catch (error) {
      this.unhealthy = true
      throw new MaintenanceError('maintenance/journal-io', 'Maintenance storage could not confirm a commit', { cause: error })
    }
    this.current = next
    if (this.statusListeners.size > 0) {
      const status = this.statusSnapshot()
      for (const listener of this.statusListeners) {
        try { listener(status) }
        catch (error) {
          process.stderr.write(`dsh: maintenance status observer failed (${error instanceof Error ? error.name : 'unknown'}).\n`)
        }
      }
    }
  }

  requestHmrPause(): void {
    if (this.hmrRequested || this.drain !== undefined || (this.current?.state === 'ready' && this.journalProtects(
      this.current.scope.kind === 'tree' ? this.current.scope.rootId : undefined,
    ))) return
    this.hmrRequested = true
    for (const listener of this.parks) listener(undefined)
  }

  protects(rootId?: SessionId): boolean { return this.hmrRequested || this.journalProtects(rootId) }

  private journalProtects(rootId?: SessionId): boolean {
    if (this.unhealthy) return true
    const b = this.current
    if (b === undefined || !belongs(b.scope, rootId)) return false
    return (b.state !== 'resumed' && b.state !== 'withdrawn' && (b.state !== 'blocked' || b.hostEpoch === this.epoch))
  }
  allows(rootId: SessionId | undefined, sessionId?: SessionId): boolean {
    this.expirePermit()
    return !this.closed && (!this.protects(rootId) || (sessionId !== undefined && this.releasing.has(sessionId)))
  }
  begin(rootId: SessionId, kind: string): (() => void) | undefined {
    if (!this.allows(rootId)) return undefined
    return this.track(rootId, kind)
  }
  track(rootId: SessionId, kind: string): () => void {
    const key = Symbol(kind)
    const done = Promise.withResolvers<void>()
    const finish = () => { this.tickets.delete(key); done.resolve() }
    this.tickets.set(key, { rootId, done: done.promise, kind })
    return finish
  }
  retiring(sessionId?: SessionId): boolean {
    const batch = this.current
    return batch?.hostEpoch === this.epoch && batch.permit?.state === 'consumed'
      && (sessionId === undefined || batch.members.some(member => member.sessionId === sessionId))
  }
  reopening(sessionId: SessionId): boolean { return this.opening === sessionId }
  owns(sessionId: SessionId): boolean { return this.nodes.has(sessionId) }
  registerNode(node: MaintenanceNode): () => void {
    if (this.nodes.has(node.sessionId)) throw new MaintenanceError('maintenance/duplicate-owner', 'Session already has a checkpoint owner')
    this.nodes.set(node.sessionId, node)
    return () => { if (this.nodes.get(node.sessionId) === node) this.nodes.delete(node.sessionId) }
  }
  registerRestorer(owner: string, restorer: MaintenanceRestorer): () => void {
    if (this.restorers.has(owner)) throw new MaintenanceError('maintenance/duplicate-restorer', 'Checkpoint restorer already installed')
    this.restorers.set(owner, restorer)
    return () => { if (this.restorers.get(owner) === restorer) this.restorers.delete(owner) }
  }
  registerProbe(name: string, probe: (rootId?: SessionId) => readonly MaintenanceBlocker[]): () => void {
    if (this.probes.has(name)) throw new MaintenanceError('maintenance/duplicate-probe', 'Maintenance probe already installed')
    this.probes.set(name, probe)
    return () => { if (this.probes.get(name) === probe) this.probes.delete(name) }
  }
  registerNativeChildProof(proof: (sessionId: SessionId) => boolean): () => void {
    if (this.nativeChildProof !== undefined) throw new MaintenanceError('maintenance/duplicate-native-owner', 'Native child owner is already installed')
    this.nativeChildProof = proof
    return () => { if (this.nativeChildProof === proof) delete this.nativeChildProof }
  }

  registerGoalOwner(owner: MaintenanceGoalOwner): () => void {
    if (this.goalOwner !== undefined) throw new MaintenanceError('maintenance/duplicate-goal-owner', 'Goal driver already installed')
    this.goalOwner = owner
    return () => { if (this.goalOwner === owner) delete this.goalOwner }
  }
  onPark(listener: (rootId?: SessionId) => void): () => void { this.parks.add(listener); return () => { this.parks.delete(listener) } }
  onThaw(listener: () => void): () => void { this.thaws.add(listener); return () => { this.thaws.delete(listener) } }

  prepare(input: PrepareMaintenance): Promise<ReturnType<HostMaintenance['status']>> {
    if (input.expectedHostEpoch !== this.epoch) throw new MaintenanceError('maintenance/epoch-mismatch', 'The Host was replaced')
    const b = this.current
    if (b?.hostEpoch === this.epoch && input.requestId === b.requestId) {
      if (input.principal !== b.principal || digest(input.scope) !== digest(b.scope)) throw new MaintenanceError('maintenance/request-conflict', 'Request ID is already bound to different arguments')
      return this.drain ?? Promise.resolve(this.status())
    }
    if (this.drain !== undefined || (b !== undefined && (b.state === 'resuming' || this.journalProtects(b.scope.kind === 'tree' ? b.scope.rootId : undefined)))) {
      throw new MaintenanceError('maintenance/batch-active', 'A batch already owns the admission fence')
    }
    const next = journal.parse({ protocolVersion: 1, profileFingerprint: this.profileFingerprint,
      hostEpoch: this.epoch, pid: process.pid, operationId: randomUUID(), revision: (b?.revision ?? 0) + 1,
      scope: input.scope, requestId: input.requestId, principal: input.principal, requestedAt: Date.now(), resumeOnRestart: true,
      state: 'requested', total: 0, blockers: [], members: [], membersDigest: null, report: [] })
    if (this.hmrRequested && input.scope.kind !== 'host') {
      throw new MaintenanceError('maintenance/host-scope-required', 'A pending owner reload requires maintenance of the Host')
    }
    this.write(next)
    this.crashReport = false
    this.hmrRequested = false
    const withdrawal = Promise.withResolvers<undefined>()
    this.withdrawDrain = () => withdrawal.resolve(undefined)
    const work = this.drainToReady(next, withdrawal.promise)
    const drain = work.finally(() => { this.drain = undefined; this.withdrawDrain = undefined })
    this.drain = drain
    return drain
  }

  private blockers(scope: Scope): MaintenanceBlocker[] {
    const result: MaintenanceBlocker[] = []
    for (const probe of this.probes.values()) {
      try { result.push(...probe(scope.kind === 'tree' ? scope.rootId : undefined)) }
      catch (error) { void error; result.push({ code: 'maintenance/inventory-unavailable' }) }
    }
    return result
  }
  private inventory(scope: Scope): MaintenanceNode[] {
    return [...this.nodes.values()].filter(node => belongs(scope, node.rootId))
  }
  private async drainToReady(batch: Journal, withdrawn: Promise<undefined>): Promise<ReturnType<HostMaintenance['status']>> {
    const { scope } = batch
    this.write({ ...batch, state: 'draining', revision: batch.revision + 1 })
    const aborted = () => this.current?.operationId !== batch.operationId || this.current.state !== 'draining'
    const failures: MaintenanceBlocker[] = []
    for (const listener of this.parks) {
      try { listener(scope.kind === 'tree' ? scope.rootId : undefined) }
      catch (error) { void error; failures.push({ code: 'maintenance/park-listener' }) }
    }
    for (;;) {
      const tickets = [...this.tickets.values()].filter(ticket => belongs(scope, ticket.rootId))
      if (tickets.length === 0 || aborted()) break
      if (await Promise.race([Promise.all(tickets.map(ticket => ticket.done)), withdrawn]) === undefined) return this.status()
    }
    if (aborted()) return this.status()
    const raw = this.inventory(scope)
    const nodes = ordered(raw)
    const nativeBlocks = this.blockers(scope).filter(row => ['maintenance/native-question-unverified',
      'maintenance/native-child-unverifiable-permissions', 'maintenance/native-caller-wait-unavailable'].includes(row.code))
    for (const node of raw) {
      if (node.owner === 'agent-loop' && node.parentId !== undefined && this.nativeChildProof?.(node.sessionId) !== true
        && !nativeBlocks.some(row => row.sessionId === node.sessionId)) {
        nativeBlocks.push({ sessionId: node.sessionId, code: 'maintenance/native-child-unverified' })
      }
    }
    if (nativeBlocks.length > 0) {
      this.write({ ...batch, state: 'blocked', revision: batch.revision + 2, total: raw.length, blockers: nativeBlocks })
      return this.status()
    }
    const members: MaintenanceCheckpoint[] = []
    const children = new Map<SessionId, Promise<MaintenanceCheckpoint>[]>()
    const checkpointNode = async (node: MaintenanceNode): Promise<MaintenanceCheckpoint> => {
      await Promise.all(children.get(node.sessionId) ?? [])
      const evidence = await node.park(batch.operationId)
      const goalRef = this.goalOwner?.capture(node.sessionId)
      const checkpoint = member.parse({ ...evidence, operationId: batch.operationId, sessionId: node.sessionId, rootId: node.rootId,
        parentId: node.parentId, owner: node.owner, ...(goalRef === undefined ? {} : { goalRef }) })
      if (!await node.verify(checkpoint)) throw new MaintenanceError('maintenance/checkpoint-unverified', 'Checkpoint no longer matches its owner')
      return checkpoint
    }
    const pending = [...(nodes ?? [])].reverse().map((node) => {
      const result = checkpointNode(node)
      if (node.parentId !== undefined && node.owner === 'agent-loop') {
        const group = children.get(node.parentId) ?? []
        group.push(result)
        children.set(node.parentId, group)
      }
      return result
    }).reverse()
    const results = await Promise.race([Promise.allSettled(pending), withdrawn])
    if (results === undefined || aborted()) return this.status()
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') members.push(result.value)
      else {
        const node = nodes?.[index]
        failures.push({ code: 'maintenance/checkpoint-unverified', ...(node === undefined ? {} : { sessionId: node.sessionId }) })
      }
    }
    if (nodes === undefined || (scope.kind === 'tree' && !raw.some(node => node.sessionId === scope.rootId))) failures.push({ code: 'maintenance/tree-incomplete' })
    const inventory = this.inventory(scope)
    if (inventory.length !== raw.length || raw.some(node => this.nodes.get(node.sessionId) !== node)) failures.push({ code: 'maintenance/inventory-changed' })
    failures.push(...this.blockers(scope))
    this.write({ ...batch, state: failures.length === 0 ? 'ready' : 'blocked', revision: batch.revision + 2,
      total: raw.length, blockers: failures, members, membersDigest: failures.length === 0 ? digest(members) : null })
    return this.status()
  }

  async withdraw(operationId: string, expectedRevision: number): Promise<void> {
    const b = this.current
    if (b?.operationId !== operationId || b.revision !== expectedRevision || b.hostEpoch !== this.epoch
      || b.permit?.state === 'claimed' || !['requested', 'draining', 'ready', 'blocked'].includes(b.state)) {
      throw new MaintenanceError('maintenance/batch-conflict', 'Current batch does not match the withdrawal request')
    }
    this.write({ ...b, revision: b.revision + 1, state: 'withdrawn' })
    this.withdrawDrain?.()
    this.thaw()
  }

  private thaw(): void {
    for (const listener of this.thaws) {
      try { listener() } catch (error) { void error /* each owner is responsible for reporting its thaw failure */ }
    }
  }

  async waitForDrain(): Promise<void> { await this.drain }

  async claimStop(input: z.infer<typeof claimSchema>) {
    this.expirePermit()
    if (this.controlError !== null || this.unhealthy) throw new MaintenanceError('maintenance/control-unavailable', 'External stop control is unavailable')
    const b = this.current
    if (input.hostEpoch !== this.epoch || input.pid !== process.pid || input.profileFingerprint !== this.profileFingerprint) {
      throw new MaintenanceError('maintenance/host-conflict', 'Host epoch, PID, or profile differs')
    }
    if (b === undefined || b.state !== 'ready' || b.hostEpoch !== this.epoch || b.scope.kind !== 'host') {
      throw new MaintenanceError('maintenance/not-ready', 'A current complete Host-scoped batch is required')
    }
    if (b.operationId !== input.operationId || b.membersDigest !== input.membersDigest || b.total !== input.total) {
      throw new MaintenanceError('maintenance/batch-conflict', 'Batch identity, membership or digest differs')
    }
    if (b.permit?.state === 'claimed') {
      if (b.permit.requestId === input.requestId && b.permit.claimRevision === input.expectedRevision
        && b.permit.expiresAt - b.permit.claimedAt === input.ttlMs) return this.status()
      throw new MaintenanceError('maintenance/permit-conflict', 'Permit already claimed with different arguments')
    }
    if (b.revision !== input.expectedRevision) throw new MaintenanceError('maintenance/batch-conflict', 'Batch revision differs')
    if (!await this.verifyReady(b)) throw new MaintenanceError('maintenance/not-ready', 'A durable checkpoint is missing or outdated')
    const durable = readJournal(this.path)
    if (durable === undefined || !complete(durable) || digest(durable) !== digest(b) || this.current !== b) {
      throw new MaintenanceError('maintenance/not-ready', 'The durable batch changed during verification')
    }
    const now = Date.now()
    this.write({ ...b, revision: b.revision + 1, permit: { state: 'claimed', permitId: randomUUID(),
      operationId: b.operationId, claimRevision: b.revision, requestId: input.requestId, claimedAt: now, expiresAt: now + input.ttlMs } })
    this.permitTimer = setTimeout(() => { this.expirePermit() }, input.ttlMs)
    this.permitTimer.unref()
    return this.status()
  }

  /** Publish that the old Host reached its shutdown signal with an unexpired permit. */
  sealStop(): void {
    this.expirePermit()
    const b = this.current
    if (b?.hostEpoch !== this.epoch || b.state !== 'ready' || b.permit?.state !== 'claimed') return
    this.write({ ...b, revision: b.revision + 1, permit: { ...b.permit, state: 'consumed', consumedAt: Date.now() } })
    clearTimeout(this.permitTimer)
  }

  private expirePermit(): void {
    const b = this.current
    if (this.closed || this.unhealthy || b === undefined || b.hostEpoch !== this.epoch
      || b.permit?.state !== 'claimed' || b.permit.expiresAt > Date.now()) return
    try { this.endPermit(b, 'expired') }
    catch (error) { void error /* status retains the journal failure and the fence stays closed */ }
  }

  private endPermit(batch: Journal, state: 'cancelled' | 'expired'): void {
    if (batch.permit?.state !== 'claimed') return
    this.write({ ...batch, revision: batch.revision + 1, state: 'withdrawn', permit: { ...batch.permit, state } })
    clearTimeout(this.permitTimer)
    this.thaw()
  }

  private matchPermit(input: z.infer<typeof permitActionSchema>): Journal {
    const b = this.current
    if (input.hostEpoch !== this.epoch || b === undefined || b.operationId !== input.operationId || b.permit?.permitId !== input.permitId) {
      throw new MaintenanceError('maintenance/permit-conflict', 'Permit operation, identity or Host epoch differs')
    }
    return b
  }

  cancelStop(input: z.infer<typeof permitActionSchema>) {
    this.expirePermit()
    const b = this.matchPermit(input)
    if (b.permit?.state === 'cancelled') return this.status()
    if (b.revision !== input.expectedRevision || b.hostEpoch !== this.epoch || b.permit?.state !== 'claimed') {
      throw new MaintenanceError('maintenance/permit-conflict', 'There is no matching live permit to cancel')
    }
    this.endPermit(b, 'cancelled')
    return this.status()
  }

  async releaseResume(input: z.infer<typeof permitActionSchema>) {
    const b = this.matchPermit(input)
    const permit = b.permit
    if (permit?.releasedHostEpoch === this.epoch) { await this.recover(); return this.resumeReport() }
    if (b.revision !== input.expectedRevision) throw new MaintenanceError('maintenance/batch-conflict', 'Batch revision differs')
    if (b.hostEpoch === this.epoch || permit?.state !== 'consumed' || permit.consumedAt === undefined || !complete(b) || b.state !== 'ready') {
      throw new MaintenanceError('maintenance/not-ready', 'No new Host is awaiting activation for this permit')
    }
    this.write({ ...b, revision: b.revision + 1, permit: { ...permit, releasedHostEpoch: this.epoch, releasedAt: Date.now() } })
    this.recovery = undefined
    await this.recover()
    return this.resumeReport()
  }

  protected async verifyReady(record: Journal): Promise<boolean> {
    if (record.state !== 'ready' || record.scope.kind !== 'host' || record.hostEpoch !== this.epoch || !complete(record)) return false
    const owners = this.inventory(record.scope)
    if (owners.length !== record.members.length) return false
    const checks = await Promise.allSettled(record.members.map(row => this.nodes.get(row.sessionId)?.verify(row)))
    return this.current === record && this.blockers(record.scope).length === 0
      && owners.every(node => this.nodes.get(node.sessionId) === node)
      && this.inventory(record.scope).length === owners.length
      && record.members.every(row => digest(this.goalOwner?.capture(row.sessionId) ?? null) === digest(row.goalRef ?? null))
      && record.members.every(row => row.owner !== 'agent-loop' || row.parentId === undefined || this.nativeChildProof?.(row.sessionId) === true)
      && checks.every(check => check.status === 'fulfilled' && check.value === true)
  }
  resumeReport() {
    const status = this.status()
    const record = this.current
    if (this.crashReport) return { ...status, resumeSource: 'crash' as const,
      crashError: this.crash.available ? null : 'crash/journal-io', sessions: structuredClone([...this.crash.report]) }
    return { ...status, resumeSource: record === undefined ? null : 'maintenance' as const, crashError: null }
  }

  private async recoverCrashes(): Promise<void> {
    this.crashReport = !this.crash.available || this.crash.candidates.length > 0 || this.crash.report.length > 0
    if (!this.crash.available) {
      process.stderr.write('dsh: crash/journal-io; cannot identify interrupted sessions. Open them manually.\n')
      return
    }
    if (this.crash.candidates.length === 0) return
    const owner = this.crashOwner
    const withinBudget = owner !== undefined && await this.crash.start(owner.config, Date.now())
    const holdCode = owner === undefined ? 'crash/owner-unavailable'
      : !owner.config.enabled ? 'crash/disabled' : !withinBudget ? 'crash/loop-protected' : undefined
    const jobs: Promise<void>[] = []
    const unverified = new Set<SessionId>()
    const ready: { turn: CrashTurn; activate: Extract<CrashRecovery, { kind: 'ready' }>['activate'] }[] = []
    const candidates = ordered(this.crash.candidates.map(turn => ({ ...turn, rootId: turn.rootId ?? turn.sessionId })))
    if (candidates === undefined) {
      for (const { sessionId } of this.crash.candidates) await this.crash.record({ sessionId, result: 'continuable', code: 'crash/native-tree-incomplete' })
      return
    }
    for (const turn of candidates) {
      const { sessionId } = turn
      if (!this.crash.available) break
      try {
        this.opening = sessionId
        const result = owner === undefined ? { kind: 'continuable', code: 'crash/owner-unavailable' } as const
          : await owner.open(turn, holdCode !== undefined)
        if (result.kind === 'settled') {
          await this.crash.clear(turn)
          if (turn.turn === 0) await this.crash.clearQuestions(sessionId)
          continue
        }
        if (result.kind !== 'ready') {
          if (turn.parentId !== undefined) unverified.add(turn.parentId)
          const retain = result.kind === 'waiting-check' && result.code === 'crash/human-answer'
          await this.crash.record({ sessionId, result: result.kind, code: holdCode ?? result.code }, retain ? undefined : turn)
          continue
        }
        ready.push({ turn, activate: () => result.activate() })
      } catch (error: unknown) {
        if (turn.parentId !== undefined) unverified.add(turn.parentId)
        process.stderr.write(`dsh: crash/open-failed for ${sessionId} (${error instanceof Error ? error.name : 'unknown'}).\n`)
        await this.crash.record(turn.parentId === undefined ? { sessionId, result: 'failed', code: 'crash/open-failed' }
          : { sessionId, result: 'waiting-check', code: 'crash/native-activation-unverified' }, turn)
      } finally { this.opening = undefined }
    }
    for (const { turn, activate } of ready.reverse()) {
      const { sessionId } = turn
      if (unverified.has(sessionId)) {
        if (turn.parentId !== undefined) unverified.add(turn.parentId)
        await this.crash.record({ sessionId, result: 'waiting-check', code: 'crash/native-child-wait-unverified' })
        continue
      }
      await this.crash.record({ sessionId, result: 'claimed' })
      if (!this.crash.available) break
      jobs.push(activate().then(
        ({ kind, code }) => this.crash.record({ sessionId, result: kind, ...(code === undefined ? {} : { code }) }, turn),
        () => this.crash.record({ sessionId, result: 'failed', code: 'crash/activation-failed' }, turn),
      ))
    }
    const summary = () => {
      const counts: Record<string, number> = {}
      for (const { result } of this.crash.report) counts[result] = (counts[result] ?? 0) + 1
      process.stderr.write(`dsh: crash recovery ${JSON.stringify(counts)}; see resume-report.\n`)
    }
    summary()
    this.thaw()
    this.crashWork = Promise.all(jobs).then(() => { if (jobs.length) summary() })
  }

  recover(): Promise<void> { return this.recovery ??= this.recoverOnce() }
  private async recoverOnce(): Promise<void> {
    const b = this.current
    if (b === undefined || b.hostEpoch !== this.epoch && ['resumed', 'blocked', 'withdrawn'].includes(b.state)) {
      await this.recoverCrashes()
      return
    }
    if (b.hostEpoch === this.epoch) return
    if (b.state === 'ready' && b.permit?.state === 'claimed' && complete(b)) {
      this.write({ ...b, revision: b.revision + 1, state: 'blocked', blockers: [{ code: 'maintenance/stop-not-consumed' }] })
      return
    }
    if (b.permit?.state === 'consumed' && b.permit.releasedAt === undefined) return
    if ((b.state !== 'ready' && b.state !== 'resuming') || !complete(b)) {
      this.write({ ...b, state: 'blocked', revision: b.revision + 1, blockers: [{ code: 'maintenance/incomplete-batch' }] })
      await this.recoverCrashes()
      return
    }
    let current: Journal = { ...b, revision: b.revision + 1, state: 'resuming' }
    this.write(current)
    const save = (sessionId: SessionId, result: Journal['report'][number]['result'], code?: string) => {
      current = { ...current, revision: current.revision + 1,
        report: [...current.report.filter(row => row.sessionId !== sessionId),
          { sessionId, result, ...(code === undefined ? {} : { code }) }] }
      this.write(current)
    }
    const opened = new Map<SessionId, { checkpoint: MaintenanceCheckpoint; wake?: () => Promise<void>; waitingCode?: string }>()
    for (const checkpoint of ordered(b.members) ?? []) {
      const previous = current.report.find(row => row.sessionId === checkpoint.sessionId)
      if (checkpoint.parentId !== undefined && (!opened.has(checkpoint.parentId)
        || (checkpoint.owner === 'agent-loop' && this.nodes.get(checkpoint.parentId)?.rootId !== checkpoint.rootId))) {
        save(checkpoint.sessionId, 'failed', 'maintenance/parent-unavailable')
        continue
      }
      if (previous?.result === 'failed' || previous?.result === 'waiting-check') continue
      const restorer = this.restorers.get(checkpoint.owner)
      let result: MaintenanceReopen
      try {
        this.opening = checkpoint.sessionId
        result = restorer === undefined ? { kind: 'failed', code: 'maintenance/restorer-unavailable' }
          : await restorer.open(checkpoint, previous === undefined ? 'pending' : 'claimed')
      } catch (error) { void error; result = { kind: 'failed', code: 'maintenance/open-failed' } }
      finally { this.opening = undefined }
      if (result.kind === 'ready' || result.kind === 'waiting') {
        const finishWait = (result: 'resumed' | 'failed', code?: string) => {
          const latest = this.current
          if (latest?.operationId !== b.operationId || latest.state !== 'resumed'
            || !latest.report.some(row => row.sessionId === checkpoint.sessionId && row.result === 'waiting-check')) return
          try {
            this.write({ ...latest, revision: latest.revision + 1,
              report: latest.report.map(row => row.sessionId === checkpoint.sessionId
                ? { sessionId: checkpoint.sessionId, result, ...(code === undefined ? {} : { code }) } : row) })
          } catch (error: unknown) {
            process.stderr.write(`dsh: maintenance completion report unavailable (${error instanceof Error ? error.name : 'unknown'}).\n`)
          }
        }
        opened.set(checkpoint.sessionId, { checkpoint, wake: () => result.activate(finishWait),
          ...(result.kind === 'waiting' ? { waitingCode: result.code } : {}) })
      } else if (result.kind === 'settled') {
        opened.set(checkpoint.sessionId, { checkpoint })
        save(checkpoint.sessionId, 'settled')
      } else save(checkpoint.sessionId, result.kind, result.code)
    }
    for (const { checkpoint, wake, waitingCode } of Array.from(opened.values()).reverse()) {
      if (wake === undefined && checkpoint.goalRef === undefined) continue
      const { sessionId, goalRef } = checkpoint
      save(sessionId, 'claimed')
      this.releasing.add(sessionId)
      try {
        if (goalRef !== undefined) {
          if (this.goalOwner === undefined) throw new MaintenanceError('maintenance/goal-owner-unavailable', 'Goal driver is unavailable')
          if (!this.goalOwner.restore(sessionId, goalRef)) {
            throw new MaintenanceError('maintenance/goal-lease-stale', 'Goal lease does not match the original reservation')
          }
        }
        await wake?.()
        if (waitingCode === undefined) save(sessionId, 'resumed')
        else save(sessionId, 'waiting-check', waitingCode)
      } catch (error) { save(sessionId, 'failed', error instanceof MaintenanceError ? error.code : 'maintenance/activation-failed') }
    }
    this.write({ ...current, revision: current.revision + 1, state: 'resumed' })
    this.releasing.clear()
    this.thaw()
  }

  async close(): Promise<void> {
    clearTimeout(this.permitTimer)
    this.withdrawDrain?.()
    try { await this.recovery; await this.drain; await this.crashWork } finally { this.closed = true; try { await this.crash.close() } finally { await this.release() } }
  }
}

/** Open a Host journal under the only live profile writer lease. */
export async function openHostMaintenance(profile: MaintenanceProfile): Promise<HostMaintenance> {
  const path = join(profile.profileDir, 'maintenance', 'batch.json')
  mkdirSync(dirname(path), { mode: 0o700, recursive: true })
  syncDir(profile.profileDir)
  const fingerprint = digest([resolve(profile.home), profile.profile, resolve(profile.profileDir)])
  const entered = Promise.withResolvers<Journal | undefined>()
  const held = Promise.withResolvers<void>()
  const owned = withFileLock(path, async () => {
    const record = readJournal(path)
    if (record !== undefined && record.profileFingerprint !== fingerprint) throw new MaintenanceError('maintenance/profile-mismatch', 'Journal belongs to a different profile or data root')
    entered.resolve(record)
    await held.promise
  }, { waitMs: 0 })
  void owned.catch((error: unknown) => entered.reject(error instanceof MaintenanceError ? error : new MaintenanceError(
    error instanceof Error && error.message.startsWith('atomic-write: timed out') ? 'maintenance/host-busy' : 'maintenance/journal-io',
    'Could not acquire exclusive maintenance journal ownership', { cause: error },
  )))
  return new HostMaintenance(path, fingerprint, await entered.promise, async () => { held.resolve(); await owned })
}
