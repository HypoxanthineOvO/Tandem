/**
 * "Back" from a file preview or diff to the Files page (stage-1 review P2-17).
 *
 * The Files page is a single-instance native page whose body stays mounted, so
 * returning to it keeps its view (All files / Changes) and scroll position. The
 * file the reader came back from is handed over as a one-shot reveal request:
 * the Files page highlights that row and scrolls it into view, and its
 * ancestor directories are expanded in the session's shared expansion set.
 * A cold-started preview (nothing opened it from the tree) returns to the same
 * Files page, rooted at the session, with the file revealed.
 */
import type { SessionScope } from './api.ts'
import { revealPaths, type SidebarStore } from './state.ts'

type Listener = () => void

/** Pending reveal per session (one-shot; the Files page consumes it). */
const pending = new Map<string, string>()
const listeners = new Set<Listener>()

/**
 * Subscribe to reveal requests.
 * @param listener - called when any session gets a new request.
 * @returns the unsubscribe function.
 */
export function subscribeFilesReveal(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * The pending reveal of one session, without consuming it.
 * @param sessionId - the session whose Files page asks.
 * @returns the absolute path to reveal, if any.
 */
export function pendingFilesReveal(sessionId: string): string | undefined {
  return pending.get(sessionId)
}

/**
 * Consume one session's reveal once the Files page has applied it.
 * @param sessionId - the session.
 * @param path - the path that was applied (a newer request is kept).
 */
export function consumeFilesReveal(sessionId: string, path: string): void {
  if (pending.get(sessionId) === path) pending.delete(sessionId)
}

/** What {@link backToFiles} needs from the plugin. */
export interface FilesBackDeps {
  store: SidebarStore
  /** Open (or focus) the path-less Files page of `scope`'s session. */
  openFilesPage(scope: SessionScope): void
}

/**
 * Return from a file preview or diff to the Files page with `path` selected.
 * @param deps - the store and the Files page opener.
 * @param scope - the session (and its working directory) of the preview.
 * @param path - the absolute path to reveal.
 */
export function backToFiles(deps: FilesBackDeps, scope: SessionScope, path: string): void {
  const reveal = (state: Parameters<typeof revealPaths>[0]) => revealPaths(state, scope.cwd, [path])
  if (deps.store.getSnapshot().sessionId === scope.sessionId) deps.store.reduce(reveal)
  else deps.store.reduceFor(scope.sessionId, reveal)
  pending.set(scope.sessionId, path)
  for (const listener of [...listeners]) listener()
  deps.openFilesPage(scope)
}
