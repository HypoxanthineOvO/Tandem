/** Validated delegated task files; malformed writes retain the last accepted card. */
import { mkdir, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import type { CollabTaskValidation, CollabTaskCard, CollabArtifact } from './collab-snapshot.ts'
import { object } from './util.ts'
import { InvalidTaskFact, parseTaskV2, TASK_V2_KEYS, type TaskV2Facts } from './task-v2.ts'
import { TASK_BYTES, MANAGED_TASK_BYTES, TaskDigestPattern, readTaskBytes, taskDigest, taskRequestFingerprint, readIntent, replaceTaskFields, replaceTaskFile, syncTaskDirectory, type TaskUpdateRequest, type TaskUpdateResult } from './task-cas.ts'
export interface TaskFields extends TaskV2Facts {
  schemaVersion: 1 | 2; rootSessionId: string; sessionId: string; revision: number
  status: CollabTaskCard['status']; goal: string; acceptance: string[]
  subtasks: { id: string; title: string; childId?: string; status: CollabTaskCard['status']; dependsOn: string[] }[]
  artifacts: CollabArtifact[]; next: string
}
interface AcceptedTask { path: string; digest: string; revision: number; fields: TaskFields; observedAt: number; stale: boolean }
export interface TaskSnapshot extends AcceptedTask { validation?: CollabTaskValidation }
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap {
  'plugin:hypo-collab/task-snapshot': AcceptedTask
  'plugin:hypo-collab/task-validation': CollabTaskValidation
} }
const statuses = ['pending', 'in_progress', 'blocked', 'completed', 'failed'] as const
const failureCodes = ['too-large', 'missing-frontmatter', 'invalid-yaml', 'invalid-identity', 'invalid-fields', 'expected-array', 'expected-object', 'expected-string', 'too-many-items', 'invalid-subtask', 'invalid-subtask-dependencies', 'invalid-child-ownership', 'cyclic-subtask-dependencies', 'revision-regressed', 'revision-not-increased', 'read-failed', 'schema-regressed', 'unverified-source'] as const
type FailureCode = typeof failureCodes[number]
function revision(value: unknown): number | undefined { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined }
class TaskValidationError extends Error {
  constructor(readonly reasonCode: FailureCode, readonly seenRevision?: number, readonly fieldPath?: string, message: string = reasonCode, readonly actualBytes?: number, readonly maxBytes?: number, readonly allowedValues?: readonly string[]) { super(message) }
}

function parseStatus(value: unknown, seenRevision: number, fieldPath: string, code: 'invalid-fields' | 'invalid-subtask'): CollabTaskCard['status'] {
  const status = statuses.find(item => item === value)
  if (status === undefined) throw new TaskValidationError(code, seenRevision, fieldPath, `Use one of ${statuses.join(', ')}.`, undefined, undefined, statuses)
  return status
}

function boundedArray(value: unknown, seenRevision: number, path: string, code: 'invalid-fields' | 'invalid-subtask', items: 'strings' | 'subtask objects'): unknown[] {
  if (!Array.isArray(value) || value.length > 256) throw new TaskValidationError(code, seenRevision, path, `Use an array of at most 256 ${items}.`)
  return value
}

function stringList(value: unknown, seenRevision: number, path: string, code: 'invalid-fields' | 'invalid-subtask'): string[] {
  return boundedArray(value, seenRevision, path, code, 'strings').map((item, index) => {
    if (typeof item !== 'string' || item.length > 8192) throw new TaskValidationError(code, seenRevision, `${path}[${index}]`, 'Use a string of at most 8192 characters.')
    return item
  })
}

// Each field's example and optionality drive both the object parser and the Manager examples.
const artifactFields = {
  label: { optional: false, example: '验收报告', withoutPath: '交付说明' },
  path: { optional: true, example: 'reports/check.md' },
} satisfies Record<keyof CollabArtifact, { optional: boolean; example: string; withoutPath?: string }>
const artifactEntries = Object.entries(artifactFields)
const examples = [
  Object.fromEntries(artifactEntries.map(([key, field]) => [key, field.example])),
  Object.fromEntries(artifactEntries.filter(([, field]) => !field.optional).map(([key, field]) => [key, 'withoutPath' in field ? field.withoutPath : field.example])),
]
const artifactExample = '```yaml\n' + stringify({ artifacts: examples }).trimEnd() + '\n```'

