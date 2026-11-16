/** Mechanical episode transitions with durable replay and stable delivery effects. */
import type { CollabHealth } from './collab-snapshot.ts'
import type { Clock } from './clock.ts'
import type { Position } from './authority.ts'
import { classifyInspection, type InspectionEvidence, type InspectionLimits } from './inspection-fold.ts'
import { object, type ObservedEvent } from './util.ts'
export interface InspectionRecord { schemaVersion: 1; nodeId: string; episode: number; active: boolean; at: number; health?: CollabHealth; reportedTo: string[] }
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:agent-teams/inspection': InspectionRecord } }
interface Entry { record: InspectionRecord; recoveringUntil?: number }
export interface InspectionNode { id: string; parentId?: string; label: string; kind: Position; evidence: InspectionEvidence }
export interface InspectionSink {
  persist(nodeId: string, record: InspectionRecord): Promise<void>
  deliver(nodeId: string, recipientId: string, message: string, effectId: string): Promise<void>
}
export class Inspector {
  private readonly entries = new Map<string, Entry>()
  at?: number
  constructor(private readonly clock: Clock, private readonly limits: InspectionLimits, private readonly sink: InspectionSink) {}
  restore(nodeId: string, events: readonly ObservedEvent[]): void {
    if (this.entries.has(nodeId)) return
    let record: InspectionRecord = { schemaVersion: 1, nodeId, episode: 0, active: false, at: this.clock.now(), reportedTo: [] }
    for (const event of events) {
      if (event.type !== 'plugin:agent-teams/inspection') continue
      const row = object(event.data)
      if (row.schemaVersion !== 1 || row.nodeId !== nodeId || !Number.isSafeInteger(row.episode) || (row.episode as number) < 0 || typeof row.active !== 'boolean' || typeof row.at !== 'number'
        || !Array.isArray(row.reportedTo) || !row.reportedTo.every(id => typeof id === 'string')) continue
      const h = object(row.health)
      const health: CollabHealth | undefined = ['working','waiting','retrying','network','abnormal','recovering'].includes(String(h.state)) ? { state: h.state as CollabHealth['state'], ...(typeof h.since === 'number' ? { since: h.since } : {}), ...(typeof h.detail === 'string' ? { detail: h.detail } : {}) } : undefined
      record = { schemaVersion: 1, nodeId, episode: row.episode as number, active: row.active, at: row.at, reportedTo: row.reportedTo, ...(health ? { health } : {}) }
    }
    this.entries.set(nodeId, { record, ...(events.length ? { recoveringUntil: this.clock.now() + this.limits.recoveringMs } : {}) })
  }
  forget(nodeId: string): void { this.entries.delete(nodeId) }
  health(nodeId: string): CollabHealth | undefined {
    const entry = this.entries.get(nodeId)
    return entry?.recoveringUntil !== undefined && this.clock.now() < entry.recoveringUntil ? { state: 'recovering', since: entry.record.at, detail: '恢复待核验' } : entry?.record.health
  }
  async tick(nodes: readonly InspectionNode[]): Promise<void> {
    const now = this.clock.now(), health = new Map<string, CollabHealth | undefined>()
    for (const node of nodes) {
      if (!this.entries.has(node.id)) this.restore(node.id, [])
      const entry = this.entries.get(node.id)!
      health.set(node.id, entry.recoveringUntil !== undefined && now < entry.recoveringUntil ? { state: 'recovering', since: entry.record.at } : classifyInspection(node.evidence, node.kind, now, this.limits))
    }
    for (const node of nodes) {
      const entry = this.entries.get(node.id), nextHealth = health.get(node.id)
      if (!entry || nextHealth?.state === 'recovering') continue
      entry.recoveringUntil = undefined
      const abnormal = nextHealth?.state === 'abnormal', old = entry.record
      const record: InspectionRecord = { schemaVersion: 1, nodeId: node.id, episode: old.episode + (abnormal && !old.active ? 1 : 0), active: abnormal, at: now,
        ...(nextHealth ? { health: nextHealth } : {}), reportedTo: abnormal && old.active ? [...old.reportedTo] : [] }
      let parentId = node.parentId
      const visited = new Set<string>([node.id])
      while (parentId && health.get(parentId)?.state === 'abnormal' && !visited.has(parentId)) { visited.add(parentId); parentId = nodes.find(n => n.id === parentId)?.parentId }
      const recipient = abnormal && parentId && !visited.has(parentId) ? parentId : undefined
      // Persist a new episode BEFORE delivery. Native sendMessage effectId bridges a crash before the acceptance receipt.
      const changed = old.active !== record.active || old.episode !== record.episode || JSON.stringify(old.health) !== JSON.stringify(record.health)
      if (changed) { await this.sink.persist(node.id, record); entry.record = record }
      if (recipient && !record.reportedTo.includes(recipient)) {
        const time = new Date(now).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
        const minutes = Math.floor((now - (nextHealth?.since ?? now)) / 60000)
        await this.sink.deliver(node.id, recipient, `[巡检异常 ${time}] “${node.label}”（${node.kind}）已 ${minutes} 分钟：${nextHealth?.detail}。最后动作：${node.evidence.lastAction}。`, `hypo-inspection:${node.id}:${record.episode}:${recipient}`)
        record.reportedTo.push(recipient)
        await this.sink.persist(node.id, record)
        entry.record = record
      } else if (!changed) entry.record = record
    }
    this.at = now
  }
}
