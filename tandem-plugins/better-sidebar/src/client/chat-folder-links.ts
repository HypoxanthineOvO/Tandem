/**
 * Folder glyph for chat file links that point at directories.
 *
 * The host's markdown renderer picks a link glyph from the file extension
 * alone (`classifyLinkPath`), so `demo/` shows a paper icon. Its public
 * contract exposes no glyph hook, so — like settings-nav-icon.ts — this module
 * only marks the host's file-link buttons with an attribute; layout.css hides
 * the host glyph and paints the folder artwork as a currentColor mask. The
 * host keeps owning structure and click behavior.
 *
 * A link is marked when its path ends with a separator, or when the sidebar
 * already resolved that address as a directory (directory-hints.ts). Nothing
 * is fetched to classify links. Mutation records are batched per frame and
 * only added subtrees are scanned; a hint change rescans the document once.
 */
import { looksLikeDirectory, subscribeDirectoryHints } from './directory-hints.ts'

export const FOLDER_LINK_MARKER = 'data-dsh-better-sidebar-folder-link'

/** The host markdown file-link / file-mention buttons (CSS-module names). */
const LINK_SELECTOR = 'button[class*="_fileLink_"], button[class*="_fileMention_"]'

/** The path a host link button opens: link title, or the mention's text. */
export function linkPathOf(button: Element): string {
  const title = button.getAttribute('title')
  if (title !== null && title !== '' && /_fileLink_/.test(button.className)) return title
  return button.textContent?.trim() ?? ''
}

function sync(button: Element): void {
  const marked = button.hasAttribute(FOLDER_LINK_MARKER)
  const folder = looksLikeDirectory(linkPathOf(button))
  if (folder && !marked) button.setAttribute(FOLDER_LINK_MARKER, '')
  else if (!folder && marked) button.removeAttribute(FOLDER_LINK_MARKER)
}

function scan(root: ParentNode): void {
  if (root instanceof Element && root.matches(LINK_SELECTOR)) sync(root)
  root.querySelectorAll(LINK_SELECTOR).forEach(sync)
}

/**
 * Keep folder markers on host chat links.
 * @returns disposer that disconnects observation and removes owned markers.
 */
export function registerChatFolderLinks(): () => void {
  let disposed = false
  let frame: number | null = null
  let pending: Element[] = []
  let full = false

  let scheduled = false
  const flush = (): void => {
    scheduled = false
    frame = null
    if (disposed) return
    if (full) scan(document)
    else for (const element of pending) if (element.isConnected) scan(element)
    pending = []
    full = false
  }
  const schedule = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    frame = requestAnimationFrame(flush)
  }

  scan(document)
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof Element) pending.push(node)
    }
    if (pending.length > 0) schedule()
  })
  observer.observe(document.body, { childList: true, subtree: true })
  const unsubscribe = subscribeDirectoryHints(() => { full = true; schedule() })

  return () => {
    disposed = true
    observer.disconnect()
    unsubscribe()
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    document.querySelectorAll(`[${FOLDER_LINK_MARKER}]`).forEach(element => { element.removeAttribute(FOLDER_LINK_MARKER) })
  }
}
