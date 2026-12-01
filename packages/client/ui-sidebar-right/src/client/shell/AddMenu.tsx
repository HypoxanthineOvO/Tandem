import { useState, type ReactNode } from 'react'
import { IconPlusOutlineRegular, Menu, Tooltip, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PaneId } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import type { SidebarRightGuideBox, SidebarRightGuideGroup } from '../tab-registry.ts'
import type { SidebarRightKey } from '../locales.ts'
import css from './SidebarRight.module.css'

/** Section order of the add menu. */
const GROUPS: readonly SidebarRightGuideGroup[] = ['browse', 'run', 'tools']

/**
 * Build the menu entries: labelled sections in fixed order, each in entry order.
 * @param entries - the registry's guide boxes.
 * @param t - this package's translator.
 * @returns menu entries; empty when nothing can be added.
 */
export function addMenuEntries(
  entries: readonly SidebarRightGuideBox[],
  t: (key: SidebarRightKey) => string,
): MenuEntry[] {
  const sections: { id: string; label: string; items: readonly SidebarRightGuideBox[] }[] = [
    ...GROUPS.map(group => ({ id: group, label: t(`add.group.${group}`), items: entries.filter(entry => entry.group === group) })),
    { id: 'more', label: t('add.group.more'), items: entries.filter(entry => entry.group === undefined || !GROUPS.includes(entry.group)) },
  ]
  const out: MenuEntry[] = []
  for (const section of sections) {
    if (section.items.length === 0) continue
    out.push({ type: 'label', id: `group:${section.id}`, text: section.label })
    for (const entry of section.items) {
      const Icon = entry.icon
      out.push({
        id: `${entry.providerId}\u0000${entry.id}`,
        label: entry.title(),
        ...(Icon === undefined ? {} : { icon: <Icon size={14} /> }),
      })
    }
  }
  return out
}

/** One pane's add trigger and its grouped menu. */
export function AddMenu({ paneId, entries, t, label, onOpen }: {
  readonly paneId: PaneId
  readonly entries: readonly SidebarRightGuideBox[]
  readonly t: (key: SidebarRightKey) => string
  readonly label: string
  readonly onOpen: (kind: string, paneId: PaneId) => void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const items = addMenuEntries(entries, t)
  if (items.length === 0) return null
  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      align="end"
      portal
      items={items}
      onSelect={(id) => {
        setOpen(false)
        const entry = entries.find(candidate => `${candidate.providerId}\u0000${candidate.id}` === id)
        if (entry !== undefined) onOpen(entry.kind, paneId)
      }}
      anchor={(
        <Tooltip label={label} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            data-dockkit-add-tab={paneId}
            onClick={(event) => { event.stopPropagation(); setOpen(value => !value) }}
          >
            <IconPlusOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
    />
  )
}
