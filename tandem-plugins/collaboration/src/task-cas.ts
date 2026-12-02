/** A task file commit is followed by an independently retryable Session checkpoint. */
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { stringify } from 'yaml'
import { object } from './util.ts'

export const TASK_BYTES = 262144
export const MANAGED_TASK_BYTES = 16 * 1024
export const taskDigest = (content: string) => createHash('sha256').update(content).digest('hex')
export const TaskDigestPattern = /^[a-f0-9]{64}$/
export interface TaskUpdateRequest { expectedRevision: number; expectedDigest: string; patch: Record<string, unknown>; requestId: string }
export interface TaskCoordinate { revision: number; digest: string }
export type TaskUpdateResult =
  | ({ status: 'updated' | 'file-written-snapshot-pending' } & TaskCoordinate)
  | { status: 'conflict' | 'invalid' | 'unconfirmed'; reasonCode: string; revision?: number; digest?: string; fieldPath?: string; message?: string; allowedValues?: readonly string[]; actualBytes?: number; maxBytes?: number }

interface Intent { version: 1; requestId: string; fingerprint: string; from: string; to: string; revision: number }

/** Read complete, bounded UTF-8 bytes only through the canonical owner directory and without following leaf links. */
export async function readTaskBytes(path: string, base: string, max = TASK_BYTES): Promise<string> {
  if (await realpath(dirname(path)) !== dirname(path) || !path.startsWith(base + sep)) throw Object.assign(new Error('invalid task directory'), { code: 'TASK_DIRECTORY' })
  const info = await lstat(path)
  if (!info.isFile() || info.size > max) throw Object.assign(new Error('invalid task file'), { code: info.size > max ? 'TASK_SIZE' : 'TASK_FILE', actualBytes: info.size, maxBytes: max })
  await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const bytes = Buffer.alloc(max + 1)
  let length = 0
  while (length < bytes.length) {
    const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
    if (!bytesRead) break
    length += bytesRead
  }
  if (length > max) throw Object.assign(new Error('task exceeds size limit'), { code: 'TASK_SIZE' })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length))
}

/** Render new frontmatter while preserving the Markdown tail byte-for-byte. */
export function replaceTaskFields(old: string, fields: object): string {
  const header = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/.exec(old)
  if (!header) throw new Error('missing task frontmatter')
  const replacement = `---\n${stringify(fields)}---`
  return `${old.startsWith('---\r\n') ? replacement.replaceAll('\n', '\r\n') : replacement}${old.slice(header[0].length)}`
}

/** Store the retry intent before file replacement and read it again after process restart. */
export async function readIntent(path: string, root: string): Promise<Intent | undefined> {
  let contents: string
  try { contents = await readTaskBytes(path, root, 4096) }
  catch (error) { if (object(error).code === 'ENOENT') return undefined; throw error }
  const row = object(JSON.parse(contents))
  if (row.version !== 1 || typeof row.requestId !== 'string' || typeof row.fingerprint !== 'string' || !TaskDigestPattern.test(row.fingerprint)
    || typeof row.from !== 'string' || !TaskDigestPattern.test(row.from) || typeof row.to !== 'string' || !TaskDigestPattern.test(row.to) || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error('invalid prior task update receipt')
  return { version: 1, requestId: row.requestId, fingerprint: row.fingerprint, from: row.from, to: row.to, revision: row.revision }
}

export async function syncTaskDirectory(path: string): Promise<void> {
  // Windows does not expose directory fsync through Node file handles.
  if (process.platform === 'win32') return
  await using handle = await open(dirname(path), constants.O_DIRECTORY | constants.O_RDONLY)
  await handle.sync()
}

/** fsync the new inode before the linearization point; a caller can check an external revision just before rename. */
export async function replaceTaskFile(path: string, contents: string, beforeRename: () => Promise<void>): Promise<void> {
  const temp = `${path}.${randomBytes(12).toString('hex')}.tmp`
  let renamed = false, created = false
  try {
    {
      await using handle = await open(temp, 'wx', 0o600)
      created = true
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    }
    await beforeRename()
    await rename(temp, path)
    renamed = true
  } finally {
    if (created && !renamed) await unlink(temp)
  }
}

/** Fingerprint request meaning, independently of JSON object key order. */
export function taskRequestFingerprint(request: TaskUpdateRequest): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)])) : value
  return taskDigest(JSON.stringify(canonical(request)))
}
