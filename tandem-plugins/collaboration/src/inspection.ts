/** Mechanical episode transitions with durable replay and stable delivery effects. */
import type { CollabHealth, CollabInspectionDelivery, CollabInspectionFailure, CollabInspectionPass } from './collab-snapshot.ts'
import type { Clock } from './clock.ts'
import type { Position } from './authority.ts'
import { classifyInspection, type InspectionEvidence, type InspectionLimits } from './inspection-fold.ts'
import { object, type ObservedEvent } from './util.ts'
export interface InspectionRecord { schemaVersion: 1; nodeId: string; episode: number; active: boolean; at: number; health?: CollabHealth; reportedTo: string[]; deliveries?: CollabInspectionDelivery[] }
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:hypo-collab/inspection': InspectionRecord } }
interface Entry { record: InspectionRecord; recoveringUntil?: number; unconfirmed?: CollabInspectionDelivery }
export interface InspectionNode { id: string; parentId?: string; label: string; kind: Position; evidence: InspectionEvidence }
export type InspectionReceipt = { state: 'accepted'; messageId: string } | { state: 'unknown' | 'not-admitted' }
export interface InspectionSink {
  persist(nodeId: string, record: InspectionRecord, signal: AbortSignal): Promise<void>
  deliver(nodeId: string, recipientId: string, message: string, effectId: string, signal: AbortSignal): Promise<InspectionReceipt>
  lookup(recipientId: string, effectId: string, signal: AbortSignal): Promise<InspectionReceipt>
}
export interface InspectionOptions { signal?: AbortSignal; attemptedAt?: number; failedNodes?: CollabInspectionFailure[]; failedTrees?: CollabInspectionFailure[] }
const effectFor = (nodeId: string, episode: number, recipientId: string) => `hypo-inspection:${nodeId}:${episode}:${recipientId}`
class Deadline extends Error {}

