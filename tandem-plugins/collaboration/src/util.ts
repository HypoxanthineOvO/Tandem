/** Narrow JSON/durable input without accepting configured values as actual evidence. */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
export interface ObservedEvent { type: string; seq?: number; time: number; data: unknown }
export function text(value: unknown): string {
  const row = object(value)
  if (typeof value === 'string') return value
  if (typeof row.text === 'string') return row.text
  if (Array.isArray(row.content)) return row.content.map(part => object(part).type === 'text' ? object(part).text : '').filter(item => typeof item === 'string').join(' ')
  return ''
}
export function snippet(value: string): string {
  return value.replace(/\b(?:sk-|eyJ)[A-Za-z0-9_.-]{12,}/g, '[已隐藏]').replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]').replace(/\s+/g, ' ').trim().slice(0, 280)
}

/** Keep Markdown and paragraph breaks in bounded detail text. */
export function detailText(value: string): string {
  return value.replace(/\b(?:sk-|eyJ)[A-Za-z0-9_.-]{12,}/g, '[已隐藏]').replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]').trim().slice(0, 16384)
}
