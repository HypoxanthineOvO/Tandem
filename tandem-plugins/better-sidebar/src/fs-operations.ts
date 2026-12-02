/**
 * File mutations for the sidebar (the upload route and the tree's renames,
 * deletes and mkdirs).
 *
 * ⚠️ **No workspace containment any more.** The guard was removed at the
 * user's request, so these operations reach whatever the HOST USER can reach.
 * What is still enforced is the SHAPE of a request: the relative upload path
 * is sanitized (absolute paths, '.', '..' and empty segments are refused), a
 * rename/mkdir name must be one path segment, a new FILE's name is additionally
 * checked against the characters and device names Windows cannot store, an
 * existing destination is refused instead of clobbered. The workspace root,
 * its ancestors and volume roots cannot be renamed or removed. Bytes stream from the
 * request body to a uniquely named temp sibling and are renamed into place, so
 * a failed, aborted, or oversized upload never leaves a partial file at the
 * target path.
 *
 * The tree's rename/delete are link-aware: they address the LEXICAL row path
 * (lstat decides), so renaming or deleting a symlink row renames/unlinks the
 * LINK, never its target — matching what the tree row visually names (VS Code
 * semantics). Every mutation invalidates the directory cache of the level(s)
 * it touched.
 */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, type BigIntStats } from 'node:fs'
import { access, lstat, mkdir, open, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { invalidateDirectoryCache, messageOf, requireAbsolute } from './fs-tree.ts'
import { ensureWorkspaceWritePath, resolveTarget } from './path-security.ts'
import { encodeText, editorFormatOfBytes, restoreEol } from './text-encoding.ts'
import { editorFileIdentity, editorVersion, readEditorSnapshot } from './editor-snapshot.ts'
import { WRITE_BODY_GUARD_BYTES } from './editor-limits.ts'
import { SidebarError } from './wire.ts'

/**
 * The name SHAPE every file mutation shares: one path segment, no separators,
 * no `.`/`..`. Shared by rename, mkdir and the new-file rule so the three
 * entries refuse the same inputs with the same sentence.
 */
function assertSingleSegmentName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new SidebarError('bad-request', 'name must be a single path segment', 400)
  }
}

/** Inputs of one upload: the session scope plus the request body stream. */
export interface WorkspaceUploadInput {
  /** The session workspace root (the base of session-relative targets). */
  cwd: string
  /** Upload directory chosen by the client — absolute, session-relative, or `~`-relative (#713). */
  dir: string
  /** Relative path below `dir` (absolute paths, '.', '..' and empty segments refused). */
  relativePath: string
  /** The request body stream (raw bytes). */
  chunks: AsyncIterable<string | Uint8Array>
  guardMutation?: (absolutePath: string) => Promise<void>
  /** @deprecated IGNORED — containment was removed. Do not pass it. */
  fence?: boolean
}

/**
 * Stream `chunks` into `dir/relativePath` atomically: a uniquely named temp
 * sibling receives the bytes, then is renamed over the target. The parent
 * directory is created on demand (recursive), so folder uploads work before
 * any level exists. The unique temp name keeps concurrent uploads to the same
 * target independent (each writes and renames its own file; the last rename
 * wins) and never blocks later uploads after a crashed process.
 *
 * There is NO size cap: the bytes flow through a bounded write stream, so a
 * 100 GB upload costs the host the same memory as a 1 KB one. A failed or
 * aborted upload still leaves neither a partial target nor a temp file.
 *
 * @throws SidebarError with a wire code for shape failures; the temp file is
 * always removed on failure.
 */
