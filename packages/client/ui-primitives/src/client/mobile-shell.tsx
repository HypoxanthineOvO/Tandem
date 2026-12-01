/**
 * Phone shell components (frontend spec 02-components §18, 03-interaction
 * §12): BottomNav, PushPage, and FullscreenEditor. They render the surfaces
 * only; history, stacks, and page wiring belong to the shell that uses them.
 * @module @deepseek-ai/dsh-client-ui-primitives/mobile-shell
 */
import { useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { Button, GlyphButton } from './Button.tsx'
import { IconChevronLeftOutlineRegular, IconSendOutlineMedium } from './icons/index.tsx'
import { Modal } from './Modal.tsx'
import { useIsPhoneLayout } from './layout-breakpoints.ts'
import css from './mobile-shell.module.css'

/** One destination of {@link BottomNav}. */
export interface BottomNavItem<Id extends string> {
  id: Id
  /** Localized label (11px, 500). */
  label: string
  /** 20–24px glyph drawn with the medium stroke. */
  icon: ReactNode
  /** Amber dot: something here needs the user (waiting approvals), never a total. */
  attention?: boolean
  /** Localized accessible suffix for the dot, e.g. "需要处理". */
  attentionLabel?: string
}

/**
 * Render the phone bottom navigation (56px + bottom safe area, items ≥ 64px wide).
 * @param props.items - destinations in order (会话 · 任务 · 状态 · 更多).
 * @param props.value - current destination.
 * @param props.onSelect - a different item was chosen.
 * @param props.onReselect - the current item was tapped again (scroll its stack to top).
 * @param props.label - localized landmark name.
 * @param props.hidden - hide while a pushed page or the keyboard covers the screen.
 * @returns the navigation landmark.
 */
export function BottomNav<Id extends string>({ items, value, onSelect, onReselect, label, hidden = false, className }: {
  items: readonly BottomNavItem<Id>[]
  value: Id
  onSelect: (id: Id) => void
  onReselect?: ((id: Id) => void) | undefined
  label: string
  hidden?: boolean
  className?: string | undefined
}) {
  return (
    <nav aria-label={label} className={clsx(css.nav, className)} hidden={hidden}>
      {items.map((item) => {
        const active = item.id === value
        return (
          <button
            key={item.id}
            type="button"
            className={css.navItem}
            aria-current={active ? 'page' : undefined}
            aria-label={item.attention === true && item.attentionLabel !== undefined ? `${item.label} ${item.attentionLabel}` : undefined}
            onClick={() => { if (active) onReselect?.(item.id); else onSelect(item.id) }}
          >
            <span className={css.navIcon} aria-hidden="true">
              {item.icon}
              {item.attention === true && <span className={css.attention} />}
            </span>
            <span className={css.navLabel}>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )
}

/** Edge zone (px from the left edge) that starts a back swipe. */
const EDGE_SWIPE_ZONE = 20
/** Horizontal travel that completes a back swipe. */
const EDGE_SWIPE_DISTANCE = 72

/**
 * Render a pushed phone page: a 44px top bar (+ top safe area) with
 * "‹ parent", the title, and at most one action, over a body that is the
 * page's single scroll container (`overscroll-behavior: contain`).
 * @param props.title - localized page title.
 * @param props.backLabel - localized parent title (≤ 6 characters); omitted, no back button.
 * @param props.onBack - back navigation; the shell routes it through history.
 * @param props.action - optional single trailing action (text button or GlyphButton).
 * @param props.edgeSwipe - left-edge swipe calls `onBack` (standalone PWA only; browsers keep the system gesture).
 * @param props.children - page content.
 * @returns the page.
 */
export function PushPage({ title, backLabel, onBack, action, edgeSwipe = false, children, className, bodyClassName }: {
  title: string
  backLabel?: string | undefined
  onBack?: (() => void) | undefined
  action?: ReactNode
  edgeSwipe?: boolean
  children?: ReactNode
  className?: string | undefined
  bodyClassName?: string | undefined
}) {
  const swipe = useRef<{ x: number; y: number } | null>(null)
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    if (!edgeSwipe || onBack === undefined || event.clientX > EDGE_SWIPE_ZONE) return
    swipe.current = { x: event.clientX, y: event.clientY }
  }
  const onPointerUp = (event: ReactPointerEvent<HTMLElement>): void => {
    const start = swipe.current
    swipe.current = null
    if (start === null || onBack === undefined) return
    const dx = event.clientX - start.x
    if (dx > EDGE_SWIPE_DISTANCE && dx > Math.abs(event.clientY - start.y)) onBack()
  }
  return (
    <section className={clsx(css.page, className)} aria-label={title} onPointerDown={onPointerDown} onPointerUp={onPointerUp}>
      <header className={css.bar}>
        <div className={css.barStart}>
          {backLabel !== undefined && onBack !== undefined && (
            <button type="button" className={css.back} onClick={onBack}>
              <IconChevronLeftOutlineRegular aria-hidden="true" />
              <span className={css.backText}>{backLabel}</span>
            </button>
          )}
        </div>
        <h1 className={css.barTitle}>{title}</h1>
        <div className={css.barEnd}>{action}</div>
      </header>
      <div className={clsx(css.body, bodyClassName)}>{children}</div>
    </section>
  )
}

/** Localized chrome of {@link FullscreenEditor}. */
export interface FullscreenEditorLabels {
  /** Title / accessible name of the editor. */
  title: string
  /** Collapse action ("收起"). */
  collapse: string
  /** Send action ("发送"). */
  send: string
  /** Character count, already formatted by the owner ("128 字"). */
  count: string
  /** Desktop modal close name. */
  close: string
  /** Textarea placeholder. */
  placeholder?: string
}

/**
 * Edit a long draft full screen. Phones get a pushed page with
 * 收起 · count · 发送 and a bottom toolbar; desktop gets an 800px, 80vh modal
 * where Escape collapses and Ctrl/⌘+Enter sends. The draft is the owner's:
 * the same value backs the normal composer, so collapsing never loses text.
 * @param props.open - whether the editor shows.
 * @param props.value - shared draft text.
 * @param props.onChange - draft edits.
 * @param props.onCollapse - return to the normal composer.
 * @param props.onSend - send the draft; `canSend` gates the button.
 * @param props.toolbar - attachments, commands, and model label (phone bottom bar, desktop footer).
 * @returns the editor surface, or null while closed.
 */
export function FullscreenEditor({ open, value, onChange, onCollapse, onSend, canSend = true, labels, toolbar }: {
  open: boolean
  value: string
  onChange: (value: string) => void
  onCollapse: () => void
  onSend: () => void
  canSend?: boolean
  labels: FullscreenEditorLabels
  toolbar?: ReactNode
}) {
  const phone = useIsPhoneLayout()
  if (!open) return null
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (canSend) onSend()
    }
  }
  const textarea = (
    <textarea
      className={css.editorInput}
      value={value}
      placeholder={labels.placeholder}
      aria-label={labels.title}
      data-modal-autofocus
      onChange={(event) => { onChange(event.currentTarget.value) }}
      onKeyDown={onKeyDown}
    />
  )
  if (!phone) {
    return (
      <Modal
        open
        onClose={onCollapse}
        title={labels.title}
        closeLabel={labels.close}
        className={css.editorModal!}
        contentClassName={css.editorModalContent!}
        footer={(
          <div className={css.editorFooter}>
            <div className={css.editorTools}>{toolbar}</div>
            <span className={css.editorCount}>{labels.count}</span>
            <Button variant="outline" onClick={onCollapse}>{labels.collapse}</Button>
            <GlyphButton label={labels.send} variant="send" disabled={!canSend} onClick={onSend} icon={<IconSendOutlineMedium />} />
          </div>
        )}
      >
        {textarea}
      </Modal>
    )
  }
  return createPortal(
    <div className={css.editorPage} role="dialog" aria-modal="true" aria-label={labels.title}>
      <header className={css.bar}>
        <div className={css.barStart}>
          <button type="button" className={css.back} onClick={onCollapse}>{labels.collapse}</button>
        </div>
        <span className={css.barTitle}>{labels.count}</span>
        <div className={css.barEnd}>
          <GlyphButton
            label={labels.send}
            variant="send"
            disabled={!canSend}
            onClick={onSend}
            icon={<IconSendOutlineMedium />}
          />
        </div>
      </header>
      <div className={css.editorBody}>{textarea}</div>
      {toolbar !== undefined && <div className={css.editorToolbar}>{toolbar}</div>}
    </div>,
    document.body,
  )
}
