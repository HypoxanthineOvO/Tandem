/**
 * Empty, loading, and error states (frontend spec 02-components §16–§17,
 * 03-interaction §7–§8.1). Every string is an owner-localized prop.
 * @module @deepseek-ai/dsh-client-ui-primitives/feedback-states
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button } from './Button.tsx'
import { Disclosure } from './Disclosure.tsx'
import { writeClipboard } from './clipboard.ts'
import css from './feedback-states.module.css'

/** One owner action rendered as a button. */
export interface StateAction {
  label: string
  onClick: () => void
}

/**
 * Render an empty region: optional 24px icon, one sentence, at most one main action.
 * Say what appears here or how to start; for zero search results pass the
 * "没有匹配…" sentence and a clear-search action instead.
 * @param props.message - localized sentence.
 * @param props.icon - optional 24px glyph.
 * @param props.action - optional single main action (full width on phones).
 * @returns the empty state, placed in the upper third of its region.
 */
export function EmptyState({ message, icon, action, className }: {
  message: string
  icon?: ReactNode
  action?: StateAction | undefined
  className?: string | undefined
}) {
  return (
    <div className={clsx(css.empty, className)}>
      {icon !== undefined && <span className={css.emptyIcon} aria-hidden="true">{icon}</span>}
      <p className={css.message}>{message}</p>
      {action !== undefined && (
        <Button variant="primary" className={css.emptyAction} onClick={action.onClick}>{action.label}</Button>
      )}
    </div>
  )
}

/** Timing for {@link useDelayedVisibility}; values are the 03-interaction §8.1 references. */
export interface DelayedVisibilityOptions {
  /** Wait before a skeleton appears; data arriving earlier never shows one. Default 150 ms (300 ms for cached views). */
  delayMs?: number
  /** Once shown, stay at least this long so the skeleton never flashes. Default 300 ms. */
  minVisibleMs?: number
  /** After this long, `slow` turns true for a "仍在加载…" hint. Default 5000 ms. */
  slowMs?: number
}

/**
 * Decide whether a loading placeholder is visible: hidden for fast loads,
 * then held for a minimum time once shown.
 * @param loading - whether the data is still pending.
 * @param options - delay, minimum visible time, and slow-hint threshold.
 * @returns `visible` (render the skeleton) and `slow` (show the still-loading hint).
 */
export function useDelayedVisibility(loading: boolean, options: DelayedVisibilityOptions = {}): { visible: boolean; slow: boolean } {
  const { delayMs = 150, minVisibleMs = 300, slowMs = 5000 } = options
  const [visible, setVisible] = useState(false)
  const [slow, setSlow] = useState(false)
  const shownAt = useRef<number | null>(null)
  useEffect(() => {
    if (loading) {
      const show = setTimeout(() => { shownAt.current = Date.now(); setVisible(true) }, delayMs)
      const hint = setTimeout(() => { setSlow(true) }, slowMs)
      return () => { clearTimeout(show); clearTimeout(hint) }
    }
    setSlow(false)
    if (shownAt.current === null) return
    const remaining = Math.max(0, minVisibleMs - (Date.now() - shownAt.current))
    const hide = setTimeout(() => { shownAt.current = null; setVisible(false) }, remaining)
    return () => { clearTimeout(hide) }
  }, [loading, delayMs, minVisibleMs, slowMs])
  return { visible, slow }
}

/**
 * Render a skeleton block with the final content's dimensions (no text, no spinner).
 * @param props.width - CSS width; defaults to 100%.
 * @param props.height - CSS height; defaults to one control line.
 * @param props.shape - `line` (rounded bar), `block` (card), or `circle` (avatar).
 * @returns the decorative placeholder, hidden from assistive technology.
 */
export function Skeleton({ width, height, shape = 'line', className }: {
  width?: string | number
  height?: string | number
  shape?: 'line' | 'block' | 'circle'
  className?: string | undefined
}) {
  const style: CSSProperties = {}
  if (width !== undefined) style.width = width
  if (height !== undefined) style.height = height
  return <span aria-hidden="true" className={clsx(css.skeleton, className)} data-shape={shape} style={style} />
}

/**
 * Swap between a same-sized skeleton and the content without flashes:
 * fast data renders directly, slow data shows the skeleton for at least the
 * minimum time, and content then fades in in place. Owners with cached data
 * pass `loading={false}` and render the cached content instead.
 * @param props.loading - whether the data is pending.
 * @param props.skeleton - placeholder shaped like the final content.
 * @param props.slowLabel - localized "仍在加载…" shown after the slow threshold.
 * @param props.busyLabel - localized accessible name announced while loading.
 * @param props.children - the content, rendered once loading ends.
 * @returns the gated region.
 */
