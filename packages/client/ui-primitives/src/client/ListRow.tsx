/**
 * ListRow: one row of a list (frontend spec 02-components §7). Single-line
 * rows are 32–36px on desktop and at least 48px on phones; a subtitle makes a
 * two-line row (48–56 / ≥60). Rows that open a next level show a trailing
 * chevron, hover fill, and a pointer cursor (I-3). Hover-only actions render
 * only on hover-capable pointers; phones reach them through a long-press menu
 * or swipe owned by the caller.
 * @module @deepseek-ai/dsh-client-ui-primitives/ListRow
 */
import type { MouseEvent, ReactNode } from 'react'
import clsx from 'clsx'
import { IconChevronRightOutlineRegular } from './icons/index.tsx'
import css from './ListRow.module.css'

/** Props of {@link ListRow}. */
export interface ListRowProps {
  /** Primary text, single line with ellipsis. */
  title: ReactNode
  /** Optional secondary line. */
  subtitle?: ReactNode
  /** Leading 16px (20px on phones) icon or status indicator. */
  leading?: ReactNode
  /** Trailing meta text (time, count). */
  meta?: ReactNode
  /** Actions revealed on hover (desktop); keep them out of phone layouts. */
  hoverActions?: ReactNode
  /** Shows the trailing chevron: the row opens a next level. */
  navigates?: boolean
  /** Selected-row fill (`sidebar-nav-item-active`). */
  selected?: boolean
  /** Caption text and no interaction (e.g. not generated yet). */
  disabled?: boolean
  /** Full text tooltip for truncated titles (desktop). */
  hint?: string | undefined
  /** Row activation; omitted, the row is static. */
  onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined
  /** Context-menu handlers from `useContextMenuTrigger`, spread onto the row. */
  rowProps?: Record<string, unknown> | undefined
  className?: string | undefined
}

/**
 * Render a list row.
 * @param props - content, state, and activation; see {@link ListRowProps}.
 * @returns the row element (a button when interactive).
 */
export function ListRow({
  title, subtitle, leading, meta, hoverActions, navigates = false, selected = false, disabled = false,
  hint, onClick, rowProps, className,
}: ListRowProps) {
  const interactive = onClick !== undefined && !disabled
  const content = (
    <>
      {leading !== undefined && <span className={css.leading} aria-hidden="true">{leading}</span>}
      <span className={css.text}>
        <span className={css.title}>{title}</span>
        {subtitle !== undefined && <span className={css.subtitle}>{subtitle}</span>}
      </span>
      {meta !== undefined && <span className={css.meta}>{meta}</span>}
      {navigates && <span className={css.chevron} aria-hidden="true"><IconChevronRightOutlineRegular /></span>}
    </>
  )
  return (
    <div
      className={clsx(css.row, className)}
      data-selected={selected || undefined}
      data-disabled={disabled || undefined}
      data-two-line={subtitle !== undefined || undefined}
    >
      {interactive
        ? (
          <button
            type="button"
            className={css.main}
            title={hint}
            aria-current={selected ? 'true' : undefined}
            onClick={onClick}
            {...rowProps}
          >
            {content}
          </button>
        )
        : <div className={css.main} title={hint} aria-disabled={disabled || undefined} {...rowProps}>{content}</div>}
      {hoverActions !== undefined && !disabled && <span className={css.actions}>{hoverActions}</span>}
    </div>
  )
}
