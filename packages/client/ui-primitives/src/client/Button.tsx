// Button: token-styled button atom. Variants map to the --dsw-alias-button-*
// fill families; no framework imports, all behavior via props.

import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import clsx from 'clsx'
import css from './Button.module.css'

/**
 * Visual variant:
 * - `primary`: near-black fill, the one main action of a view.
 * - `outline`: hairline stroke, secondary actions such as Cancel.
 * - `ghost`: no fill until hover; toolbars and inline actions.
 * - `danger`: ghost geometry with error-red text; Delete, Revoke, Clear.
 * - `danger-confirm`: solid error-red fill; the single confirming button of a destructive confirmation.
 * - `send`: round accent fill; only the composer and full-screen editor send buttons.
 * - `toolbar`: translucent fill over media (image previews).
 */
export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar' | 'danger' | 'danger-confirm' | 'send'

type ButtonProps = {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
  /** Localized reason shown as the hover title while `disabled`; phone callers also render it inline. */
  disabledReason?: string | undefined
  className?: string | undefined
  children?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>

/**
 * Render a button. Heights follow `--dsh-control-h-md`/`-sm` (36/28 on desktop,
 * 44/36 under 768px), and the `sm` hit area extends to `--dsh-hit-min` with a
 * transparent outset.
 * @param props.variant - visual family (default 'ghost').
 * @param props.size - 'md' control with 12px corners or 'sm' control with 8px corners.
 * @param props.icon - optional leading icon node.
 * @param props.disabledReason - hover explanation while disabled; ignored when enabled.
 * @param ref - native button for focus management and overlay anchors.
 * @returns the button element; native button attributes pass through.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  variant = 'ghost', size = 'md', icon, disabledReason, className, children, title, ...rest
}, ref) {
  const hint = rest.disabled === true && disabledReason !== undefined ? disabledReason : title
  return (
    <button
      ref={ref}
      type="button"
      className={clsx(css.button, css[variant], css[size], className)}
      title={hint}
      {...rest}
    >
      {icon != null && <span className={css.icon}>{icon}</span>}
      {children}
    </button>
  )
})

type IconButtonProps = {
  /** Localized accessible name, also the hover title. */
  label: string
  icon: ReactNode
  variant?: 'ghost' | 'danger' | 'send'
  disabledReason?: string | undefined
  className?: string | undefined
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'aria-label'>

/**
 * Render a square icon-only button (28 visual / 32 hit on desktop, 36 / 44 on phones).
 * @param props.label - localized accessible name and hover title.
 * @param props.icon - the 16px glyph.
 * @param props.variant - `ghost` (default), `danger`, or the round `send` action.
 * @param ref - native button.
 * @returns the button element.
 */
export const GlyphButton = forwardRef<HTMLButtonElement, IconButtonProps>(function GlyphButton({
  label, icon, variant = 'ghost', disabledReason, className, title, ...rest
}, ref) {
  const hint = rest.disabled === true && disabledReason !== undefined ? disabledReason : (title ?? label)
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={hint}
      className={clsx(css.button, css.iconOnly, css[variant], className)}
      {...rest}
    >
      <span className={css.icon} aria-hidden="true">{icon}</span>
    </button>
  )
})
