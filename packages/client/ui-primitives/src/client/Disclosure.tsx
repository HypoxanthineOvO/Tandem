/**
 * Disclosure: the one fold control for sections, tree groups, "show more"
 * lists, and error details (frontend spec 02-components §9, H-7). It replaces
 * native `<details>` triangles and text toggles: a whole-row button with a
 * 16px line chevron that points right when collapsed and down when expanded.
 *
 * Two layouts:
 * - `section` (default): the row leads, the chevron sits at the row start,
 *   and the content follows the row.
 * - `more`: a trailing-chevron "show more" row. While expanded the content
 *   renders first and the row moves after it, reading the collapse label with
 *   an upward chevron (W-03, MF-25).
 *
 * `DisclosureRow` remains the 24px process row of tool cards and `FoldToggle`
 * the head-tail text toggle; new folds use this component.
 * @module @deepseek-ai/dsh-client-ui-primitives/Disclosure
 */
import { useId, type ReactNode } from 'react'
import clsx from 'clsx'
import { IconChevronRightOutlineRegular, IconChevronUpOutlineRegular } from './icons/index.tsx'
import css from './Disclosure.module.css'

/** Props of {@link Disclosure}. */
export interface DisclosureProps {
  /** Whether the content is shown; the owner keeps it (and remembers it across navigation). */
  open: boolean
  /** Called with the requested next state on row activation. */
  onOpenChange: (open: boolean) => void
  /** Localized row label while collapsed (and while expanded, unless `collapseLabel` is given). */
  label: ReactNode
  /** Localized row label while expanded; `more` rows read e.g. "收起". */
  collapseLabel?: ReactNode
  /** Optional muted trailing text such as a count. */
  meta?: ReactNode
  /** Optional leading icon placed after the chevron. */
  icon?: ReactNode
  /** Row layout; see the module description. */
  layout?: 'section' | 'more' | undefined
  /** Nesting depth; each level indents by `--dsh-disclosure-indent`. */
  level?: number | undefined
  /** Height animation; pass false for long content (over about 20 lines). */
  animate?: boolean | undefined
  /** Rendered only while open. */
  children?: ReactNode
  className?: string | undefined
  rowClassName?: string | undefined
}

/**
 * Render a controlled disclosure row and its content.
 * @param props - open state, change callback, localized labels, and layout.
 * @returns the disclosure group.
 */
export function Disclosure({
  open, onOpenChange, label, collapseLabel, meta, icon, layout = 'section', level = 0, animate = true,
  children, className, rowClassName,
}: DisclosureProps) {
  const contentId = useId()
  const text = open && collapseLabel !== undefined ? collapseLabel : label
  const chevron = layout === 'more'
    ? (open ? <IconChevronUpOutlineRegular /> : <IconChevronRightOutlineRegular />)
    : <IconChevronRightOutlineRegular className={css.rotating} />
  const row = (
    <button
      type="button"
      className={clsx(css.row, rowClassName)}
      data-layout={layout}
      aria-expanded={open}
      aria-controls={contentId}
      style={level > 0 ? { paddingInlineStart: `calc(var(--dsh-disclosure-indent) * ${String(level)})` } : undefined}
      onClick={() => { onOpenChange(!open) }}
    >
      {layout === 'section' && <span className={css.chevron} aria-hidden="true">{chevron}</span>}
      {icon !== undefined && <span className={css.icon} aria-hidden="true">{icon}</span>}
      <span className={css.label}>{text}</span>
      {meta !== undefined && <span className={css.meta}>{meta}</span>}
      {layout === 'more' && <span className={css.chevron} aria-hidden="true">{chevron}</span>}
    </button>
  )
  const content = (
    <div id={contentId} className={clsx(css.content, animate && css.animated)} hidden={!open}>
      {open && <div className={css.inner}>{children}</div>}
    </div>
  )
  return (
    <div className={clsx(css.root, className)} data-open={open || undefined}>
      {layout === 'more' && open ? <>{content}{row}</> : <>{row}{content}</>}
    </div>
  )
}
