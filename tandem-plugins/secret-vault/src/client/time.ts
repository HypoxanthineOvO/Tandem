/**
 * Time handling for grant terms and the panel: local `datetime-local` input is
 * converted to the strict RFC3339 form the grant contract requires and the
 * active time zone is always shown next to a local time. No local time without
 * an explicit offset ever reaches the host.
 */

/** Duration split used by localized labels. */
export interface DurationParts {
  readonly days: number
  readonly hours: number
  readonly minutes: number
  readonly expired: boolean
}

/** Result of converting one local time input into a grant deadline. */
export type LocalTimeConversion =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: 'empty' | 'invalid' | 'past' }

const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

/** Browser time zone name, falling back to the numeric offset. */
export function timeZoneName(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || numericOffset(new Date())
  } catch {
    return numericOffset(new Date())
  }
}

/**
 * Numeric zone offset of one instant, `+HH:MM` / `-HH:MM`.
 * @param date - instant to describe.
 * @returns the local offset in RFC3339 form.
 */
export function numericOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes >= 0 ? '+' : '-'
  const absolute = Math.abs(minutes)
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/**
 * Format one instant as RFC3339 in the browser's local offset.
 * @param date - instant to format.
 * @returns calendar-valid RFC3339 with an explicit numeric offset.
 */
export function rfc3339WithOffset(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + numericOffset(date)
}

/**
 * Parse one `datetime-local` value in the browser's local zone.
 * @param value - `YYYY-MM-DDTHH:mm` or `YYYY-MM-DDTHH:mm:ss`.
 * @returns the instant, or null for an empty/impossible value.
 */
export function parseLocalInput(value: string): Date | null {
  const match = LOCAL_INPUT.exec(value)
  if (match === null) return null
  const [, y, mo, d, h, mi, s] = match
  const year = Number(y), month = Number(mo), day = Number(d)
  const hour = Number(h), minute = Number(mi), second = s === undefined ? 0 : Number(s)
  const date = new Date(year, month - 1, day, hour, minute, second, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
    || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return null
  return date
}

/**
 * Convert a local time input into a grant deadline.
 * @param value - the `datetime-local` value.
 * @param now - current instant, used to reject a time that is not in the future.
 * @returns the RFC3339 value or the reason it was refused.
 */
export function localInputToRfc3339(value: string, now: Date): LocalTimeConversion {
  if (value.trim() === '') return { ok: false, reason: 'empty' }
  const date = parseLocalInput(value)
  if (date === null) return { ok: false, reason: 'invalid' }
  if (date.getTime() <= now.getTime()) return { ok: false, reason: 'past' }
  return { ok: true, value: rfc3339WithOffset(date) }
}

/** Format one instant as a local `datetime-local` input value. */
export function toLocalInputValue(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * Default “until” value: today 18:00 local when it is still ahead, else two hours from now.
 * @param now - current instant.
 * @returns the `datetime-local` value.
 */
export function defaultUntilLocal(now: Date): string {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0, 0, 0)
  if (today.getTime() > now.getTime() + 5 * 60_000) return toLocalInputValue(today)
  return toLocalInputValue(new Date(now.getTime() + 2 * 60 * 60_000))
}

/**
 * Split the distance to one deadline.
 * @param expiresAt - RFC3339 deadline.
 * @param now - current instant.
 * @returns days/hours/minutes remaining and whether it already expired.
 */
export function durationUntil(expiresAt: string, now: Date): DurationParts {
  const target = Date.parse(expiresAt)
  if (!Number.isFinite(target)) return { days: 0, hours: 0, minutes: 0, expired: true }
  const ms = target - now.getTime()
  if (ms <= 0) return { days: 0, hours: 0, minutes: 0, expired: true }
  const totalMinutes = Math.floor(ms / 60_000)
  return {
    days: Math.floor(totalMinutes / (24 * 60)),
    hours: Math.floor((totalMinutes % (24 * 60)) / 60),
    minutes: totalMinutes % 60,
    expired: false,
  }
}

/** Human local time with its zone, for card and grant rows. */
export function localTimeLabel(iso: string): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  return `${toLocalInputValue(date).replace('T', ' ')} (${timeZoneName()})`
}

/** `YYYY-MM-DD HH:mm` of one `datetime-local` input value. */
export function localInputLabel(value: string): string {
  return value.replace('T', ' ')
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * Short local timestamp for rows and audit records: `HH:mm` today,
 * `MM-DD HH:mm` otherwise.
 * @param iso - RFC3339 instant.
 * @param now - current instant.
 * @returns the short local label.
 */
export function shortTimeLabel(iso: string, now: Date): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return startOfDay(date) === startOfDay(now) ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
}