export function SkeletonGate({ loading, skeleton, slowLabel, busyLabel, children, timing, className }: {
  loading: boolean
  skeleton: ReactNode
  slowLabel: string
  busyLabel: string
  children?: ReactNode
  timing?: DelayedVisibilityOptions
  className?: string | undefined
}) {
  const { visible, slow } = useDelayedVisibility(loading, timing)
  if (visible) {
    return (
      <div className={clsx(css.gate, className)} aria-busy="true" aria-label={busyLabel}>
        {skeleton}
        {slow && <p className={css.slow}>{slowLabel}</p>}
      </div>
    )
  }
  if (loading) return <div className={clsx(css.gate, className)} aria-busy="true" aria-label={busyLabel} />
  return <div className={clsx(css.gate, css.reveal, className)}>{children}</div>
}

/** Localized chrome for {@link ErrorState}. */
export interface ErrorStateLabels {
  /** Disclosure row, e.g. "详情". */
  details: string
  /** Copy button, e.g. "复制". */
  copy: string
  /** Copy confirmation, e.g. "复制成功". */
  copied: string
}

/**
 * Render a failure as one plain-language sentence with optional actions and a
 * collapsed, copyable "详情" holding the raw error (paths, codes, stacks).
 * Raw text never appears outside the details (H-5).
 * @param props.message - localized result sentence, e.g. "额度查询失败".
 * @param props.details - raw diagnostic text; omitted, no details row renders.
 * @param props.actions - e.g. 重试 and 去设置; the first is the main action.
 * @param props.layout - `block` centers in its region; `inline` sits in a row or card.
 * @param props.labels - localized details/copy chrome.
 * @returns the error state.
 */
export function ErrorState({ message, details, actions = [], layout = 'block', labels, className }: {
  message: string
  details?: string | undefined
  actions?: readonly StateAction[]
  layout?: 'block' | 'inline'
  labels: ErrorStateLabels
  className?: string | undefined
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className={clsx(css.error, className)} data-layout={layout} role="alert">
      <p className={css.message}>{message}</p>
      {actions.length > 0 && (
        <div className={css.actions}>
          {actions.map((action, index) => (
            <Button key={action.label} size="sm" variant={index === 0 ? 'outline' : 'ghost'} onClick={action.onClick}>
              {action.label}
            </Button>
          ))}
        </div>
      )}
      {details !== undefined && details !== '' && (
        <Disclosure open={open} onOpenChange={setOpen} label={labels.details} className={css.details}>
          <DetailsBlock text={details} copyLabel={labels.copy} copiedLabel={labels.copied} />
        </Disclosure>
      )}
    </div>
  )
}

/**
 * Monospace raw-detail block with a copy button (used inside a details disclosure).
 * @param props.text - the raw diagnostic text.
 * @param props.copyLabel - localized copy action.
 * @param props.copiedLabel - localized confirmation after copying.
 * @returns the details block.
 */
export function DetailsBlock({ text, copyLabel, copiedLabel }: { text: string; copyLabel: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => { setCopied(false) }, 1500)
    return () => { clearTimeout(timer) }
  }, [copied])
  return (
    <div className={css.detailsBlock}>
      <pre className={css.raw}>{text}</pre>
      <Button size="sm" variant="ghost" onClick={() => { void writeClipboard(text).then((ok) => { setCopied(ok) }) }}>
        {copied ? copiedLabel : copyLabel}
      </Button>
    </div>
  )
}

/** Abnormal states a status badge may show (H-6); normal states have no badge. */
export type StatusBadgeState = 'locked' | 'disconnected' | 'failed' | 'pending' | 'exhausted' | 'warning'

/**
 * Render a dot-and-word status badge only for abnormal states (H-6).
 * Pass `state={null}` (or omit it) for normal states; nothing renders.
 * @param props.state - abnormal state, or null for none.
 * @param props.label - localized short word, e.g. "已锁定", "查询失败".
 * @param props.title - optional localized reason on hover.
 * @returns the badge, or null.
 */
export function StatusBadge({ state, label, title, className }: {
  state?: StatusBadgeState | null
  label: string
  title?: string | undefined
  className?: string | undefined
}) {
  if (state === undefined || state === null) return null
  return (
    <span className={clsx(css.badge, className)} data-state={state} title={title}>
      <span className={css.dot} aria-hidden="true" />
      {label}
    </span>
  )
}

/**
 * Render a count of items that need the user's attention; nothing when zero.
 * Do not use it for totals (02-components §6).
 * @param props.count - items awaiting the user.
 * @param props.label - localized accessible name, e.g. "2 项待确认".
 * @returns the capsule, or null.
 */
export function CountBadge({ count, label, className }: { count: number; label: string; className?: string | undefined }) {
  if (count <= 0) return null
  return <span className={clsx(css.count, className)} aria-label={label}>{count > 99 ? '99+' : String(count)}</span>
}
