/** Bounded explorer history and platform-neutral parent paths. */
export const RECENT_DIRECTORIES_KEY = 'dsh-better-sidebar:recent-directories'

/** Return the lexical parent, stopping at POSIX, drive and UNC roots. */
export function parentDirectory(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const root = /^[A-Za-z]:/.test(normalized) ? normalized.slice(0, 2) + '/'
    : normalized.startsWith('//') ? normalized.split('/').slice(0, 4).join('/') : '/'
  if (normalized.length <= root.replace(/\/$/, '').length) return root
  const at = normalized.lastIndexOf('/')
  return at < root.length ? root : normalized.slice(0, at)
}

/** Read at most five distinct recent directories; ignore unavailable storage. */
export function recentDirectories(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_DIRECTORIES_KEY) ?? '[]')
    return Array.isArray(value) ? [...new Set(value.filter((path): path is string => typeof path === 'string' && path !== ''))].slice(0, 5) : []
  } catch {
    return []
  }
}

/** Store a most-recent-first list capped at five directories. */
export function rememberDirectory(path: string): string[] {
  const next = [path, ...recentDirectories().filter(item => item !== path)].slice(0, 5)
  try { localStorage.setItem(RECENT_DIRECTORIES_KEY, JSON.stringify(next)) } catch { /* Storage may be disabled. */ }
  return next
}