/** Bound a single wait. An aborted wait does not establish that its operation stopped. */
export async function inspectionDeadline<T>(timeoutMs: number, parent: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  parent?.throwIfAborted()
  const timeout = new AbortController(), signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal
  let rejectWait: (error: unknown) => void = () => {}
  const stopped = new Promise<never>((_resolve, reject) => { rejectWait = reject })
  const onAbort = () => rejectWait(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => timeout.abort(new Deadline('inspection deadline')), timeoutMs)
  try { return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return run(signal) }), stopped]) }
  finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
}
export function inspectionFailure(id: string, stage: CollabInspectionFailure['stage'], error: unknown): CollabInspectionFailure {
  return { id, stage, reasonCode: error instanceof Deadline ? 'deadline-exceeded' : `inspection-${stage}-failed` }
}
export class Inspector {
  private readonly entries = new Map<string, Entry>()
  private readonly sending = new Set<string>()
  lastAttemptAt?: number
  lastFullPassAt?: number
  lastPass?: CollabInspectionPass
  get at(): number | undefined { return this.lastFullPassAt }
  constructor(private readonly clock: Clock, private readonly limits: InspectionLimits & { inspectionOperationMs?: number }, private readonly sink: InspectionSink) {}
  has(nodeId: string): boolean { return this.entries.has(nodeId) }
  restore(nodeId: string, provider: readonly ObservedEvent[] | (() => readonly ObservedEvent[])): void {
    if (this.entries.has(nodeId)) return
    const events = typeof provider === 'function' ? provider() : provider
    let record: InspectionRecord = { schemaVersion: 1, nodeId, episode: 0, active: false, at: this.clock.now(), reportedTo: [] }
    let latestTime = -Infinity
    for (const event of events) {
      if (event.type !== 'plugin:hypo-collab/inspection') continue
      const row = object(event.data)
      if (row.schemaVersion !== 1 || row.nodeId !== nodeId || !Number.isSafeInteger(row.episode) || (row.episode as number) < 0 || typeof row.active !== 'boolean' || typeof row.at !== 'number'
        || !Array.isArray(row.reportedTo) || !row.reportedTo.every(id => typeof id === 'string')) continue
      if (row.episode as number < record.episode || row.episode === record.episode && row.at < latestTime) continue
      latestTime = row.at
      const h = object(row.health)
      const health: CollabHealth | undefined = ['working','waiting','retrying','network','abnormal','recovering'].includes(String(h.state)) ? { state: h.state as CollabHealth['state'], ...(typeof h.since === 'number' ? { since: h.since } : {}), ...(typeof h.detail === 'string' ? { detail: h.detail } : {}) } : undefined
      const episode = row.episode as number
      const deliveries = Array.isArray(row.deliveries) ? row.deliveries.flatMap(value => {
        const d = object(value)
        if (typeof d.recipientId !== 'string' || d.effectId !== effectFor(nodeId, episode, d.recipientId)
          || d.state !== 'accepted' && d.state !== 'pending' && d.state !== 'unknown' || d.state === 'accepted' && typeof d.messageId !== 'string') return []
        const record: CollabInspectionDelivery = { state: d.state, effectId: d.effectId, recipientId: d.recipientId,
          ...(typeof d.messageId === 'string' && d.state === 'accepted' ? { messageId: d.messageId } : {}),
          ...(typeof d.reasonCode === 'string' && ['not-admitted', 'receipt-unconfirmed'].includes(d.reasonCode) ? { reasonCode: d.reasonCode } : {}) }
        return [record]
      }) : []
      record = { schemaVersion: 1, nodeId, episode, active: row.active, at: row.at, reportedTo: [...row.reportedTo], ...(health ? { health } : {}), ...(deliveries.length ? { deliveries } : {}) }
    }
    this.entries.set(nodeId, { record, ...(events.length ? { recoveringUntil: this.clock.now() + this.limits.recoveringMs } : {}) })
  }
  forget(nodeId: string): void { this.entries.delete(nodeId) }
  health(nodeId: string): CollabHealth | undefined {
    const entry = this.entries.get(nodeId)
    return entry?.recoveringUntil !== undefined && this.clock.now() < entry.recoveringUntil ? { state: 'recovering', since: entry.record.at, detail: '恢复待核验' } : entry?.record.health
  }
  delivery(nodeId: string): CollabInspectionDelivery | undefined {
    const entry = this.entries.get(nodeId)
    return entry?.unconfirmed ?? entry?.record.deliveries?.find(row => row.state !== 'accepted') ?? entry?.record.deliveries?.at(-1)
  }
  snapshot() {
    return this.lastPass && { at: this.lastFullPassAt, lastAttemptAt: this.lastAttemptAt, lastFullPassAt: this.lastFullPassAt, lastPass: this.lastPass }
  }
  async tick(nodes: readonly InspectionNode[], options: InspectionOptions = {}): Promise<void> {
    const now = options.attemptedAt ?? this.clock.now(), health = new Map<string, CollabHealth | undefined>(), byId = new Map(nodes.map(node => [node.id, node]))
    const failedNodes = [...options.failedNodes ?? []], failedTrees = [...options.failedTrees ?? []], signal = options.signal
    this.lastAttemptAt = now
    let inspected = 0
    const bound = <T>(run: (signal: AbortSignal) => Promise<T>) => inspectionDeadline(this.limits.inspectionOperationMs ?? 5000, signal, run)
    try {
      for (const node of nodes) {
        signal?.throwIfAborted()
        if (!this.entries.has(node.id)) this.restore(node.id, [])
        const entry = this.entries.get(node.id)!
        health.set(node.id, entry.recoveringUntil !== undefined && now < entry.recoveringUntil ? { state: 'recovering', since: entry.record.at } : classifyInspection(node.evidence, node.kind, now, this.limits))
      }
      for (const node of nodes) {
        signal?.throwIfAborted()
        const entry = this.entries.get(node.id)!, nextHealth = health.get(node.id)
        if (nextHealth?.state === 'recovering') continue
        entry.recoveringUntil = undefined
        const abnormal = nextHealth?.state === 'abnormal', old = entry.record, continuing = abnormal && old.active
        const episode = old.episode + (abnormal && !old.active ? 1 : 0), reportedTo = continuing ? [...old.reportedTo] : []
        const deliveries = continuing ? [...old.deliveries ?? []] : []
        let stage: CollabInspectionFailure['stage'] = 'persist'
        try {
          let parentId = node.parentId
          const visited = new Set<string>([node.id])
          while (parentId && health.get(parentId)?.state === 'abnormal' && !visited.has(parentId)) { visited.add(parentId); parentId = byId.get(parentId)?.parentId }
          let newEffect: string | undefined
          if (abnormal && node.parentId && (!parentId || !byId.has(parentId) || visited.has(parentId))) failedNodes.push({ id: node.id, stage: 'observe', reasonCode: 'recipient-unverified' })
          if (abnormal && parentId && byId.has(parentId) && !visited.has(parentId) && !reportedTo.includes(parentId) && !deliveries.some(row => row.recipientId === parentId)) {
            newEffect = effectFor(node.id, episode, parentId)
            deliveries.push({ state: 'pending', recipientId: parentId, effectId: newEffect })
          }
          let record: InspectionRecord = { schemaVersion: 1, nodeId: node.id, episode, active: abnormal, at: now, ...(nextHealth ? { health: nextHealth } : {}), reportedTo, ...(deliveries.length ? { deliveries } : {}) }
          if (old.active !== record.active || old.episode !== episode || JSON.stringify(old.health) !== JSON.stringify(record.health) || newEffect) {
            await bound(operationSignal => this.sink.persist(node.id, record, operationSignal))
            signal?.throwIfAborted()
          }
          entry.record = record; entry.unconfirmed = undefined
          for (const delivery of deliveries) {
            if (delivery.state === 'accepted') continue
            const { recipientId, effectId } = delivery
            if (!byId.has(recipientId)) {
              failedNodes.push({ id: node.id, stage: 'lookup', reasonCode: 'recipient-unverified' })
              continue
            }
            entry.unconfirmed = { ...delivery, state: 'unknown', reasonCode: 'receipt-unconfirmed' }
            stage = 'lookup'
            let receipt: InspectionReceipt = effectId === newEffect ? { state: 'not-admitted' }
              : await bound(operationSignal => this.sink.lookup(recipientId, effectId, operationSignal))
            if (receipt.state === 'unknown' && delivery.reasonCode === 'not-admitted') receipt = { state: 'not-admitted' }
            signal?.throwIfAborted()
            if (receipt.state === 'not-admitted') {
              stage = 'deliver'
              receipt = this.sending.has(effectId) ? { state: 'unknown' } : await bound(async operationSignal => {
                const time = new Date(now).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
                const minutes = Math.floor((now - (nextHealth?.since ?? now)) / 60000)
                this.sending.add(effectId)
                try { return await this.sink.deliver(node.id, recipientId, `[巡检异常 ${time}] “${node.label}”（${node.kind}）已 ${minutes} 分钟：${nextHealth?.detail}。最后动作：${node.evidence.lastAction}。`, effectId, operationSignal) }
                finally { this.sending.delete(effectId) }
              })
              signal?.throwIfAborted()
            }
            const next: CollabInspectionDelivery = receipt.state === 'accepted' ? { recipientId, effectId, state: 'accepted', messageId: receipt.messageId }
              : { recipientId, effectId, state: receipt.state === 'not-admitted' ? 'pending' : 'unknown', reasonCode: receipt.state === 'not-admitted' ? 'not-admitted' : 'receipt-unconfirmed' }
            if (JSON.stringify(next) !== JSON.stringify(delivery)) {
              stage = 'persist'
              const updated: InspectionRecord = { ...record, deliveries: record.deliveries?.map(row => row.effectId === effectId ? next : row),
                reportedTo: receipt.state === 'accepted' ? [...new Set([...record.reportedTo, recipientId])] : record.reportedTo }
              await bound(operationSignal => this.sink.persist(node.id, updated, operationSignal))
              entry.record = record = updated
            }
            entry.unconfirmed = undefined
            if (receipt.state !== 'accepted') failedNodes.push({ id: node.id, stage: 'deliver', reasonCode: next.reasonCode ?? 'receipt-unconfirmed' })
          }
          inspected++
        } catch (error) {
          if (signal?.aborted) throw signal.reason
          failedNodes.push(inspectionFailure(node.id, stage, error))
        }
      }
      const status = failedNodes.length || failedTrees.length ? 'partial' : 'full'
      if (status === 'full') this.lastFullPassAt = now
      this.lastPass = { status, inspected, ...(failedNodes.length ? { failedNodes } : {}), ...(failedTrees.length ? { failedTrees } : {}) }
    } catch (error) {
      this.lastPass = { status: signal?.aborted ? 'cancelled' : 'partial', inspected, ...(failedNodes.length ? { failedNodes } : {}), ...(failedTrees.length ? { failedTrees } : {}) }
      throw error
    }
  }
}
