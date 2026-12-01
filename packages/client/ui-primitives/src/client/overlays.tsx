/**
 * Overlay surfaces of the frontend spec 02-components §10: Popover (anchored
 * read-only detail), BottomSheet (phone menus, pickers, short forms), and
 * Drawer (medium-width left rail, phone side panel). All register with the
 * overlay manager (H-4: opening one closes the others that are not its
 * parent) and close on Escape and outside press. Copy is owner-localized.
 * @module @deepseek-ai/dsh-client-ui-primitives/overlays
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useOverlayLayer } from './overlay-manager.ts'
import { useModalLayer } from './useModalLayer.ts'
import { useAnchoredPosition } from './useAnchoredPosition.ts'
import css from './overlays.module.css'

/**
 * Render an anchored read-only detail bubble (desktop). Phones should render
 * the same content in a {@link BottomSheet}.
 * @param props.open - whether the popover shows.
 * @param props.anchorRef - trigger element; it stays outside-press exempt and is the overlay owner.
 * @param props.onClose - Escape, outside press, or displacement by another overlay.
 * @param props.label - localized accessible name.
 * @param props.width - 280–360 per spec; default 320.
 * @returns the portaled popover, or null while closed.
 */
export function Popover({ open, anchorRef, onClose, label, side = 'bottom', align = 'start', width = 320, children, className }: {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  onClose: () => void
  label: string
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  width?: number
  children?: ReactNode
  className?: string | undefined
}) {
  const panel = useRef<HTMLDivElement>(null)
  useOverlayLayer({ open, surface: panel, owner: anchorRef, onClose, dismissOnOutsidePointer: true })
  const position = useAnchoredPosition({ open, anchorRef, panelRef: panel, side, align, gap: 4, margin: 12 })
  useEscape(open, panel, onClose)
  if (!open) return null
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={label}
      className={clsx(css.popover, className)}
      data-menu-material
      style={{ ...position ?? { visibility: 'hidden' }, width }}
    >
      {children}
    </div>,
    document.body,
  )
}

// Escape closes a non-modal popup unless a modal dialog it is not part of owns the keyboard.
function useEscape(open: boolean, surface: RefObject<HTMLElement | null>, onClose: () => void): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!open) return
    const listener = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const active = document.activeElement
      if (active?.closest('[role="dialog"][aria-modal="true"]') && surface.current?.contains(active) !== true) return
      event.preventDefault()
      close.current()
    }
    document.addEventListener('keydown', listener)
    return () => { document.removeEventListener('keydown', listener) }
  }, [open, surface])
}

/** Height presets of {@link BottomSheet}. */
export type BottomSheetHeight = 'auto' | 'medium' | 'large'

/** Localized chrome of {@link BottomSheet}. */
export interface BottomSheetLabels {
  /** Bottom cancel row ("取消"); omitted, the sheet has no cancel row. */
  cancel?: string
  /** Accessible name of the drag handle ("拖动关闭"). */
  dragHandle: string
}

/**
 * Render a phone bottom sheet: top corners `radius-xl`, a drag handle, light
 * mask, and swipe-down to close once the content is scrolled to the top.
 * Heights: `auto` (content), `medium` (60%), `large` (90%).
 * @param props.open - whether the sheet shows.
 * @param props.onClose - cancel, mask press, Escape, swipe-down, or displacement.
 * @param props.title - localized accessible name; rendered as a heading when `showTitle`.
 * @param props.labels - localized cancel and drag-handle names.
 * @param props.children - sheet body; the body is the sheet's single scroll container.
 * @returns the portaled sheet, or null while closed.
 */
