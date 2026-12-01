/**
 * Confirmation components (frontend spec 02-components §13, §14):
 * - `InlineConfirmCard`: in-flow approval card (AI requests, vault "需确认")
 *   with exactly one allow and one deny action; never a modal.
 * - `ConfirmPopover`: irreversible single-item confirmation — an anchored
 *   bubble on desktop, an action sheet on phones.
 * - `DestructiveConfirmDialog`: irreversible batch or high-risk confirmation
 *   listing the affected scope, with a red button naming the action.
 * Button text is always the action itself ("删除", "删除 12 个文件"), never 确定.
 * Reversible actions take no confirmation; offer Undo in a toast instead.
 * @module @deepseek-ai/dsh-client-ui-primitives/confirmations
 */
import type { ReactNode, RefObject } from 'react'
import clsx from 'clsx'
import { Button } from './Button.tsx'
import { Modal } from './Modal.tsx'
import { BottomSheet, Popover } from './overlays.tsx'
import { useIsPhoneLayout } from './layout-breakpoints.ts'
import css from './confirmations.module.css'

/** Visual emphasis of an {@link InlineConfirmCard}; a full 1px outline, never a side stripe. */
export type InlineCardTone = 'warn' | 'error' | 'accent'

/**
 * Render an in-flow confirmation card. While pending it shows the sentence,
 * the purpose, and the two actions; once resolved it collapses to one line.
 * @param props.title - localized sentence, e.g. "AI 请求使用 ‹条目名›".
 * @param props.purpose - optional reason given by the requester (shown as-is).
 * @param props.icon - leading glyph.
 * @param props.tone - outline color; `warn` for waiting-on-user (default).
 * @param props.primary - main action, e.g. 允许本次.
 * @param props.secondary - optional second action, e.g. 拒绝.
 * @param props.busy - disables both actions while the owner's request is in flight.
 * @param props.resolved - localized one-line result ("已允许 · 22:10"); renders the collapsed form.
 * @param props.children - optional extra body (details disclosure, answer field).
 * @returns the card.
 */
export function InlineConfirmCard({
  title, purpose, icon, tone = 'warn', primary, secondary, busy = false, resolved, children, className, id,
}: {
  title: string
  purpose?: string | undefined
  icon?: ReactNode
  tone?: InlineCardTone
  primary?: { label: string; onClick: () => void; disabled?: boolean; disabledReason?: string } | undefined
  secondary?: { label: string; onClick: () => void } | undefined
  busy?: boolean
  resolved?: string | undefined
  children?: ReactNode
  className?: string | undefined
  id?: string | undefined
}) {
  if (resolved !== undefined) {
    return <div id={id} className={clsx(css.resolved, className)}>{resolved}</div>
  }
  return (
    <section id={id} className={clsx(css.card, className)} data-tone={tone} aria-label={title}>
      <div className={css.head}>
        {icon !== undefined && <span className={css.icon} aria-hidden="true">{icon}</span>}
        <div className={css.text}>
          <p className={css.title}>{title}</p>
          {purpose !== undefined && purpose !== '' && <p className={css.purpose}>{purpose}</p>}
        </div>
      </div>
      {children}
      {(primary !== undefined || secondary !== undefined) && (
        <div className={css.actions}>
          {primary !== undefined && (
            <Button
              variant="primary"
              size="sm"
              className={css.action}
              disabled={busy || primary.disabled === true}
              disabledReason={primary.disabledReason}
              onClick={primary.onClick}
            >
              {primary.label}
            </Button>
          )}
          {secondary !== undefined && (
            <Button variant="outline" size="sm" className={css.action} disabled={busy} onClick={secondary.onClick}>
              {secondary.label}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}

/** Localized copy of a {@link ConfirmPopover}. */
export interface ConfirmPopoverLabels {
  /** Question naming the target, e.g. "删除 report.md？". */
  question: string
  /** Optional consequence line (file count, uncommitted changes). */
  impact?: string
  /** Red action button, e.g. "删除". */
  confirm: string
  /** Cancel action. */
  cancel: string
  /** Phone sheet drag-handle name. */
  dragHandle: string
}

/**
 * Confirm one irreversible single-item action: anchored bubble on desktop,
 * bottom action sheet on phones (02-components §14 second level).
 * @param props.open - whether the confirmation shows.
 * @param props.anchorRef - the control that asked (the menu row's trigger).
 * @param props.labels - localized question, impact, confirm, and cancel copy.
 * @param props.busy - disables the confirm button while the owner deletes.
 * @param props.onConfirm - the owner performs the action and closes.
 * @param props.onCancel - cancel, Escape, outside press, or displacement.
 * @returns the confirmation surface, or null while closed.
 */
export function ConfirmPopover({ open, anchorRef, labels, busy = false, onConfirm, onCancel }: {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  labels: ConfirmPopoverLabels
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const phone = useIsPhoneLayout()
  const body = (
    <div className={css.confirmBody}>
      <p className={css.question}>{labels.question}</p>
      {labels.impact !== undefined && <p className={css.impact}>{labels.impact}</p>}
      <div className={css.confirmActions} data-phone={phone || undefined}>
        <Button variant="outline" size={phone ? 'md' : 'sm'} onClick={onCancel}>{labels.cancel}</Button>
        <Button variant="danger-confirm" size={phone ? 'md' : 'sm'} disabled={busy} onClick={onConfirm}>{labels.confirm}</Button>
      </div>
    </div>
  )
  if (phone) {
    return (
      <BottomSheet open={open} onClose={onCancel} title={labels.question} labels={{ dragHandle: labels.dragHandle }}>
        {body}
      </BottomSheet>
    )
  }
  return (
    <Popover open={open} anchorRef={anchorRef} onClose={onCancel} label={labels.question} width={280}>
      {body}
    </Popover>
  )
}

/**
 * Confirm an irreversible batch or high-risk action in a modal (full screen on
 * phones) that lists what will be affected (02-components §14 third level).
 * @param props.title - localized title, e.g. "删除 12 个文件？".
 * @param props.impact - localized consequence sentence.
 * @param props.items - affected names (shown verbatim; long lists scroll).
 * @param props.confirmLabel - red button naming the action, e.g. "删除 12 个文件".
 * @returns the dialog, or null while closed.
 */
export function DestructiveConfirmDialog({
  open, title, impact, items = [], confirmLabel, cancelLabel, closeLabel, busy = false, onConfirm, onCancel,
}: {
  open: boolean
  title: string
  impact?: string | undefined
  items?: readonly string[]
  confirmLabel: string
  cancelLabel: string
  closeLabel: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      closeLabel={closeLabel}
      className={css.dialog!}
      footer={(
        <>
          <Button variant="outline" onClick={onCancel}>{cancelLabel}</Button>
          <Button variant="danger-confirm" disabled={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      )}
    >
      {impact !== undefined && <p className={css.impact}>{impact}</p>}
      {items.length > 0 && (
        <ul className={css.items}>
          {items.map(item => <li key={item}>{item}</li>)}
        </ul>
      )}
    </Modal>
  )
}
