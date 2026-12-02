/** Inline 16px icon set for the vault panel and cards (no external assets). */
import { createElement, type ReactNode } from 'react'
import type { VaultIcon } from './labels.ts'

interface IconProps {
  readonly size?: number
  readonly className?: string
}

function svg(paths: ReactNode, viewBox = '0 0 16 16'): (props: IconProps) => ReactNode {
  return function Icon({ size = 16, className }: IconProps) {
    return createElement('svg', {
      width: size, height: size, viewBox, 'aria-hidden': true, focusable: 'false', className,
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    }, paths)
  }
}

export const IconEye = svg(createElement('g', null,
  createElement('path', { d: 'M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z' }),
  createElement('circle', { cx: 8, cy: 8, r: 2, fill: 'currentColor', stroke: 'none' })))
export const IconKey = svg(createElement('g', null,
  createElement('circle', { cx: 5, cy: 8, r: 3 }),
  createElement('path', { d: 'M8 8h6.5M12 8v2.5M14 8v2' })))
export const IconHand = svg(createElement('path', {
  d: 'M5 8V3.5a1 1 0 012 0V7m0-4.5a1 1 0 012 0V7m0-3.5a1 1 0 012 0V8m0-2a1 1 0 012 0v3.5A4.5 4.5 0 018.5 14 4 4 0 015 12L3 9.2a1 1 0 011.6-1.2L5 8.5',
}))
export const IconPerson = svg(createElement('g', null,
  createElement('circle', { cx: 8, cy: 5, r: 2.6 }),
  createElement('path', { d: 'M3 14c.6-2.8 2.6-4.2 5-4.2s4.4 1.4 5 4.2' }),
  createElement('path', { d: 'M2 2l12 12' })))
export const IconLock = svg(createElement('g', null,
  createElement('rect', { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }),
  createElement('path', { d: 'M5.2 7V5a2.8 2.8 0 015.6 0v2' })))
export const IconUnlock = svg(createElement('g', null,
  createElement('rect', { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }),
  createElement('path', { d: 'M5.2 7V5a2.8 2.8 0 015.4-1' })))
export const IconPlus = svg(createElement('path', { d: 'M8 3v10M3 8h10' }))
export const IconClose = svg(createElement('path', { d: 'M4 4l8 8M12 4l-8 8' }))
export const IconWarn = svg(createElement('g', null,
  createElement('path', { d: 'M8 2l6.5 11.5h-13z', strokeLinejoin: 'round' }),
  createElement('path', { d: 'M8 6.5v3.5M8 11.5v.5' })))
export const IconShield = svg(createElement('g', null,
  createElement('path', { d: 'M8 1.5l5.5 2v4.2c0 3.2-2.3 5.6-5.5 6.8-3.2-1.2-5.5-3.6-5.5-6.8V3.5z' }),
  createElement('path', { d: 'M5.5 8l1.8 1.8L10.8 6.3' })))
export const IconBan = svg(createElement('g', null,
  createElement('circle', { cx: 8, cy: 8, r: 5.8 }),
  createElement('path', { d: 'M4 12l8-8' })))
export const IconList = svg(createElement('path', { d: 'M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.5M2.5 8h.5M2.5 12h.5' }))
export const IconFile = svg(createElement('path', { d: 'M4 1.5h5.5L12.5 4.5V14.5h-8.5z' }))
export const IconCopy = svg(createElement('g', null,
  createElement('rect', { x: 5, y: 5, width: 8.5, height: 8.5, rx: 1.5 }),
  createElement('path', { d: 'M3 10.5V3.5A1 1 0 014 2.5h6.5' })))
export const IconSearch = svg(createElement('g', null,
  createElement('circle', { cx: 7, cy: 7, r: 4.5 }),
  createElement('path', { d: 'M10.5 10.5L14 14' })))
export const IconChevron = svg(createElement('path', { d: 'M4 6l4 4 4-4' }))
export const IconRight = svg(createElement('path', { d: 'M6 4l4 4-4 4' }))
export const IconCycle = svg(createElement('g', null,
  createElement('path', { d: 'M13 6.5A5 5 0 003.4 5M3 9.5a5 5 0 009.6 1.5' }),
  createElement('path', { d: 'M3 2.5V5.3h2.8M13 13.5v-2.8h-2.8' })))
export const IconUser = svg(createElement('g', null,
  createElement('circle', { cx: 8, cy: 5.5, r: 2.6 }),
  createElement('path', { d: 'M3 14c.6-2.8 2.6-4.2 5-4.2s4.4 1.4 5 4.2' })))
export const IconApi = svg(createElement('path', { d: 'M5 4L1.5 8 5 12M11 4l3.5 4-3.5 4M9.5 3l-3 10' }))
export const IconSubagent = svg(createElement('g', null,
  createElement('circle', { cx: 4, cy: 4, r: 1.8 }),
  createElement('circle', { cx: 12, cy: 12, r: 1.8 }),
  createElement('path', { d: 'M4 6v3.5a2.5 2.5 0 002.5 2.5H10' })))

/**
 * Icon for one permission level.
 * @param icon - level icon key.
 * @param props - size/class.
 * @returns the icon element.
 */
export function LevelIcon({ icon, ...props }: { readonly icon: VaultIcon } & IconProps): ReactNode {
  switch (icon) {
    case 'eye': return IconEye(props)
    case 'key': return IconKey(props)
    case 'hand': return IconHand(props)
    case 'person': return IconPerson(props)
  }
}