function parseArtifacts(value: unknown, seenRevision: number): CollabArtifact[] {
  if (!Array.isArray(value)) throw new TaskValidationError('expected-array', seenRevision, 'artifacts', 'Use an array of artifact objects.')
  if (value.length > 256) throw new TaskValidationError('too-many-items', seenRevision, 'artifacts', 'Use at most 256 artifacts.')
  return value.map((item, index) => {
    const field = `artifacts[${index}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new TaskValidationError('expected-object', seenRevision, field, 'Use an object with a label and an optional path.')
    const row = object(item)
    for (const [key, descriptor] of artifactEntries) {
      if (typeof row[key] !== 'string' && !(descriptor.optional && row[key] === undefined)) {
        throw new TaskValidationError('expected-string', seenRevision, `${field}.${key}`, 'Use a string.')
      }
    }
    return { label: row.label as string, ...(typeof row.path === 'string' ? { path: row.path } : {}) }
  })
}

/** The same artifact instructions appear in new files and every Manager's recorded prompt. */
export const taskArtifactGuide = 'artifacts 为空写 []。有产物时，每项写对象，label 必填，path 可省略；不能写成字符串，也不要把示例当成实际产物。\n' + artifactExample

/**
 * Parse bounded YAML frontmatter; failures identify the field and attributable revision without returning input values.
 * @param content - the complete task file.
 * @param rootSessionId - the verified collaboration root.
 * @param sessionId - the delegated session that owns the card.
 * @returns the accepted task fields.
 */
export function parseTask(content: string, rootSessionId: string, sessionId: string): TaskFields {
  const bytes = Buffer.byteLength(content)
  if (bytes > TASK_BYTES) throw new TaskValidationError('too-large', undefined, 'card', 'too-large', bytes, TASK_BYTES)
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match) throw new TaskValidationError('missing-frontmatter')
  const doc = parseDocument(match[1], { uniqueKeys: true })
  if (doc.errors.length) throw new TaskValidationError('invalid-yaml')
  let row: Record<string, unknown>
  try { row = object(doc.toJS({ maxAliasCount: 0 })) } catch (_error) { throw new TaskValidationError('invalid-yaml') }
  if ((row.schemaVersion !== 1 && row.schemaVersion !== 2) || row.rootSessionId !== rootSessionId || row.sessionId !== sessionId) throw new TaskValidationError('invalid-identity')
  const seenRevision = revision(row.revision)
  if (seenRevision === undefined) throw new TaskValidationError('invalid-fields', undefined, 'revision', 'Use a nonnegative safe integer.')
  if (row.schemaVersion === 2 && bytes > MANAGED_TASK_BYTES) throw new TaskValidationError('too-large', seenRevision, 'card', 'too-large', bytes, MANAGED_TASK_BYTES)
  const status = parseStatus(row.status, seenRevision, 'status', 'invalid-fields')
  if (typeof row.goal !== 'string' || row.goal.length > 16384) throw new TaskValidationError('invalid-fields', seenRevision, 'goal', 'Use a string of at most 16384 characters.')
  const acceptance = stringList(row.acceptance, seenRevision, 'acceptance', 'invalid-fields')
  if (typeof row.next !== 'string') throw new TaskValidationError('invalid-fields', seenRevision, 'next', 'Use a string. Use an empty string if there is no next step.')
  const subtaskRows = boundedArray(row.subtasks, seenRevision, 'subtasks', 'invalid-fields', 'subtask objects')
  const artifacts = parseArtifacts(row.artifacts, seenRevision)
  const subtasks = subtaskRows.map((item, index) => {
    const field = `subtasks[${index}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new TaskValidationError('invalid-subtask', seenRevision, field, 'Use a subtask object with an id and status.')
    const s = object(item)
    if (typeof s.id !== 'string' || !s.id) throw new TaskValidationError('invalid-subtask', seenRevision, `${field}.id`, 'Use a nonempty string.')
    for (const key of ['title', 'childId']) {
      if (s[key] !== undefined && typeof s[key] !== 'string') throw new TaskValidationError('invalid-subtask', seenRevision, `${field}.${key}`, 'Use a string or omit this field.')
    }
    const status = parseStatus(s.status, seenRevision, `${field}.status`, 'invalid-subtask')
    const dependsOn = s.dependsOn === undefined ? [] : stringList(s.dependsOn, seenRevision, `${field}.dependsOn`, 'invalid-subtask')
    return { id: s.id, title: typeof s.title === 'string' && s.title ? s.title : s.id, ...(typeof s.childId === 'string' ? { childId: s.childId } : {}), status, dependsOn }
  })
  const ids = new Set(subtasks.map(s => s.id))
  if (ids.size !== subtasks.length || subtasks.some(s => s.dependsOn.some(id => !ids.has(id) || id === s.id))) throw new TaskValidationError('invalid-subtask-dependencies', seenRevision, 'subtasks')
  const visited = new Set<string>(), visiting = new Set<string>()
  const visit = (id: string): void => { if (visiting.has(id)) throw new TaskValidationError('cyclic-subtask-dependencies', seenRevision, 'subtasks'); if (visited.has(id)) return; visiting.add(id); for (const dep of subtasks.find(s => s.id === id)!.dependsOn) visit(dep); visiting.delete(id); visited.add(id) }
  for (const id of ids) visit(id)
  let facts: TaskV2Facts = {}
  if (row.schemaVersion === 2) {
    try { facts = parseTaskV2(row) }
    catch (error) {
      if (error instanceof InvalidTaskFact) throw new TaskValidationError(error.reasonCode, seenRevision, error.fieldPath, error.message)
      throw error
    }
  }
  return { ...facts, schemaVersion: row.schemaVersion, rootSessionId, sessionId, revision: seenRevision, status, goal: row.goal, acceptance, subtasks, artifacts, next: row.next }
}
function validRevision(task: AcceptedTask): CollabTaskValidation {
  return { status: 'valid', seenRevision: task.revision, lastValidRevision: task.revision, checkedAt: task.observedAt }
}
export function taskCard(snapshot: TaskSnapshot): CollabTaskCard & TaskV2Facts {
  const f = snapshot.fields
  const { confirmed, openIssues, rejected, baseline, nonNegotiables } = f
  return { ...(f.schemaVersion === 2 ? { confirmed, openIssues, rejected, baseline, nonNegotiables } : {}), goal: f.goal, acceptance: f.acceptance, status: f.status, artifacts: f.artifacts,
    ...(f.subtasks.length ? { progress: { done: f.subtasks.filter(s => s.status === 'completed').length, total: f.subtasks.length, source: 'task-card' as const } } : {}),
    source: { path: snapshot.path, revision: f.revision, digest: snapshot.digest, observedAt: snapshot.observedAt }, stale: snapshot.stale,
    validation: snapshot.validation ?? (snapshot.stale
      ? { status: 'stale', lastValidRevision: f.revision, reasonCode: 'read-failed', checkedAt: snapshot.observedAt }
      : validRevision(snapshot)) }
}
function validationRecord(value: unknown): CollabTaskValidation | undefined {
  const row = object(value)
  if ((row.status !== 'invalid' && row.status !== 'stale') || typeof row.checkedAt !== 'number' || !Number.isFinite(row.checkedAt)) return undefined
  const seenRevision = revision(row.seenRevision), lastValidRevision = revision(row.lastValidRevision)
  const reasonCode = failureCodes.find(code => code === row.reasonCode)
  if (!reasonCode || (row.status === 'stale') !== (lastValidRevision !== undefined)) return undefined
  const fieldPath = typeof row.fieldPath === 'string' && /^(?:revision|card|status|goal|next|(?:acceptance|subtasks|artifacts|confirmed|openIssues|rejected|baseline|nonNegotiables)(?:\[\d{1,3}\])?(?:\.[A-Za-z]+(?:\[\d{1,3}\])?)?)$/.test(row.fieldPath) ? row.fieldPath : undefined
  return { status: row.status, reasonCode, checkedAt: row.checkedAt, ...(seenRevision !== undefined ? { seenRevision } : {}),
    ...(lastValidRevision !== undefined ? { lastValidRevision } : {}), ...(fieldPath !== undefined ? { fieldPath } : {}) }
}
function taskState(session: Session, excludedDigest?: string): { task?: TaskSnapshot; validation?: CollabTaskValidation } {
  let validation: CollabTaskValidation | undefined
  for (const event of [...session.snapshotEvents(session.inheritedEventCount)].reverse()) {
    if (String(event.type) === 'plugin:hypo-collab/task-validation') { validation ??= validationRecord(event.data); continue }
    if (String(event.type) !== 'plugin:hypo-collab/task-snapshot') continue
    const row = object(event.data)
    if (excludedDigest !== undefined && row.digest === excludedDigest) continue
    try {
      const fields = parseTask('---\n' + stringify(row.fields) + '---\n', String(object(row.fields).rootSessionId), session.id)
      if (typeof row.path === 'string' && typeof row.digest === 'string' && typeof row.observedAt === 'number' && typeof row.stale === 'boolean') {
        const current = validation?.status === 'stale' && validation.lastValidRevision === fields.revision ? validation : undefined
        return { task: { path: row.path, digest: row.digest, revision: fields.revision, fields, observedAt: row.observedAt, stale: row.stale || current !== undefined, ...(current ? { validation: current } : {}) }, validation: current }
      }
    } catch (_error) { /* An unvalidated record cannot replace the last accepted task. */ }
  }
  return validation?.status === 'invalid' ? { validation } : {}
}
export function restoreTask(session: Session): TaskSnapshot | undefined { return taskState(session).task }

/**
 * Project the accepted task and any later diagnostic for hot and cold tree reads.
 * @param session - task owner.
 * @returns the card, an invalid placeholder when the file has no baseline, or undefined if not observed.
 */
export function taskCardForSession(session: Session): CollabTaskCard | undefined {
  const { task, validation } = taskState(session)
  return task ? taskCard(task) : validation ? { goal: '', acceptance: [], status: 'pending', artifacts: [], validation } : undefined
}

/** Format only the validated coordinates of a rejected file, never its contents. */
export function taskValidationText(validation: CollabTaskValidation): string {
  return `${validation.status}; ${validation.fieldPath ? `field=${validation.fieldPath}; ` : ''}reason=${validation.reasonCode ?? 'read-failed'}; seenRevision=${validation.seenRevision ?? 'unknown'}; lastValidRevision=${validation.lastValidRevision ?? 'no-valid-snapshot'}`
}
export class TaskFiles {
  private readonly work = new Map<string, Promise<unknown>>()
  private readonly pendingSnapshots = new Map<string, TaskSnapshot>()
  private readonly pendingNative = new Set<string>()
  constructor(readonly dataDir: string, private readonly now: () => number) {}
  path(root: string, manager: string): string {
    for (const id of [root, manager]) if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(id)) throw new Error('invalid session id for task file')
    return join(resolve(this.dataDir), root, manager, 'TASK.md')
  }
  initialize(session: Session, root: string, goal = ''): Promise<TaskSnapshot | undefined> {
    const path = this.path(root, session.id), directory = dirname(path)
    return this.serialized(path, async () => {
      const fields: TaskFields = { schemaVersion: 2, rootSessionId: root, sessionId: session.id, revision: 0, status: goal ? 'in_progress' : 'pending', goal, acceptance: [], subtasks: [], artifacts: [], next: '' }
      await mkdir(directory, { recursive: true })
      const base = await realpath(this.dataDir), actual = await realpath(directory)
      if (!actual.startsWith(base + sep) || actual !== directory) throw new Error('invalid task directory')
      try {
        await using file = await open(path, 'wx', 0o600)
        await file.writeFile('---\n' + stringify(fields) + '---\n\n## 交接备注\n' + (session.header.agentPreset === 'manager' ? '\n## 产物\n\n' + taskArtifactGuide + '\n' : ''))
        await file.sync()
        await syncTaskDirectory(path)
      } catch (error) { if (object(error).code !== 'EEXIST') throw error }
      return this.read(session, root)
    })
  }
  /** A snapshot appended in memory but not successfully flushed is not a published card. */
  observed(session: Session): TaskSnapshot | undefined {
    const pending = this.pendingSnapshots.get(session.id)
    const task = taskState(session, pending?.digest).task
    if (!pending || !task) return task
    return { ...task, stale: true, validation: { status: 'stale', lastValidRevision: task.revision, seenRevision: pending.revision, checkedAt: pending.observedAt, reasonCode: 'snapshot-pending' } }
  }
  card(session: Session): CollabTaskCard | undefined {
    const pending = this.pendingSnapshots.get(session.id)
    if (!pending) return taskCardForSession(session)
    const task = this.observed(session)
    return task ? taskCard(task) : { goal: '', acceptance: [], status: 'pending', artifacts: [], validation: { status: 'invalid', seenRevision: pending.revision, checkedAt: pending.observedAt, reasonCode: 'snapshot-pending' } }
  }
  /** Identify task cards and receipts by lexical or provider-canonical target. */
  async managesPath(...paths: string[]): Promise<boolean> {
    return this.protectsPaths(paths, false)
  }
  /** Browser storage paths need an extra canonical check because they accept symlink aliases. */
  async protectsPath(path: string, includesDescendants: boolean): Promise<boolean> {
    if (await this.protectsPaths([path], includesDescendants)) return true
    let cursor = path
    const suffix: string[] = []
    for (;;) {
      try { return this.protectsPaths([join(await realpath(cursor), ...suffix)], includesDescendants) }
      catch (error) {
        if (object(error).code !== 'ENOENT') throw error
        const parent = dirname(cursor)
        if (parent === cursor) return false
        suffix.unshift(basename(cursor)); cursor = parent
      }
    }
  }
  private async protectsPaths(paths: string[], includesDescendants: boolean): Promise<boolean> {
    const normalize = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
    const match = (basePath: string, pathToCheck: string) => {
      const base = normalize(basePath), path = normalize(pathToCheck)
      if (includesDescendants && (base === path || base.startsWith(path + sep))) return true
      if (!path.startsWith(base + sep)) return false
      const fields = path.slice(base.length + 1).split(sep)
      if (includesDescendants && fields.length <= 2) return true
      return fields.length === 3 && (fields[2].toLowerCase() === 'task.md' || fields[2].toLowerCase() === 'task.md.update')
    }
    const local = resolve(this.dataDir)
    if (paths.some(path => match(local, path))) return true
    // No arbitrary path read for ordinary native writes: only task-looking paths use realpath.
    if (!includesDescendants && !paths.some(path => /^task\.md(?:\.update)?$/i.test(basename(path)))) return false
    let canonical: string
    try { canonical = await realpath(local) }
    catch (error) { if (object(error).code === 'ENOENT') return false; throw error }
    return canonical !== local && paths.some(path => match(canonical, path))
  }
  /** Validate and commit local writer bytes, or acknowledge a matching write after confirming its pending snapshot. */
  async mutateText(session: Session, root: string, content: string, verifyChild: (id: string) => Promise<boolean>, flush: () => Promise<boolean>, commit: (upgraded?: string) => Promise<void>, signal?: AbortSignal, acknowledgeCommitted?: () => void): Promise<void> {
    const path = this.path(root, session.id)
    await this.serialized(path, async () => {
      signal?.throwIfAborted()
      const base = await realpath(this.dataDir)
      let fields: TaskFields
      let committedContent = content
      let digest = taskDigest(content)
      const pending = this.pendingSnapshots.get(session.id)
      if (pending) {
        if (!this.pendingNative.has(session.id)) throw new Error('TASK.md 快照待确认；请用原 collab_update_task 请求补刷。')
        await this.checkpointNative(session, pending, base, flush)
        if (digest === pending.digest) {
          acknowledgeCommitted?.()
          return
        }
      }
      try {
        fields = parseTask(content, root, session.id)
        const current = await readTaskBytes(path, base), previous = restoreTask(session)
        const currentDigest = taskDigest(current)
        const currentFields = parseTask(current, root, session.id)
        if (previous && (currentFields.revision < previous.revision || currentFields.revision === previous.revision && currentDigest !== previous.digest)) {
          throw new TaskValidationError('revision-not-increased', currentFields.revision, 'revision')
        }
        if (digest !== currentDigest && fields.revision <= currentFields.revision) throw new TaskValidationError('revision-not-increased', fields.revision, 'revision')
        if (digest !== currentDigest && fields.schemaVersion === 1 && currentFields.schemaVersion === 2) throw new TaskValidationError('schema-regressed', fields.revision, 'card')
        if (digest !== currentDigest && fields.schemaVersion === 1) {
          committedContent = replaceTaskFields(content, { ...fields, schemaVersion: 2 })
          fields = parseTask(committedContent, root, session.id)
          digest = taskDigest(committedContent)
        }
        this.verifySources(session, fields)
        const children = new Set<string>()
        for (const [index, child] of fields.subtasks.entries()) {
          if (child.childId === undefined) continue
          if (children.has(child.childId) || !await verifyChild(child.childId)) throw new TaskValidationError('invalid-child-ownership', fields.revision, `subtasks[${index}].childId`)
          children.add(child.childId)
        }
      } catch (error) {
        if (error instanceof TaskValidationError) throw new Error(`TASK.md 未写入：${error.reasonCode}${error.fieldPath ? ` (${error.fieldPath})` : ''}${error.actualBytes !== undefined ? `；${error.actualBytes}/${error.maxBytes} 字节` : ''}。`)
        throw error
      }
      signal?.throwIfAborted()
      await commit(committedContent === content ? undefined : committedContent)
      const pendingWrite = { path, digest, fields, revision: fields.revision, observedAt: this.now(), stale: false }
      this.pendingSnapshots.set(session.id, pendingWrite)
      this.pendingNative.add(session.id)
      await this.checkpointNative(session, pendingWrite, base, flush)
      if (committedContent !== content) acknowledgeCommitted?.()
    })
  }
  private async checkpointNative(session: Session, task: TaskSnapshot, base: string, flush: () => Promise<boolean>): Promise<void> {
    try {
      if (taskDigest(await readTaskBytes(task.path, base)) !== task.digest) throw new Error('task changed after managed write')
      const previous = restoreTask(session)
      if (previous?.digest !== task.digest || previous.stale) appendPluginRecord(session, 'plugin:hypo-collab/task-snapshot', task)
      if (!await flush()) throw new Error('missing durability listener')
    } catch (error) {
      throw new Error('TASK.md 已写入，快照未确认；重试相同内容的 write，或从当前文件读取后用 collab_update_task。', { cause: error })
    }
    this.pendingNative.delete(session.id)
    this.pendingSnapshots.delete(session.id)
  }
  private serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
    const next = (this.work.get(path) ?? Promise.resolve()).catch((_error) => { /* The next writer re-reads the actual file. */ }).then(work)
    this.work.set(path, next)
    const clear = () => { if (this.work.get(path) === next) this.work.delete(path) }
    void next.then(clear, clear)
    return next
  }
  refresh(session: Session, root: string): Promise<TaskSnapshot | undefined> {
    return this.serialized(this.path(root, session.id), () => this.read(session, root))
  }
  /**
   * Only the live task owner calls this operation. Card validation failures name the field and distinguish
   * the existing file from the proposed patch. Invalid patches leave the card contents intact.
   */
  update(session: Session, root: string, request: TaskUpdateRequest, verifyChild: (id: string) => Promise<boolean>, flush: () => Promise<boolean>, signal: AbortSignal): Promise<TaskUpdateResult> {
    const path = this.path(root, session.id)
    return this.serialized(path, async () => {
      signal.throwIfAborted()
      if (revision(request.expectedRevision) === undefined || !TaskDigestPattern.test(request.expectedDigest) || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(request.requestId)
        || Object.keys(request.patch).length === 0 || Object.keys(request.patch).some(key => !['goal','status','acceptance','subtasks','artifacts','next', ...TASK_V2_KEYS].includes(key))) return { status: 'invalid', reasonCode: 'invalid-task-update' }
      const intentPath = `${path}.update`
      let validationTarget = 'Current TASK.md'
      try {
        const patchBytes = Buffer.byteLength(JSON.stringify(request.patch))
        if (patchBytes > MANAGED_TASK_BYTES) return { status: 'invalid', reasonCode: 'too-large', fieldPath: 'patch', actualBytes: patchBytes, maxBytes: MANAGED_TASK_BYTES }
        const base = await realpath(this.dataDir)
        const raw = await readTaskBytes(path, base), digest = taskDigest(raw)
        const native = this.pendingNative.has(session.id) ? this.pendingSnapshots.get(session.id) : undefined
        if (native) {
          try { await this.checkpointNative(session, native, base, flush) }
          catch (_error) { return { status: 'file-written-snapshot-pending', revision: native.revision, digest: native.digest } }
        }
        const fingerprint = taskRequestFingerprint(request), intent = await readIntent(intentPath, base)
        const current = parseTask(raw, root, session.id)
        const coordinate = { revision: current.revision, digest }
        const finish = async (fields: TaskFields, committedDigest: string): Promise<TaskUpdateResult> => {
          const result = { revision: fields.revision, digest: committedDigest }
          const pending = { path, ...result, fields, observedAt: this.now(), stale: false }
          this.pendingSnapshots.set(session.id, pending)
          try {
            await syncTaskDirectory(path)
            if (taskDigest(await readTaskBytes(path, base)) !== committedDigest) return { status: 'conflict', reasonCode: 'task-file-changed-after-write' }
            const previous = restoreTask(session)
            if (previous?.digest !== committedDigest || previous.stale) appendPluginRecord(session, 'plugin:hypo-collab/task-snapshot', pending)
            if (!await flush()) return { status: 'file-written-snapshot-pending', ...result }
          } catch (_error) { return { status: 'file-written-snapshot-pending', ...result } }
          this.pendingSnapshots.delete(session.id)
          return { status: 'updated', ...result }
        }
        if (intent?.requestId === request.requestId) {
          if (fingerprint !== intent.fingerprint) return { status: 'conflict', reasonCode: 'request-id-reused', ...coordinate }
          if (intent.to === digest && current.revision === intent.revision) return finish(current, digest)
          if (intent.from !== digest) return { status: 'conflict', reasonCode: 'task-advanced', ...coordinate }
        }
        if (intent && intent.to === digest && intent.requestId !== request.requestId && this.pendingSnapshots.has(session.id)) {
          const observed = await finish(current, digest)
          if (observed.status !== 'updated') return observed
        }
        if (current.revision !== request.expectedRevision || digest !== request.expectedDigest) return { status: 'conflict', reasonCode: 'revision-or-digest-conflict', ...coordinate }
        const previous = restoreTask(session)
        if (previous && (current.revision < previous.revision || current.revision === previous.revision && digest !== previous.digest)) return { status: 'conflict', reasonCode: 'task-snapshot-newer-than-file', ...coordinate }
        const nextRevision = current.revision + 1
        validationTarget = 'Proposed TASK.md patch'
        const next = replaceTaskFields(raw, { ...current, ...request.patch, schemaVersion: 2, revision: nextRevision })
        const fields = parseTask(next, root, session.id)
        this.verifySources(session, fields)
        const children = new Set<string>()
        for (const [index, subtask] of fields.subtasks.entries()) {
          if (subtask.childId !== undefined) {
            if (children.has(subtask.childId) || !await verifyChild(subtask.childId)) return { status: 'invalid', reasonCode: 'invalid-child-ownership', fieldPath: `subtasks[${index}].childId`, message: 'Use a unique direct child of the task owner, or omit childId.' }
            children.add(subtask.childId)
          }
        }
        const to = taskDigest(next)
        if (intent?.requestId === request.requestId && intent.to !== to) return { status: 'conflict', reasonCode: 'request-patch-changed', ...coordinate }
        signal.throwIfAborted()
        await replaceTaskFile(intentPath, JSON.stringify({ version: 1, requestId: request.requestId, fingerprint, from: digest, to, revision: nextRevision }), async () => { signal.throwIfAborted() })
        await syncTaskDirectory(intentPath)
        try {
          await replaceTaskFile(path, next, async () => {
            signal.throwIfAborted()
            if (taskDigest(await readTaskBytes(path, base)) !== digest) throw Object.assign(new Error('task changed before rename'), { code: 'TASK_CONFLICT' })
            signal.throwIfAborted()
          })
        } catch (error) {
          if (object(error).code === 'TASK_CONFLICT') return { status: 'conflict', reasonCode: 'file-changed-before-rename' }
          throw error
        }
        return finish(fields, to)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof TaskValidationError) return { status: 'invalid', reasonCode: error.reasonCode,
          ...(error.seenRevision === undefined ? {} : { revision: error.seenRevision }),
          ...(error.fieldPath ? { fieldPath: error.fieldPath } : {}),
          message: `${validationTarget}${error.fieldPath ? ` field "${error.fieldPath}"` : ''}. ${error.message}`,
          ...(error.allowedValues ? { allowedValues: error.allowedValues } : {}),
          ...(error.actualBytes === undefined ? {} : { actualBytes: error.actualBytes, maxBytes: error.maxBytes }) }
        if (object(error).code === 'TASK_SIZE') return { status: 'invalid', reasonCode: 'too-large', fieldPath: 'card', actualBytes: Number(object(error).actualBytes), maxBytes: TASK_BYTES }
        return { status: 'unconfirmed', reasonCode: 'task-file-io-unconfirmed' }
      }
    })
  }
  private verifySources(session: Session, fields: TaskFields): void {
    if (!fields.confirmed?.length) return
    const visible = new Set<string>()
    for (const event of session.snapshotEvents()) {
      if (event.type === 'user/message' && event.data.source.kind === 'user') visible.add(event.data.id)
      if (event.type === 'continuity/transaction') visible.add(event.data.eventId)
    }
    for (const [index, fact] of fields.confirmed.entries()) {
      if (!visible.has(fact.sourceMessageId)) throw new TaskValidationError('unverified-source', fields.revision, `confirmed[${index}].sourceMessageId`)
    }
  }

  /** Return the exact file bytes only when they match a confirmed card. */
  acceptedCard(session: Session, root: string): Promise<(TaskSnapshot & { raw: string; markdown: string }) | undefined> {
    return this.withAcceptedCard(session, root, undefined, async task => task)
  }

  /** Hold the owner write lock until the read consumer commits or rejects. */
  withAcceptedCard<T>(session: Session, root: string, expected: { revision: number; digest: string } | undefined, consume: (card: TaskSnapshot & { raw: string; markdown: string }) => Promise<T>): Promise<T | undefined> {
    const path = this.path(root, session.id)
    return this.serialized(path, async () => {
      const task = this.observed(session)
      if (!task || task.stale || task.fields.rootSessionId !== root || this.pendingSnapshots.has(session.id)) return
      if (expected && (expected.revision !== task.revision || expected.digest !== task.digest)) return
      let raw: string
      try { raw = await readTaskBytes(path, await realpath(this.dataDir), MANAGED_TASK_BYTES) }
      catch (_error) { return }
      if (taskDigest(raw) !== task.digest) return
      const header = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/.exec(raw)
      if (!header) return
      return consume({ ...task, raw, markdown: raw.slice(header[0].length) })
    })
  }
  private async read(session: Session, root: string): Promise<TaskSnapshot | undefined> {
    if (this.pendingSnapshots.has(session.id)) return this.observed(session)
    const { task: previous, validation: priorValidation } = taskState(session), path = this.path(root, session.id)
    let snapshot: AcceptedTask
    try {
      const content = await readTaskBytes(path, await realpath(this.dataDir))
      const fields = parseTask(content, root, session.id), digest = taskDigest(content)
      if (previous?.fields.schemaVersion === 2 && fields.schemaVersion === 1) throw new TaskValidationError('schema-regressed', fields.revision, 'card')
      this.verifySources(session, fields)
      if (previous && fields.revision < previous.revision) throw new TaskValidationError('revision-regressed', fields.revision, 'revision')
      if (previous && fields.revision === previous.revision && digest !== previous.digest) throw new TaskValidationError('revision-not-increased', fields.revision, 'revision')
      if (previous && digest === previous.digest && !previous.stale) return previous
      snapshot = { path, digest, revision: fields.revision, fields, observedAt: this.now(), stale: false }
    } catch (error) {
      const { reasonCode, seenRevision, fieldPath } = error instanceof TaskValidationError ? error : new TaskValidationError(object(error).code === 'TASK_SIZE' ? 'too-large' : 'read-failed')
      const validation: CollabTaskValidation = { status: previous ? 'stale' : 'invalid', reasonCode,
        ...(previous ? { lastValidRevision: previous.revision } : {}), ...(seenRevision !== undefined ? { seenRevision } : {}),
        ...(fieldPath !== undefined ? { fieldPath } : {}), checkedAt: this.now() }
      if (priorValidation && taskValidationText(priorValidation) === taskValidationText(validation)) return previous
      appendPluginRecord(session, 'plugin:hypo-collab/task-validation', validation)
      return previous && { ...previous, stale: true, validation }
    }
    appendPluginRecord(session, 'plugin:hypo-collab/task-snapshot', snapshot)
    return snapshot
  }
}
