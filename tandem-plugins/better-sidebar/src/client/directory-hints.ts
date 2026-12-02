/**
 * Presentation-only memory of which paths are known directories.
 *
 * The resource type itself is decided by `fs.inspect` in EditorHost (never by
 * this module). This set only lets surfaces that cannot inspect — tab chips,
 * workbench tabs, chat file links — pick a folder glyph for an address that
 * was already resolved as a directory, or that is spelled with a trailing
 * separator. Bounded (LRU) per the steady-state rule for module-level maps.
 */

const LIMIT = 512
const known = new Set<string>()
const listeners = new Set<() => void>()
let version = 0

/** Separator-neutral key without trailing separators (roots stay intact). */
function keyOf(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const trimmed = normalized.replace(/\/+$/, '')
  return trimmed === '' ? '/' : /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed
}

function emit(): void {
  version += 1
  for (const listener of listeners) listener()
}

/** A path spelled as a directory: it ends with a separator. */
export function spelledAsDirectory(path: string): boolean {
  return /[\\/]$/.test(path.trim()) && path.trim() !== ''
}

/** Record resolved directory paths (raw address and canonical form alike). */
export function markDirectories(paths: readonly string[]): void {
  let changed = false
  for (const path of paths) {
    if (path === '') continue
    const key = keyOf(path)
    if (known.has(key)) { known.delete(key); known.add(key); continue }
    known.add(key)
    changed = true
    if (known.size > LIMIT) known.delete(known.values().next().value as string)
  }
  if (changed) emit()
}

/** Forget a path that resolved as a non-directory (e.g. replaced on disk). */
export function forgetDirectory(path: string): void {
  if (known.delete(keyOf(path))) emit()
}

/** Whether the address should render with a folder glyph. */
export function looksLikeDirectory(path: string): boolean {
  return spelledAsDirectory(path) || known.has(keyOf(path))
}

/** Subscribe to hint changes (useSyncExternalStore-compatible). */
export function subscribeDirectoryHints(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Monotonic revision for useSyncExternalStore snapshots. */
export function directoryHintsVersion(): number {
  return version
}

/** Test seam: drop every hint. */
export function resetDirectoryHints(): void {
  known.clear()
  emit()
}