export async function writeWorkspaceUpload(input: WorkspaceUploadInput): Promise<{ path: string; size: number }> {
  const { cwd, dir, relativePath, chunks } = input
  // The shared resolution contract: an absolute `dir` normalizes, a
  // session-relative one joins the cwd, `~` expands against the home (#713).
  const base = resolveTarget(cwd, dir)
  if (relativePath === '' || relativePath.startsWith('/') || relativePath.startsWith('\\')) {
    throw new SidebarError('bad-request', 'relativePath must stay below the upload directory', 400)
  }
  const segments = relativePath.split(/[\\/]/)
  if (segments.some(part => part === '' || part === '.' || part === '..')) {
    throw new SidebarError('bad-request', 'relativePath must stay below the upload directory', 400)
  }
  const target = join(base, ...segments)
  const safeTarget = await ensureWorkspaceWritePath(cwd, target)
  await input.guardMutation?.(safeTarget)
  const tmp = join(dirname(safeTarget), `.${basename(safeTarget)}.dsh-upload-${randomUUID()}.tmp`)
  await mkdir(dirname(safeTarget), { recursive: true })
  const stream = createWriteStream(tmp, { flags: 'wx' })
  // Resolves once the stream fully closes; created up front so a stream that
  // already closed (successful end, later failure) cannot leave the wait hanging.
  const closed = new Promise<void>((resolve) => { stream.once('close', () => resolve()) })
  let streamError: unknown
  // A permanent 'error' listener keeps a failing disk from crashing the host:
  // every await below surfaces the failure through the promise chain instead.
  stream.on('error', (error) => { streamError = error })
  try {
    for await (const chunk of chunks) {
      const buffer = Buffer.from(chunk)
      if (!stream.write(buffer)) await once(stream, 'drain')
      if (streamError !== undefined) throw streamError
    }
    await new Promise<void>((resolve, reject) => {
      stream.end((error?: Error | null) => (error === undefined || error === null ? resolve() : reject(error)))
    })
    if (streamError !== undefined) throw streamError
    await input.guardMutation?.(safeTarget)
    await rename(tmp, safeTarget)
    const info = await stat(safeTarget)
    // The target's level (and, for a new folder, its parent) is now stale.
    invalidateDirectoryCache(dirname(safeTarget))
    return { path: target, size: info.size }
  } catch (error) {
    // Wait for the stream to fully close before unlinking (Windows locks open
    // files), then remove our own uniquely named temp file.
    stream.destroy()
    await closed.catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Inputs of one conditional editor save. */
export interface WorkspaceWriteInput {
  /** Optional task-owner policy; runs before replacement. */
  guardMutation?: (absolutePath: string) => Promise<void>
  cwd: string
  path: string
  /** Document with LF line endings. */
  content: string
  /** Version previously issued for the draft's complete on-disk bytes. */
  expectedVersion: string
}

function editorConflict(path: string): SidebarError {
  return new SidebarError('fs-conflict', `"${path}" changed on disk since it was loaded`, 409)
}

/** Owns the per-target save queues of one mounted editor route. */
export function createWorkspaceTextWriter(): (input: WorkspaceWriteInput) => Promise<{ version: string; mtimeMs: number }> {
  const queues = new Map<string, Promise<void>>()
  return async input => {
    const requested = resolveTarget(input.cwd, input.path)
    const target = await resolvedEditorTarget(requested)
    const key = process.platform === 'win32' ? target.toLowerCase() : target
    const prior = queues.get(key)
    let release!: () => void
    const turn = new Promise<void>(resolve => { release = resolve })
    queues.set(key, turn)
    await prior
    try {
      if (await resolvedEditorTarget(requested) !== target) throw editorConflict(requested)
      return await writeWorkspaceText(input, requested, target)
    } finally {
      if (queues.get(key) === turn) queues.delete(key)
      release()
    }
  }
}

async function resolvedEditorTarget(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw editorConflict(path)
    throw new SidebarError('fs-error', `cannot resolve "${path}"`, 400, undefined, { cause: error })
  }
}

/** Commit a complete draft through a temp sibling, or leave the original file unchanged. */
async function writeWorkspaceText(input: WorkspaceWriteInput, requested: string, target: string): Promise<{ version: string; mtimeMs: number }> {
  await input.guardMutation?.(target)
  const dir = dirname(target)
  const tmp = join(dir, `.${basename(target)}.dsh-sidebar-tmp-${randomUUID()}.tmp`)
  let ownsTemp = false
  let committed = false
  try {
    // A prior UTF-32/CRLF save may expand each UTF-8 input byte to eight bytes.
    const { info, bytes, complete } = await readEditorSnapshot(target, 8 * WRITE_BODY_GUARD_BYTES + 4, 0)
    if (!complete || editorVersion(info, bytes) !== input.expectedVersion) throw editorConflict(requested)
    if (info.nlink > 1n) throw new SidebarError('fs-error', `cannot atomically replace hard-linked file "${requested}"`)
    const parent = await stat(dir, { bigint: true })
    const { encoding, eol } = editorFormatOfBytes(bytes)
    const replacement = encodeText(restoreEol(input.content, eol), encoding)
    const mode = Number(info.mode & 0o7777n)
    const temp = await open(tmp, 'wx', 0o600)
    ownsTemp = true
    let staged
    try {
      await temp.writeFile(replacement)
      if (process.platform !== 'win32') {
        const owner = await temp.stat({ bigint: true })
        if (owner.uid !== info.uid || owner.gid !== info.gid) await temp.chown(Number(info.uid), Number(info.gid))
      }
      await temp.chmod(mode)
      await temp.sync()
      staged = await temp.stat({ bigint: true })
      if (process.platform !== 'win32' && (staged.mode & 0o7777n) !== (info.mode & 0o7777n)) {
        throw new SidebarError('fs-error', `cannot preserve permissions of "${requested}"`)
      }
    } finally {
      await temp.close()
    }
    // Recheck external changes as late as possible; rename itself is not a
    // filesystem CAS against other programs.
    const currentParent = await stat(dir, { bigint: true })
    if (currentParent.dev !== parent.dev || currentParent.ino !== parent.ino ||
      await resolvedEditorTarget(requested) !== target ||
      editorFileIdentity(await stat(target, { bigint: true })) !== editorFileIdentity(info)) throw editorConflict(requested)
    await input.guardMutation?.(target)
    await rename(tmp, target)
    committed = true
    invalidateDirectoryCache(dir)
    if (dirname(requested) !== dir) invalidateDirectoryCache(dirname(requested))
    const saved = await stat(target, { bigint: true })
    if (saved.dev !== staged.dev || saved.ino !== staged.ino || saved.size !== staged.size || saved.mtimeNs !== staged.mtimeNs) {
      throw new Error('the saved file could not be verified')
    }
    return { version: editorVersion(saved, replacement), mtimeMs: Number(saved.mtimeNs) / 1e6 }
  } catch (error) {
    if (committed) throw new SidebarError('fs-write-outcome-unknown', `reload "${requested}" to verify the save`, 500)
    if (error instanceof SidebarError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw editorConflict(requested)
    throw new SidebarError('fs-error', `cannot write "${requested}"`, 400, undefined, { cause: error })
  } finally {
    if (ownsTemp && !committed) await rm(tmp, { force: true }).catch(() => { /* The original path was not replaced. */ })
  }
}

/** Inputs of one tree-row rename. */
export interface WorkspaceRenameInput {
  /** The session workspace root (the base of session-relative targets). */
  cwd: string
  /** Row path as the tree displays it (may be a symlink); absolute, session-relative, or `~`-relative. */
  path: string
  /** The new base name (single segment — rename never moves across directories). */
  name: string
  /** @deprecated IGNORED — containment was removed. Do not pass it. */
  fence?: boolean
}

/**
 * Resolve one existing entry for a link-aware mutation through the SHARED
 * resolution contract: session-relative targets join the cwd, `~` targets
 * expand against the home (#713), remote-mirror namespaces project, and
 * everything lands on one absolute, lexically-normalized path (plus the
 * trusted workspace root used by the mutation guard). The operation addresses
 * the lexical entry as written so leaf symlinks are not followed.
 */
function resolveEntry(
  cwd: string,
  target: string,
): { absolute: string; realCwd: string } {
  return { absolute: resolveTarget(cwd, target), realCwd: requireAbsolute(cwd) }
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

function isPathRoot(path: string): boolean {
  // Node parses extended UNC paths as if `\\?\UNC\` were itself the share.
  const normal = process.platform === 'win32' ? path.replace(/^\\\\\?\\UNC\\/i, '\\\\') : path
  return dirname(normal) === normal
}

async function isVolumeRoot(path: string, entry: BigIntStats): Promise<boolean> {
  if (isPathRoot(path)) return true
  const parent = await stat(dirname(path), { bigint: true })
  if (entry.dev !== parent.dev || sameEntry(entry, parent)) return true
  if (process.platform !== 'linux') return false
  // Linux bind mounts can have the same device number as their parent.
  let mounts: string
  try {
    mounts = await readFile('/proc/self/mountinfo', 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false // procfs is optional
    throw error
  }
  return mounts.split('\n').some(line =>
    line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) === path,
  )
}

/** The reason a directory entry is protected from sidebar removal or rename. */
export type WorkspaceEntryProtection = 'workspace' | 'volume' | null

async function workspaceEntryProtection(absolute: string, realCwd: string, entry: BigIntStats): Promise<WorkspaceEntryProtection> {
  // Test the entry itself first: a leaf symlink is unlinked/renamed as a link.
  if (!entry.isDirectory()) return null
  const [target, workspace] = await Promise.all([realpath(absolute), realpath(realCwd)])
  if (workspace === target || workspace.startsWith(target.endsWith(sep) ? target : target + sep)) return 'workspace'
  // Realpath spellings may still differ (case, mapped drives, bind mounts).
  // Compare bigint identities along the workspace's physical ancestor chain.
  for (let path = workspace; ; path = dirname(path)) {
    if (sameEntry(entry, await stat(path, { bigint: true }))) return 'workspace'
    if (isPathRoot(path)) break
  }
  return await isVolumeRoot(target, entry) ? 'volume' : null
}

function assertEntryMutationAllowed(protection: WorkspaceEntryProtection, action: 'remove' | 'rename'): void {
  if (protection === 'workspace') {
    throw new SidebarError('fs-error', `cannot ${action} the workspace root or its ancestors`, 400)
  }
  if (protection === 'volume') {
    throw new SidebarError('fs-error', `cannot ${action} a filesystem or volume root`, 400)
  }
}

/** Whether a path exists (ENOENT → false; other failures propagate). */
async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Rename one tree row within its directory: `path` → `<parent>/<name>`.
 * The new name must be a single path segment (this is rename, not move);
 * an existing destination is refused (POSIX rename would clobber it
 * silently); workspace roots, their ancestors and volume roots are protected; a symlink row
 * renames the link, not its target. A no-op rename (same name) succeeds
 * without touching the filesystem.
 *
 * @throws SidebarError with a wire code for shape, existence and root
 * failures.
 */
export async function renameWorkspaceEntry(input: WorkspaceRenameInput): Promise<{ path: string }> {
  const { cwd, path, name } = input
  assertSingleSegmentName(name)
  const { absolute, protection } = await inspectWorkspaceEntry({ cwd, path }, 'rename')
  assertEntryMutationAllowed(protection, 'rename')
  if (basename(absolute) === name) return { path: absolute }
  const destination = join(dirname(absolute), name)
  const safeDestination = await ensureWorkspaceWritePath(cwd, destination)
  if (await pathExists(safeDestination)) {
    throw new SidebarError('fs-error', `"${name}" already exists`, 409)
  }
  try {
    await rename(absolute, safeDestination)
  } catch (error) {
    throw new SidebarError('fs-error', `cannot rename "${path}" to "${name}"`, 400, undefined, { cause: error })
  }
  invalidateDirectoryCache(dirname(safeDestination))
  return { path: safeDestination }
}

/** Inputs of one new directory row. */
export interface WorkspaceMkdirInput {
  /** The session workspace root (the base of session-relative targets). */
  cwd: string
  /** Absolute path of the PARENT row as the tree displays it (a directory). */
  path: string
  /** The new directory's base name (single segment — mkdir never nests). */
  name: string
  /** @deprecated IGNORED — containment was removed. Do not pass it. */
  fence?: boolean
}

/**
 * Create one directory inside an existing tree row: `<path>/<name>`.
 * The name must be a single path segment; an existing destination is refused
 * (mkdir would otherwise fail with EEXIST anyway, but the explicit check
 * yields the same "already exists" sentence rename uses); the parent row may
 * be any directory the host user can write.
 *
 * @throws SidebarError with a wire code for shape and existence failures.
 */
export async function mkdirWorkspaceEntry(input: WorkspaceMkdirInput): Promise<{ path: string }> {
  const { cwd, path, name } = input
  assertSingleSegmentName(name)
  const { absolute } = resolveEntry(cwd, path)
  const destination = await ensureWorkspaceWritePath(cwd, join(absolute, name))
  if (await pathExists(destination)) {
    throw new SidebarError('fs-error', `"${name}" already exists`, 409)
  }
  try {
    await mkdir(destination)
  } catch (error) {
    throw new SidebarError('fs-error', `cannot create "${name}"`, 400, undefined, { cause: error })
  }
  // The PARENT level gained a row; the new directory's own level is empty.
  invalidateDirectoryCache(absolute)
  return { path: destination }
}

/**
 * Characters Windows refuses in a file NAME (control characters — U+0000 to
 * U+001F — are refused beside these, see {@link firstIllegalNameChar}).
 * Checked on every platform: a tree row the plugin happily creates on macOS
 * must not become un-openable (or un-checkout-able) on the Windows host the
 * same workspace is later opened on.
 */
const ILLEGAL_FILE_NAME_CHARS = /[<>:"|?*]/

/**
 * The first character of one file name that Windows cannot store, or undefined
 * when the name is storable there. Iterating the string (not indexing it) keeps
 * astral characters whole, so a valid emoji name is never mistaken for two
 * illegal halves.
 */
function firstIllegalNameChar(name: string): string | undefined {
  for (const char of name) {
    if (ILLEGAL_FILE_NAME_CHARS.test(char) || (char.codePointAt(0) ?? 0) < 0x20) return char
  }
  return undefined
}

/**
 * Windows device names, reserved in EVERY directory with or without an
 * extension (`NUL.txt` and `NUL.tar.gz` both name the device, so the check is
 * on the segment before the FIRST dot).
 */
const RESERVED_FILE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
])

/**
 * The NEW FILE name rule: one path segment ({@link assertSingleSegmentName})
 * plus the two Windows-only refusals — illegal characters and reserved device
 * names. Refusing them HERE, as a shape error, is what lets the inline editor
 * say which rule was broken instead of surfacing a bare `EPERM` from the
 * filesystem on one platform and nothing at all on the others.
 *
 * @throws SidebarError with a wire code of `bad-request` for every refusal.
 */
function assertCreatableFileName(name: string): void {
  assertSingleSegmentName(name)
  const illegal = firstIllegalNameChar(name)
  if (illegal !== undefined) {
    throw new SidebarError('bad-request', `name contains a character that is not allowed in a file name: ${JSON.stringify(illegal)}`, 400)
  }
  if (RESERVED_FILE_NAMES.has(name.split('.')[0]!.toLowerCase())) {
    throw new SidebarError('bad-request', `"${name}" is a reserved device name on Windows`, 400)
  }
}

/** Inputs of one new file row. */
export interface WorkspaceCreateFileInput {
  /** The session workspace root (the base of session-relative targets). */
  cwd: string
  /** Absolute path of the PARENT row as the tree displays it (a directory). */
  path: string
  /** The new file's base name (single segment — creating never nests). */
  name: string
  /** @deprecated IGNORED — containment was removed. Do not pass it. */
  fence?: boolean
}

/**
 * Create one EMPTY file inside an existing tree row: `<path>/<name>`.
 * The name must be one path segment and must survive a Windows host
 * ({@link assertCreatableFileName}); an existing destination — file OR
 * directory — is refused with the same "already exists" sentence rename and
 * mkdir use, and is never truncated (the write itself is `wx`, so a name that
 * appears between the check and the write is refused too, never clobbered);
 * the parent row may be any directory the host user can write (an unwritable
 * one surfaces the filesystem's own refusal text).
 *
 * @throws SidebarError with a wire code for shape, existence and write
 * failures.
 */
export async function createWorkspaceFile(input: WorkspaceCreateFileInput): Promise<{ path: string }> {
  const { cwd, path, name } = input
  assertCreatableFileName(name)
  const { absolute } = await resolveEntry(cwd, path)
  const destination = await ensureWorkspaceWritePath(cwd, join(absolute, name))
  if (await pathExists(destination)) {
    throw new SidebarError('fs-error', `"${name}" already exists`, 409)
  }
  try {
    await writeFile(destination, '', { flag: 'wx', encoding: 'utf8' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SidebarError('fs-error', `"${name}" already exists`, 409)
    }
    throw new SidebarError('fs-error', `cannot create "${name}"`, 400, undefined, { cause: error })
  }
  // The PARENT level gained a row; the new file is a leaf.
  invalidateDirectoryCache(absolute)
  return { path: destination }
}

/** Inputs of one tree-row delete. */
export interface WorkspaceRemoveInput {
  /** The session workspace root (the base of session-relative targets). */
  cwd: string
  /** Absolute path of the row as the tree displays it (may be a symlink). */
  path: string
  /** @deprecated IGNORED — containment was removed. Do not pass it. */
  fence?: boolean
}

async function inspectWorkspaceEntry(input: WorkspaceRemoveInput, action: 'remove' | 'rename') {
  const { absolute, realCwd } = resolveEntry(input.cwd, input.path)
  try {
    const info = await lstat(absolute, { bigint: true })
    return { absolute, info, protection: await workspaceEntryProtection(absolute, realCwd, info) }
  } catch (error) {
    throw new SidebarError('fs-error', `cannot ${action} "${input.path}"`, 400, undefined, { cause: error })
  }
}

/**
 * Check one tree row for the same protection applied by the removal operation.
 * @param input - Trusted workspace root and the target entry path.
 * @returns The category of protected directory, or null if the guard allows it.
 */
export async function checkWorkspaceEntryRemoval(input: WorkspaceRemoveInput): Promise<WorkspaceEntryProtection> {
  return (await inspectWorkspaceEntry(input, 'remove')).protection
}

/**
 * Delete one tree row permanently (there is no trash on the host): files are
 * unlinked, directories removed recursively, a symlink row unlinks the LINK
 * only (lstat decides, so a link to a directory does not recurse into its
 * target). The workspace root, its ancestors and volume roots are protected.
 *
 * @throws SidebarError with a wire code for existence and root failures.
 */
export async function removeWorkspaceEntry(input: WorkspaceRemoveInput): Promise<{ path: string }> {
  const { path } = input
  const { absolute, info, protection } = await inspectWorkspaceEntry(input, 'remove')
  assertEntryMutationAllowed(protection, 'remove')
  try {
    if (info.isDirectory()) await rm(absolute, { recursive: true })
    else await unlink(absolute)
  } catch (error) {
    throw new SidebarError('fs-error', `cannot remove "${path}"`, 400, undefined, { cause: error })
  }
  invalidateDirectoryCache(dirname(absolute))
  return { path: absolute }
}
