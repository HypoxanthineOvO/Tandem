/** Locale-aware number, duration and time formatting for the status board. */
import type { AmountUnit } from '../../quota-types.js';

/**
 * Format a positive duration as at most two units ("1 小时 40 分钟", "2 days").
 * @param ms - duration in milliseconds.
 * @param locale - BCP 47 tag of the UI language.
 * @returns the localized duration.
 */
export function formatDuration(ms: number, locale: string): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const unit = (value: number, name: 'day' | 'hour' | 'minute') => new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'long' }).format(value);
  if (minutes >= 2 * 1440) return unit(Math.round(minutes / 1440), 'day');
  if (minutes >= 1440) { const h = Math.floor((minutes % 1440) / 60); return h ? `${unit(1, 'day')} ${unit(h, 'hour')}` : unit(1, 'day'); }
  if (minutes >= 60) { const m = minutes % 60; const h = Math.floor(minutes / 60); return m && h < 10 ? `${unit(h, 'hour')} ${unit(m, 'minute')}` : unit(h, 'hour'); }
  return unit(minutes, 'minute');
}

/** Clock time of an hour bucket boundary, 24-hour in every locale (no AM/PM in Chinese, A-13). */
export function formatHour(at: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

/** Percent with at most one decimal; 1 renders as "100%". */
export function formatRate(rate: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(rate);
}

/** Integer with grouping. */
export function formatCount(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

/** Money keeps its currency; other units keep their reported label. */
export function formatAmount(value: number, unit: AmountUnit, locale: string): string {
  if (unit.unit === 'money' && /^[A-Z]{3}$/.test(unit.currency)) {
    try { return new Intl.NumberFormat(locale, { style: 'currency', currency: unit.currency }).format(value); }
    catch { /* RangeError for a code Intl does not know: fall through to the reported label. */ }
  }
  const label = unit.unit === 'money' ? unit.currency : unit.unit === 'points' ? unit.label : unit.label ?? unit.unit;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)} ${label}`;
}

/** Calendar date for an ISO `YYYY-MM-DD` release date; invalid input returns it verbatim. */
export function formatDate(iso: string, locale: string): string {
  const at = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(at) ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' }).format(at) : iso;
}
