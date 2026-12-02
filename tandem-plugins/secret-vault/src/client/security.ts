/**
 * Reveal and clipboard handling for user-initiated plaintext access.
 *
 * Plaintext exists only in the component that displays it: it is never stored
 * in the UI snapshot store, localStorage, the URL or a chat message. A reveal
 * masks itself after {@link REVEAL_MS}; a copy schedules one verified clipboard
 * clear after {@link CLIPBOARD_CLEAR_MS} and reports honestly when the
 * clipboard cannot be read back or cleared.
 */

/** Reveal window before the value masks itself again. */
export const REVEAL_MS = 10_000

/** Delay before the copied value is cleared from the clipboard. */
export const CLIPBOARD_CLEAR_MS = 30_000

/** Fixed mask: the length of a secret is not exposed either. */
export const SECRET_MASK = '••••••••••••'

/** Clipboard face used by the copy path (injectable for tests). */
export interface ClipboardLike {
  writeText(text: string): Promise<void>
  readText(): Promise<string>
}

/** Verified-clear outcome. */
export type ClearOutcome = 'cleared' | 'changed' | 'unavailable'

/** Scheduled action handle, so tests can drive the timer without waiting. */
export type Scheduler = (action: () => void, delayMs: number) => unknown

/**
 * Deadline of one reveal.
 * @param now - current instant.
 * @param revealMs - reveal window; the contract value is 10 seconds.
 * @returns epoch milliseconds when the value masks itself.
 */
export function concealDeadline(now: number, revealMs = REVEAL_MS): number {
  return now + revealMs
}

/**
 * Whole seconds left before a reveal masks itself.
 * @param deadline - epoch milliseconds from {@link concealDeadline}.
 * @param now - current instant.
 * @returns seconds remaining, floored at 0.
 */
export function concealSecondsLeft(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000))
}

/**
 * Copy a value and schedule one verified clear.
 *
 * The clear first reads the clipboard back: it clears only when the current
 * text still equals the copied value. A read or write failure returns
 * `unavailable` so the UI can tell the user the clipboard was not cleared
 * reliably.
 * @param clipboard - browser clipboard face.
 * @param value - plaintext the user asked to copy.
 * @param schedule - timer injection; the browser passes setTimeout.
 * @param delayMs - clear delay; defaults to 30 seconds.
 * @returns resolves once the copy is written and the clear is scheduled.
 */
export async function copySecret(
  clipboard: ClipboardLike,
  value: string,
  schedule: Scheduler = (action, delayMs) => setTimeout(action, delayMs),
  delayMs = CLIPBOARD_CLEAR_MS,
): Promise<void> {
  await clipboard.writeText(value)
  schedule(() => { void verifyAndClearClipboard(clipboard, value) }, delayMs)
}

/**
 * Clear the clipboard only when it still holds the copied value.
 * @param clipboard - browser clipboard face.
 * @param value - the value this session copied.
 * @returns whether it was cleared, left alone, or could not be inspected.
 */
export async function verifyAndClearClipboard(clipboard: ClipboardLike, value: string): Promise<ClearOutcome> {
  let current: string
  try {
    current = await clipboard.readText()
  } catch {
    return 'unavailable'
  }
  if (current !== value) return 'changed'
  try {
    await clipboard.writeText('')
    return 'cleared'
  } catch {
    return 'unavailable'
  }
}

/**
 * Notice key for one clear outcome.
 * @param outcome - verified-clear result.
 * @returns dictionary key of the notice text.
 */
export function clearNoticeKey(outcome: ClearOutcome): string {
  if (outcome === 'cleared') return 'editorCopyCleared'
  if (outcome === 'changed') return 'editorCopyChanged'
  return 'editorCopyClearUnavailable'
}
