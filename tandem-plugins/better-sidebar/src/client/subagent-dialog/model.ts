/**
 * The subagent dialog page's chip list (spec 04 §3.3): one right-column page
 * holds several child conversations behind a switch bar. Pure state helpers;
 * the body keeps the list in component state (the page is keepMounted, so the
 * list, each child's draft and scroll survive tab and Session switches).
 */

/** Chips shown in the bar before the rest go into the overflow menu. */
export const VISIBLE_CHIPS = 6

/** Child conversations kept mounted at once; the oldest unselected one is dropped beyond this. */
export const MAX_CHILDREN = 8

/** The page's chip list: resource addresses in open order, plus the selected one. */
export interface DialogChips {
  readonly addresses: readonly string[]
  readonly selected: string | undefined
}

/** The empty list. */
export const NO_CHIPS: DialogChips = { addresses: [], selected: undefined }

/** Storage key of one page's chip list (addresses only; no conversation content). */
function storageKey(tabId: string): string {
  return `dsh-better-sidebar.subagent-dialog.v1.${tabId}`
}

/**
 * The page's saved chip list, so a reload reopens the same children.
 * @param tabId - the page's tab id.
 * @returns the saved list, or the empty list when absent or unreadable.
 */
export function loadChips(tabId: string): DialogChips {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(tabId)) ?? 'null') as Partial<DialogChips> | null
    const addresses = Array.isArray(value?.addresses)
      ? value.addresses.filter((item): item is string => typeof item === 'string' && item.startsWith('dsh-resource://subagentchat/')).slice(0, MAX_CHILDREN)
      : []
    const selected = typeof value?.selected === 'string' && addresses.includes(value.selected) ? value.selected : addresses[0]
    return { addresses, selected }
  } catch {
    return NO_CHIPS
  }
}

/**
 * Save the page's chip list (best effort; storage failures keep the live list).
 * @param tabId - the page's tab id.
 * @param chips - the list to save; an empty list removes the entry.
 */
export function saveChips(tabId: string, chips: DialogChips): void {
  try {
    if (chips.addresses.length === 0) localStorage.removeItem(storageKey(tabId))
    else localStorage.setItem(storageKey(tabId), JSON.stringify(chips))
  } catch {
    // Storage unavailable or full: the list stays live for this page only.
  }
}

/**
 * Add (or re-select) one child conversation; beyond {@link MAX_CHILDREN} the
 * oldest unselected chip is dropped, which releases its Session reference.
 * @param chips - the current list.
 * @param address - the child's `dsh-resource://subagentchat/…` address.
 * @returns the next list with `address` selected.
 */
export function openChip(chips: DialogChips, address: string): DialogChips {
  if (chips.addresses.includes(address)) return { ...chips, selected: address }
  let addresses = [...chips.addresses, address]
  while (addresses.length > MAX_CHILDREN) {
    const victim = addresses.find(candidate => candidate !== address && candidate !== chips.selected) ?? addresses[0]!
    addresses = addresses.filter(candidate => candidate !== victim)
  }
  return { addresses, selected: address }
}

/**
 * Close one chip; selection moves to its right-hand neighbour, else the left.
 * @param chips - the current list.
 * @param address - the chip to close.
 * @returns the next list.
 */
export function closeChip(chips: DialogChips, address: string): DialogChips {
  const index = chips.addresses.indexOf(address)
  if (index < 0) return chips
  const addresses = chips.addresses.filter(candidate => candidate !== address)
  const selected = chips.selected !== address ? chips.selected : addresses[index] ?? addresses[index - 1]
  return { addresses, selected }
}
