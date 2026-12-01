/**
 * Document-wide overlay exclusivity (frontend spec H-4): menus, dropdowns,
 * popovers, modals, drawers, and bottom sheets register while open, and
 * opening one closes every registered overlay that is not its parent.
 *
 * Parentage is structural: an overlay is the parent of a newer one when the
 * newer overlay's owner element (its trigger, or the element that held focus
 * when it opened) lies inside the parent's surface. A menu opened from inside
 * a modal therefore keeps the modal; opening a second menu next to the first
 * closes the first. Closing a parent closes every overlay it parents.
 * Modal dialogs are never displaced: a modal can only be opened from the
 * foreground, so an older modal is always the new one's parent (a confirmation
 * over a settings dialog), even when the browser did not focus the trigger.
 * Tooltips, hover cards, and toasts do not register.
 * @module @deepseek-ai/dsh-client-ui-primitives/overlay-manager
 */
import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'

/** `modal` dialogs block the page and are never displaced; every other overlay is a `popup`. */
export type OverlayKind = 'modal' | 'popup'

interface OverlayEntry {
  kind: OverlayKind
  surface: () => HTMLElement | null
  owner: () => HTMLElement | null
  close: () => void
}

// One registry per document, the same ownership `useModalLayer` uses: the
// document is the scope every overlay in it competes for.
const registries = new WeakMap<Document, OverlayEntry[]>()

function contains(parent: OverlayEntry, child: OverlayEntry): boolean {
  const surface = parent.surface()
  const owner = child.owner()
  return surface !== null && owner !== null && surface.contains(owner)
}

function pointerIsInside(entry: OverlayEntry, target: Node, stack: readonly OverlayEntry[]): boolean {
  if (entry.owner()?.contains(target) || entry.surface()?.contains(target)) return true
  // A portaled child surface is still inside every overlay that owns it.
  const visited = new Set<OverlayEntry>([entry])
  const pending = [entry]
  for (const parent of pending) {
    for (const child of stack) {
      if (visited.has(child) || !contains(parent, child)) continue
      if (child.surface()?.contains(target)) return true
      visited.add(child)
      pending.push(child)
    }
  }
  return false
}

/** Registration handle returned by {@link registerOverlay}. */
export interface OverlayRegistration {
  /** Remove the overlay and close the overlays it parents. Idempotent. */
  release: () => void
}

/**
 * Register one open overlay, closing every registered overlay that is not its ancestor.
 * Prefer {@link useOverlayLayer} in components; this is the non-React entry.
 * @param document - document the overlay renders into.
 * @param entry.kind - `modal` for blocking dialogs, `popup` for menus, popovers, drawers, and sheets.
 * @param entry.surface - the overlay's own element (its portal root or panel).
 * @param entry.owner - the trigger or previously focused element; null means a top-level overlay.
 * @param entry.close - the owner's close command; called at most once per displacement.
 * @returns the registration, released when the overlay closes.
 */
export function registerOverlay(document: Document, entry: OverlayEntry): OverlayRegistration {
  const stack = registries.get(document) ?? []
  registries.set(document, stack)
  const keep = new Set<OverlayEntry>()
  for (const existing of stack) if (contains(existing, entry)) keep.add(existing)
  // Ancestors of a kept overlay stay as well (a modal → menu → submenu chain).
  for (const existing of stack) {
    if ([...keep].some(kept => contains(existing, kept))) keep.add(existing)
  }
  // Overlays already inside the new one (mounted in the same commit) are its children.
  for (const existing of stack) if (contains(entry, existing)) keep.add(existing)
  const displaced = stack.filter(existing => !keep.has(existing) && existing.kind !== 'modal')
  stack.push(entry)
  for (const existing of displaced.reverse()) existing.close()
  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      const index = stack.indexOf(entry)
      if (index >= 0) stack.splice(index, 1)
      const children = stack.filter(other => contains(entry, other))
      if (stack.length === 0) registries.delete(document)
      for (const child of children.reverse()) child.close()
    },
  }
}

/**
 * Close every registered overlay in a document, newest first (route changes, phone back navigation).
 * @param document - document whose overlays close.
 * @returns how many overlays were asked to close.
 */
export function closeAllOverlays(document: Document): number {
  const stack = [...(registries.get(document) ?? [])].reverse()
  for (const entry of stack) entry.close()
  return stack.length
}

/**
 * Close the newest registered overlay (Escape fallback, phone hardware back).
 * @param document - document whose top overlay closes.
 * @returns whether an overlay was asked to close.
 */
export function closeTopOverlay(document: Document): boolean {
  const top = registries.get(document)?.at(-1)
  if (top === undefined) return false
  top.close()
  return true
}

/**
 * Number of overlays currently registered in a document.
 * @param document - document to inspect.
 * @returns the registered overlay count.
 */
export function openOverlayCount(document: Document): number {
  return registries.get(document)?.length ?? 0
}

/** Options for {@link useOverlayLayer}. */
export interface OverlayLayerOptions {
  /** Whether the overlay is showing. Registration follows this flag. */
  open: boolean
  /** `modal` for blocking dialogs; defaults to `popup`. */
  kind?: OverlayKind | undefined
  /** The overlay's own surface element. */
  surface: RefObject<HTMLElement | null>
  /** The trigger; defaults to the element focused when the overlay opened. */
  owner?: RefObject<HTMLElement | null> | undefined
  /** Dismiss on pointerdown outside the owner, surface, and any registered descendants. */
  dismissOnOutsidePointer?: boolean | 'capture'
  /** Close command used for displacement, parent close, or enabled outside dismissal. */
  onClose: () => void
}

/**
 * Keep a component's overlay in the document-wide exclusive set while it is open.
 * The latest `onClose` is used without re-registering.
 * @param options - open flag, kind, surface and optional owner refs, and close command.
 */
export function useOverlayLayer({ open, kind = 'popup', surface, owner, dismissOnOutsidePointer = false, onClose }: OverlayLayerOptions): void {
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    if (!open) return
    const element = surface.current
    const document = element?.ownerDocument ?? globalThis.document
    const focused = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null
    const entry: OverlayEntry = {
      kind,
      surface: () => surface.current,
      owner: () => owner?.current ?? focused,
      close: () => { close.current() },
    }
    const registration = registerOverlay(document, entry)
    const capture = dismissOnOutsidePointer === 'capture'
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !pointerIsInside(entry, event.target, registries.get(document) ?? [])) entry.close()
    }
    if (dismissOnOutsidePointer) document.addEventListener('pointerdown', onPointerDown, capture)
    return () => {
      if (dismissOnOutsidePointer) document.removeEventListener('pointerdown', onPointerDown, capture)
      registration.release()
    }
  }, [open, kind, surface, owner, dismissOnOutsidePointer])
}
