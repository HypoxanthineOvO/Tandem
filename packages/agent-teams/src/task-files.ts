/** Validated Manager task files; malformed writes retain the last accepted card. */
import { createHash } from 'node:crypto'
import { mkdir, open, lstat, realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import type { CollabTaskCard, CollabArtifact } from './collab-snapshot.ts'
import { object } from './util.ts'
export interface TaskFields {
  schemaVersion: 1; rootSessionId: string; sessionId: string; revision: number
  status: CollabTaskCard['status']; goal: string; acceptance: string[]
  subtasks: { id: string; title: string; childId?: string; status: CollabTaskCard['status']; dependsOn: string[] }[]
  artifacts: CollabArtifact[]; next: string
}
export interface TaskSnapshot { path: string; digest: string; revision: number; fields: TaskFields; observedAt: number; stale: boolean; error?: string }
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:agent-teams/task-snapshot': TaskSnapshot } }
const statuses = new Set(['pending', 'in_progress', 'blocked', 'completed', 'failed'])
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.length <= 256 && value.every(item => typeof item === 'string' && item.length <= 8192) }
/** Parse a bounded YAML frontmatter document and reject foreign identities or invalid dependencies. */
export function parseTask(content: string, rootSessionId: string, sessionId: string): TaskFields {
  if (Buffer.byteLength(content) > 262144) throw new Error('TASK.md exceeds 256 KiB')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match) throw new Error('TASK.md needs YAML frontmatter')
  const doc = parseDocument(match[1], { uniqueKeys: true })
  if (doc.errors.length) throw new Error('invalid YAML frontmatter')
  const row = object(doc.toJS({ maxAliasCount: 0 }))
  if (row.schemaVersion !== 1 || row.rootSessionId !== rootSessionId || row.sessionId !== sessionId
    || !Number.isSafeInteger(row.revision) || (row.revision as number) < 0 || !statuses.has(String(row.status))
    || typeof row.goal !== 'string' || row.goal.length > 16384 || !strings(row.acceptance) || typeof row.next !== 'string'
    || !Array.isArray(row.subtasks) || row.subtasks.length > 256 || !Array.isArray(row.artifacts) || row.artifacts.length > 256) throw new Error('invalid TASK.md fields or session identity')
  const subtasks = row.subtasks.map(item => {
    const s = object(item)
    // title and dependsOn are optional for the writing model: a missing title shows the id, a missing dependsOn means none.
    if (typeof s.id !== 'string' || !s.id || (s.title !== undefined && typeof s.title !== 'string') || !statuses.has(String(s.status))
      || (s.dependsOn !== undefined && !strings(s.dependsOn)) || (s.childId !== undefined && typeof s.childId !== 'string')) throw new Error('invalid subtask')
    return { id: s.id, title: typeof s.title === 'string' && s.title ? s.title : s.id, ...(typeof s.childId === 'string' ? { childId: s.childId } : {}), status: s.status as CollabTaskCard['status'], dependsOn: (s.dependsOn as string[] | undefined) ?? [] }
  })
  const ids = new Set(subtasks.map(s => s.id))
  if (ids.size !== subtasks.length || subtasks.some(s => s.dependsOn.some(id => !ids.has(id) || id === s.id))) throw new Error('invalid subtask dependencies')
  const visited = new Set<string>(), visiting = new Set<string>()
  const visit = (id: string): void => { if (visiting.has(id)) throw new Error('cyclic subtask dependencies'); if (visited.has(id)) return; visiting.add(id); for (const dep of subtasks.find(s => s.id === id)!.dependsOn) visit(dep); visiting.delete(id); visited.add(id) }
  for (const id of ids) visit(id)
  const artifacts = row.artifacts.map(item => { const a = object(item); if (typeof a.label !== 'string' || (a.path !== undefined && typeof a.path !== 'string')) throw new Error('invalid artifact'); return { label: a.label, ...(typeof a.path === 'string' ? { path: a.path } : {}) } })
  return { schemaVersion: 1, rootSessionId, sessionId, revision: row.revision as number, status: row.status as CollabTaskCard['status'], goal: row.goal, acceptance: row.acceptance, subtasks, artifacts, next: row.next }
}
export function taskCard(snapshot: TaskSnapshot): CollabTaskCard {
  const f = snapshot.fields
  return { goal: f.goal, acceptance: f.acceptance, status: f.status, artifacts: f.artifacts,
    ...(f.subtasks.length ? { progress: { done: f.subtasks.filter(s => s.status === 'completed').length, total: f.subtasks.length, source: 'task-card' as const } } : {}),
    source: { path: snapshot.path, revision: f.revision, observedAt: snapshot.observedAt }, stale: snapshot.stale }
}
export function restoreTask(session: Session): TaskSnapshot | undefined {
  for (const event of [...session.snapshotEvents(session.inheritedEventCount)].reverse()) {
    if (String(event.type).replace(/^plugin:(?:vsp|hypo-collab)\//, 'plugin:agent-teams/') !== 'plugin:agent-teams/task-snapshot') continue
    const row = object(event.data)
    try { const fields = parseTask('---\n' + stringify(row.fields) + '---\n', String(object(row.fields).rootSessionId), session.id)
      if (typeof row.path === 'string' && typeof row.digest === 'string' && typeof row.observedAt === 'number' && typeof row.stale === 'boolean') return { path: row.path, digest: row.digest, revision: fields.revision, fields, observedAt: row.observedAt, stale: row.stale }
    } catch (_error) { /* Ignore unvalidated plugin-owned records, not the previous valid snapshot. */ }
  }
  return undefined
}
export class TaskFiles {
  private readonly work = new WeakMap<Session, Promise<TaskSnapshot | undefined>>()
  constructor(readonly dataDir: string, private readonly now: () => number) {}
  path(root: string, manager: string): string {
    for (const id of [root, manager]) if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(id)) throw new Error('invalid session id for task file')
    return join(resolve(this.dataDir), root, manager, 'TASK.md')
  }
  async initialize(session: Session, root: string): Promise<void> {
    const path = this.path(root, session.id), directory = join(path, '..')
    await mkdir(directory, { recursive: true })
    const base = await realpath(this.dataDir), actual = await realpath(directory)
    if (!actual.startsWith(base + sep)) throw new Error('task directory escapes collaboration dataDir')
    const fields: TaskFields = { schemaVersion: 1, rootSessionId: root, sessionId: session.id, revision: 0, status: 'pending', goal: '', acceptance: [], subtasks: [], artifacts: [], next: '' }
    try { const file = await open(path, 'wx', 0o600); try { await file.writeFile('---\n' + stringify(fields) + '---\n\n## 关键决定\n\n## 子任务状态\n\n## 产物\n\n## 下一步\n'); await file.sync() } finally { await file.close() } }
    catch (error) { if (object(error).code !== 'EEXIST') throw error }
    await this.refresh(session, root)
  }
  refresh(session: Session, root: string): Promise<TaskSnapshot | undefined> {
    const pending = this.work.get(session) ?? Promise.resolve(undefined)
    const next = pending.catch(() => undefined).then(() => this.read(session, root))
    this.work.set(session, next)
    return next
  }
  private async read(session: Session, root: string): Promise<TaskSnapshot | undefined> {
    const previous = restoreTask(session), path = this.path(root, session.id)
    let snapshot: TaskSnapshot
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.size > 262144) throw new Error('TASK.md must be a regular file under 256 KiB')
      const base = await realpath(this.dataDir), actual = await realpath(path)
      if (!actual.startsWith(base + sep)) throw new Error('TASK.md escapes collaboration dataDir')
      const handle = await open(path, 'r'); let content: string
      try { const bytes = Buffer.alloc(262145); const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0); content = bytes.subarray(0, bytesRead).toString('utf8') } finally { await handle.close() }
      const fields = parseTask(content, root, session.id), digest = createHash('sha256').update(content).digest('hex')
      if (previous && fields.revision < previous.revision) throw new Error('task revision moved backwards')
      if (previous && fields.revision === previous.revision && digest !== previous.digest) throw new Error('increase task revision when changing TASK.md')
      if (previous && digest === previous.digest && !previous.stale) return previous
      snapshot = { path, digest, revision: fields.revision, fields, observedAt: this.now(), stale: false }
    } catch (error) {
      if (!previous) return undefined
      if (previous.stale) return previous
      snapshot = { ...previous, stale: true, observedAt: this.now(), error: error instanceof Error ? error.message : 'TASK.md read failed' }
    }
    appendPluginRecord(session, 'plugin:agent-teams/task-snapshot', snapshot)
    return snapshot
  }
}
