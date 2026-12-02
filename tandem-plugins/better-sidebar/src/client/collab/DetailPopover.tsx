/** Place the same node card beside the collaboration panel in either view. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useOverlayLayer } from '@deepseek-ai/dsh-client-ui-primitives'
import { createPortal } from 'react-dom'
import css from './collab.module.css'
export function DetailPopover({ id, onClose, children }: { id: string; onClose(): void; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: 12, top: 64 })
  const anchor = useRef<HTMLElement | null>(null)
  anchor.current = [...document.querySelectorAll<HTMLElement>('[data-node-anchor]')].find(node => node.dataset.nodeAnchor === id) ?? null
  // Shared overlay stack (H-4): a node menu or another popup displaces this card.
  useOverlayLayer({ open: true, surface: ref as RefObject<HTMLElement | null>, owner: anchor, onClose })
  useLayoutEffect(() => {
    const anchor = [...document.querySelectorAll<HTMLElement>('[data-node-anchor]')].find(node => node.dataset.nodeAnchor === id)
    const panel = anchor?.closest('[data-collab-panel]')?.getBoundingClientRect()
    const top = anchor?.getBoundingClientRect().top ?? 80
    const width = Math.min(380, window.innerWidth - 24)
    const left = panel && panel.left >= width + 24 ? panel.left - width - 12 : window.innerWidth - width - 12
    setPosition({ left: Math.max(12, left), top: Math.max(64, Math.min(top - 12, window.innerHeight - (ref.current?.offsetHeight ?? 400) - 16)) })
  }, [id, children])
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopImmediatePropagation()
      const back = anchor.current
      onClose()
      back?.focus()
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement
      if (ref.current?.contains(target) || target.closest('[data-node-anchor], [data-collab-view]')) return
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('mousedown', onDown) }
  }, [onClose])
  return createPortal(<div ref={ref} className={css.detailPopover} style={{ position: 'fixed', zIndex: 2147482000, ...position }} role="dialog">{children}</div>, document.body)
}
