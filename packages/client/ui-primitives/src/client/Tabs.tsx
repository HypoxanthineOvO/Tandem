/**
 * Tabs: page tabs with the single allowed selected style, a 2px accent
 * underline (frontend spec 02-components §11). Left-aligned on desktop
 * (36px), horizontally scrollable on phones (44px); `sticky` keeps the bar
 * under the page header inside the page's one scroll container. View switches
 * (list/card, tree/graph) use `SegmentedControl` instead.
 * @module @deepseek-ai/dsh-client-ui-primitives/Tabs
 */
import type { KeyboardEvent, ReactNode } from 'react'
import clsx from 'clsx'
import css from './Tabs.module.css'

/** One tab of {@link Tabs}. */
export interface TabItem<Value extends string> {
  value: Value
  /** Localized label. */
  label: ReactNode
  /** Optional trailing attention marker (CountBadge / StatusBadge). */
  badge?: ReactNode
  disabled?: boolean
}

/**
 * Render a controlled underline tab bar; the owner renders the panel with
 * `id={`${id}-${value}-panel`}` and `aria-labelledby={`${id}-${value}`}`.
 * @param props.id - base id for tab and panel ids.
 * @param props.items - tabs in order.
 * @param props.value - selected tab.
 * @param props.onChange - requested tab (click, Left/Right, Home/End).
 * @param props.label - localized accessible name of the tab list.
 * @param props.sticky - stick to the top of the scroll container.
 * @returns the tab list.
 */
export function Tabs<Value extends string>({ id, items, value, onChange, label, sticky = false, className }: {
  id: string
  items: readonly TabItem<Value>[]
  value: Value
  onChange: (value: Value) => void
  label: string
  sticky?: boolean
  className?: string | undefined
}) {
  const enabled = items.filter(item => item.disabled !== true)
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const index = enabled.findIndex(item => item.value === value)
    let next: TabItem<Value> | undefined
    if (event.key === 'ArrowRight') next = enabled[(index + 1) % enabled.length]
    else if (event.key === 'ArrowLeft') next = enabled[(index - 1 + enabled.length) % enabled.length]
    else if (event.key === 'Home') next = enabled[0]
    else if (event.key === 'End') next = enabled.at(-1)
    else return
    event.preventDefault()
    if (next === undefined || next.value === value) return
    onChange(next.value)
    const list = event.currentTarget.parentElement
    queueMicrotask(() => { list?.querySelector<HTMLButtonElement>(`[id="${id}-${next.value}"]`)?.focus() })
  }
  return (
    <div role="tablist" aria-label={label} className={clsx(css.tabs, sticky && css.sticky, className)}>
      {items.map((item) => {
        const active = item.value === value
        return (
          <button
            key={item.value}
            id={`${id}-${item.value}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`${id}-${item.value}-panel`}
            tabIndex={active ? 0 : -1}
            disabled={item.disabled === true}
            className={css.tab}
            onClick={() => { if (!active) onChange(item.value) }}
            onKeyDown={onKeyDown}
          >
            <span className={css.label}>{item.label}</span>
            {item.badge}
          </button>
        )
      })}
    </div>
  )
}
