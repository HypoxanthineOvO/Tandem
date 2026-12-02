import { describe, expect, it } from 'vitest'
import {
  defaultUntilLocal, durationUntil, localInputToRfc3339, numericOffset, parseLocalInput,
  rfc3339WithOffset, shortTimeLabel, timeZoneName, toLocalInputValue,
} from '../src/client/time.ts'

const NOW = new Date(2026, 10, 16, 17, 15, 0)

describe('local grant time conversion', () => {
  it('converts a local input to RFC3339 carrying an explicit numeric offset', () => {
    const converted = localInputToRfc3339('2026-11-17T08:00', NOW)
    expect(converted.ok).toBe(true)
    if (!converted.ok) return
    expect(converted.value).toMatch(/^2026-11-17T08:00:00[+-]\d{2}:\d{2}$/)
    expect(Date.parse(converted.value)).toBe(new Date(2026, 10, 17, 8, 0, 0).getTime())
  })

  it('refuses empty, impossible and past local times instead of guessing', () => {
    expect(localInputToRfc3339('', NOW)).toEqual({ ok: false, reason: 'empty' })
    expect(localInputToRfc3339('2026-02-30T08:00', NOW)).toEqual({ ok: false, reason: 'invalid' })
    expect(localInputToRfc3339('2026-11-16T10:00', NOW)).toEqual({ ok: false, reason: 'past' })
  })

  it('round-trips calendar values without shifting the wall clock', () => {
    const date = parseLocalInput('2026-11-17T08:05')
    expect(date).not.toBeNull()
    expect(toLocalInputValue(date as Date)).toBe('2026-11-17T08:05')
    expect(rfc3339WithOffset(date as Date).slice(0, 16)).toBe('2026-11-17T08:05')
  })

  it('defaults the until input to today 18:00 or two hours ahead', () => {
    expect(defaultUntilLocal(new Date(2026, 10, 16, 9, 0, 0))).toBe('2026-11-16T18:00')
    expect(defaultUntilLocal(new Date(2026, 10, 16, 17, 58, 0))).toBe('2026-11-16T19:58')
  })

  it('reports remaining time and expiry', () => {
    const until = new Date(NOW.getTime() + ((18 * 60 + 27) * 60_000)).toISOString()
    expect(durationUntil(until, NOW)).toEqual({ days: 0, hours: 18, minutes: 27, expired: false })
    expect(durationUntil('2026-11-16T00:00:00Z', NOW).expired).toBe(true)
  })

  it('exposes a numeric offset and a named zone for the card label', () => {
    expect(numericOffset(NOW)).toMatch(/^[+-]\d{2}:\d{2}$/)
    expect(timeZoneName()).not.toBe('')
  })

  it('labels a timestamp with the clock today and month-day otherwise', () => {
    const today = new Date(2026, 10, 16, 13, 42, 0).toISOString()
    const other = new Date(2026, 10, 15, 3, 5, 0).toISOString()
    expect(shortTimeLabel(today, NOW)).toBe('13:42')
    expect(shortTimeLabel(other, NOW)).toBe('11-15 03:05')
  })
})
