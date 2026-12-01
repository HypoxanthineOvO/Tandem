/**
 * The three layout ranges of the frontend spec (01-tokens §10) and a hook that
 * follows the phone range. CSS writes the same numbers in media queries
 * (`max-width: 767px`, `min-width: 1200px`); no other breakpoint is allowed.
 * @module @deepseek-ai/dsh-client-ui-primitives/layout-breakpoints
 */
import { useEffect, useState } from 'react'

/** Width limits in CSS pixels. */
export const LAYOUT_BREAKPOINTS = Object.freeze({
  /** Widest phone layout width. */
  phoneMax: 767,
  /** Narrowest desktop layout width. */
  desktopMin: 1200,
})

/** Media query matching the phone layout. */
export const PHONE_MEDIA_QUERY = `(max-width: ${String(LAYOUT_BREAKPOINTS.phoneMax)}px)`

/**
 * Follow whether the viewport is in the phone range (< 768px).
 * Components use it to choose a phone presentation (a bottom sheet instead of
 * an anchored menu); sizes and type still come from CSS tokens.
 * @returns true while the phone media query matches.
 */
export function useIsPhoneLayout(): boolean {
  const [phone, setPhone] = useState(() => phoneQuery()?.matches ?? false)
  useEffect(() => {
    const query = phoneQuery()
    if (query === null) return
    const update = (): void => { setPhone(query.matches) }
    update()
    query.addEventListener('change', update)
    return () => { query.removeEventListener('change', update) }
  }, [])
  return phone
}

function phoneQuery(): MediaQueryList | null {
  return typeof window === 'undefined' || typeof window.matchMedia !== 'function'
    ? null
    : window.matchMedia(PHONE_MEDIA_QUERY)
}