export function BottomSheet({ open, onClose, title, showTitle = false, height = 'auto', labels, children, className }: {
  open: boolean
  onClose: () => void
  title: string
  showTitle?: boolean
  height?: BottomSheetHeight
  labels: BottomSheetLabels
  children?: ReactNode
  className?: string | undefined
}) {
  const sheet = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState(0)
  const start = useRef<{ y: number; fromHandle: boolean } | null>(null)
  useOverlayLayer({ open, kind: 'popup', surface: sheet, onClose })
  useModalLayer(sheet, open, onClose)
  if (!open) return null
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>, fromHandle: boolean): void => {
    if (!fromHandle && (body.current?.scrollTop ?? 0) > 0) return
    start.current = { y: event.clientY, fromHandle }
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (start.current === null) return
    const delta = event.clientY - start.current.y
    if (!start.current.fromHandle && (body.current?.scrollTop ?? 0) > 0) { start.current = null; setDrag(0); return }
    setDrag(Math.max(0, delta))
  }
  const onPointerEnd = (): void => {
    if (start.current === null) return
    start.current = null
    const sheetHeight = sheet.current?.offsetHeight ?? 0
    if (drag > (sheetHeight > 0 ? Math.min(120, sheetHeight / 3) : 120)) onClose()
    setDrag(0)
  }
  return createPortal(
    <div className={css.sheetRoot} role="presentation">
      <div className={css.sheetMask} aria-hidden="true" onClick={onClose} />
      <div
        ref={sheet}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={clsx(css.sheet, className)}
        data-height={height}
        data-dragging={drag > 0 || undefined}
        style={drag > 0 ? { transform: `translateY(${String(drag)}px)` } : undefined}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div
          className={css.handleRow}
          role="button"
          tabIndex={-1}
          aria-label={labels.dragHandle}
          onPointerDown={(event) => { onPointerDown(event, true) }}
          onClick={onClose}
        >
          <span className={css.handle} aria-hidden="true" />
        </div>
        {showTitle && <h2 className={css.sheetTitle}>{title}</h2>}
        <div ref={body} className={css.sheetBody} onPointerDown={(event) => { onPointerDown(event, false) }}>
          {children}
        </div>
        {labels.cancel !== undefined && (
          <button type="button" className={css.sheetCancel} onClick={onClose}>{labels.cancel}</button>
        )}
      </div>
    </div>,
    document.body,
  )
}

/** One action row of a bottom-sheet action list (the phone form of a menu). */
export interface SheetAction {
  id: string
  label: string
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  /** Localized reason shown under a disabled row (phones show reasons inline). */
  disabledReason?: string
}

/**
 * Render menu actions as 52px bottom-sheet rows (02-components §10 menu on phones).
 * @param props.actions - rows in order.
 * @param props.onSelect - called with the chosen id; the owner closes the sheet.
 * @returns the action list.
 */
export function SheetActionList({ actions, onSelect }: { actions: readonly SheetAction[]; onSelect: (id: string) => void }) {
  return (
    <div className={css.actionList}>
      {actions.map(action => (
        <button
          key={action.id}
          type="button"
          className={css.actionRow}
          data-danger={action.danger === true || undefined}
          disabled={action.disabled === true}
          onClick={() => { onSelect(action.id) }}
        >
          {action.icon !== undefined && <span className={css.actionIcon} aria-hidden="true">{action.icon}</span>}
          <span className={css.actionText}>
            {action.label}
            {action.disabled === true && action.disabledReason !== undefined && (
              <span className={css.actionReason}>{action.disabledReason}</span>
            )}
          </span>
        </button>
      ))}
    </div>
  )
}

/**
 * Render a left drawer: 300px on medium screens, 85% on phones, swipe left to close.
 * It opens from a button (never from the screen edge, which belongs to back navigation).
 * @param props.open - whether the drawer shows.
 * @param props.onClose - mask press, Escape, swipe-left, or displacement.
 * @param props.label - localized accessible name.
 * @returns the portaled drawer, or null while closed.
 */
export function Drawer({ open, onClose, label, children, className }: {
  open: boolean
  onClose: () => void
  label: string
  children?: ReactNode
  className?: string | undefined
}) {
  const panel = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState(0)
  const start = useRef<{ x: number; y: number } | null>(null)
  useOverlayLayer({ open, surface: panel, onClose })
  useModalLayer(panel, open, onClose)
  if (!open) return null
  const end = (): void => {
    if (start.current === null) return
    start.current = null
    const width = panel.current?.offsetWidth ?? 0
    if (drag > (width > 0 ? Math.min(96, width / 3) : 96)) onClose()
    setDrag(0)
  }
  return createPortal(
    <div className={css.drawerRoot} role="presentation">
      <div className={css.drawerMask} aria-hidden="true" onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={clsx(css.drawer, className)}
        data-dragging={drag > 0 || undefined}
        style={drag > 0 ? { transform: `translateX(${String(-drag)}px)` } : undefined}
        onPointerDown={(event) => { start.current = { x: event.clientX, y: event.clientY } }}
        onPointerMove={(event) => {
          if (start.current === null) return
          const dx = start.current.x - event.clientX
          const dy = Math.abs(event.clientY - start.current.y)
          if (dy > Math.abs(dx) && drag === 0) { start.current = null; return }
          setDrag(Math.max(0, dx))
        }}
        onPointerUp={end}
        onPointerCancel={end}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}
