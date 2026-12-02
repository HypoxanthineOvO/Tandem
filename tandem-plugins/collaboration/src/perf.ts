/** Bounded lightweight cold summaries and linear inspection record grouping. */
import { mkdir, readFile, stat, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent'
import type { CollabNode, CollabQuestion, CollabTaskValidation } from './collab-snapshot.ts'
import { object, type ObservedEvent } from './util.ts'
export interface ColdSummary {
  revision: string; header: SessionHeader; children: SubagentCatalogEntry[]
  node: CollabNode; lastActivity: number; settled: boolean; attention: boolean
  inspections: ObservedEvent[]
  externalNodes?: Record<string, CollabNode>
  questions?: CollabQuestion[]
  factEvents?: ObservedEvent[]
  taskEvidence?: { rootId: string; revision: number; subtasks: { id: string; childId?: string; status: string; dependsOn: string[] }[] }
  taskValidation?: CollabTaskValidation
}
/** Group once, including records carried by writable ancestors. Never evaluate a warm node's provider. */
export async function inspectionGroups(sources: readonly { id: string; events: readonly ObservedEvent[] }[], needed: ReadonlySet<string>, allowed?: ReadonlyMap<string, ReadonlySet<string>>): Promise<Map<string, ObservedEvent[]>> {
  const groups = new Map<string, ObservedEvent[]>()
  let visited = 0
  for (const source of sources) {
    // One own event establishes restart recovery; only the latest valid episode is needed.
    if (needed.has(source.id) && source.events.length) groups.set(source.id, [...groups.get(source.id) ?? [], source.events[0]!])
    for (const event of source.events) {
      if (event.type === 'plugin:hypo-collab/inspection') {
        const target = object(event.data).nodeId
        if (typeof target === 'string' && needed.has(target) && (!allowed?.has(target) || allowed.get(target)!.has(source.id))) {
          const list = groups.get(target) ?? []; list.push(event); groups.set(target, list)
        }
      }
      if (++visited % 2048 === 0) await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
  return groups
}
/** Conservative admission: unknown or responsible sessions never become inactive. */
export function isInactive(summary: ColdSummary, now: number, age: number, protectedNode: boolean): boolean {
  return !protectedNode && summary.settled && !summary.attention && now - summary.lastActivity >= age
}
/**
 * Derived-state semantics of the folded summaries. Bump when the display rules
 * change (e.g. ordinary turn ends no longer read as completion): older files
 * are ignored wholesale and rebuilt from the authoritative logs, never migrated.
 */
const COLD_INDEX_VERSION = 3
const COLD_INDEX_FILE = 'cold-index-v3.json'
const MAX_INDEX_BYTES = 4 * 1024 * 1024
const INDEX_FLUSH_INTERVAL_MS = 15_000
/** Disposable derived metadata, revision-checked by the caller before every use. */
export class ColdIndex {
  readonly rows = new Map<string, ColdSummary>()
  private ready?: Promise<void>
  private writes: Promise<void> = Promise.resolve()
  private dirty = false
  private lastFlush = -Infinity
  constructor(private readonly directory: string, private readonly capacity: number) {}
  async load(): Promise<void> {
    return this.ready ??= (async () => {
      let value: unknown
      try {
        const file = join(this.directory, COLD_INDEX_FILE)
        if ((await stat(file)).size > MAX_INDEX_BYTES) return
        value = JSON.parse(await readFile(file, 'utf8'))
      }
      catch (error) { if (object(error).code === 'ENOENT' || error instanceof SyntaxError) return; throw error }
      const data = object(value)
      if (data.version !== COLD_INDEX_VERSION || !Array.isArray(data.rows)) return
      const pendingIds = [...this.rows.keys()]
      for (const raw of data.rows.slice(-this.capacity)) {
        const row = object(raw), header = object(row.header), node = object(row.node)
        if (typeof header.id !== 'string' || (row.revision !== undefined && typeof row.revision !== 'string') || typeof row.lastActivity !== 'number' || typeof row.settled !== 'boolean' || typeof row.attention !== 'boolean' || !Array.isArray(row.children) || !Array.isArray(row.inspections) || node.id !== header.id) continue
        // Restored rows are topology hints. A fresh observation supplies their histories and revision.
        const { factEvents, inspections, ...hint } = raw as ColdSummary
        if (factEvents !== undefined || inspections.length > 0) this.dirty = true
        if (!this.rows.has(header.id)) this.rows.set(header.id, { ...hint, inspections: [], revision: '' })
      }
      for (const id of pendingIds) { const row = this.rows.get(id)!; this.rows.delete(id); this.rows.set(id, row) }
      while (this.rows.size > this.capacity) this.rows.delete(this.rows.keys().next().value!)
    })().catch(error => { this.ready = undefined; throw error })
  }
  put(row: ColdSummary): void {
    this.rows.delete(row.header.id); this.rows.set(row.header.id, row); this.dirty = true
    while (this.rows.size > this.capacity) this.rows.delete(this.rows.keys().next().value!)
  }
  async flushIfDue(now = performance.now()): Promise<void> {
    await this.load()
    if (!this.dirty || now - this.lastFlush < INDEX_FLUSH_INTERVAL_MS) return
    this.lastFlush = now
    await this.flush()
  }
  flush(): Promise<void> {
    this.writes = this.writes.catch(() => { /* The next checkpoint retries a failed disposable index write. */ }).then(async () => {
      await this.load()
      if (!this.dirty) return
      this.dirty = false
      const head = `{"version":${COLD_INDEX_VERSION},"rows":[`
      const tail = ']}'
      const rows: string[] = []
      let bytes = Buffer.byteLength(head + tail), deadline = performance.now() + 10
      for (const { revision: _revision, factEvents: _facts, inspections: _inspections, ...hint } of [...this.rows.values()].reverse()) {
        const row = JSON.stringify({ ...hint, inspections: [] })
        const size = Buffer.byteLength(row) + Number(rows.length > 0)
        if (bytes + size <= MAX_INDEX_BYTES) { rows.push(row); bytes += size }
        if (performance.now() >= deadline) { await new Promise<void>(resolve => setImmediate(resolve)); deadline = performance.now() + 10 }
      }
      await mkdir(this.directory, { recursive: true })
      const target = join(this.directory, COLD_INDEX_FILE), temporary = target + '.tmp'
      await writeFile(temporary, head + rows.reverse().join(',') + tail); await rename(temporary, target)
    }).catch(error => { this.dirty = true; throw error })
    return this.writes
  }
}
