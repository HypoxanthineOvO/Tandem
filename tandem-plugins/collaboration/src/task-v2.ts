/** V2 task facts are optional until recorded; empty lists are an explicit review result. */
import { object } from './util.ts'

export interface TaskV2Facts {
  confirmed?: { id: string; text: string; sourceMessageId: string }[]
  openIssues?: { id: string; text: string }[]
  rejected?: { id: string; option: string; reason: string }[]
  baseline?: { text: string; evidence?: string }
  nonNegotiables?: { id: string; text: string }[]
}

export const TASK_V2_KEYS = ['confirmed', 'openIssues', 'rejected', 'baseline', 'nonNegotiables'] as const
const MAX_ITEMS = 64

export class InvalidTaskFact extends Error {
  constructor(readonly reasonCode: 'expected-array' | 'too-many-items' | 'expected-object' | 'expected-string' | 'invalid-fields', readonly fieldPath: string, message: string) {
    super(message)
  }
}

const rowOf = (value: unknown, path: string): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InvalidTaskFact('expected-object', path, 'Use an object.')
  return object(value)
}
const text = (row: Record<string, unknown>, field: string, path: string, max = 2048): string => {
  const value = row[field]
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new InvalidTaskFact('expected-string', `${path}.${field}`, `Use a nonblank string of at most ${max} characters.`)
  return value
}
function facts<T>(raw: unknown, path: string, parse: (row: Record<string, unknown>, path: string) => T): ({ id: string } & T)[] {
  if (!Array.isArray(raw)) throw new InvalidTaskFact('expected-array', path, 'Use an array of objects.')
  if (raw.length > MAX_ITEMS) throw new InvalidTaskFact('too-many-items', path, `Use at most ${MAX_ITEMS} items.`)
  const ids = new Set<string>()
  return raw.map((value, index) => {
    const item = `${path}[${index}]`, row = rowOf(value, item), id = text(row, 'id', item, 128)
    if (!/^[\w.:-]+$/.test(id) || ids.has(id)) throw new InvalidTaskFact('invalid-fields', `${item}.id`, 'Use a unique ID containing only ASCII letters, digits, underscores, dots, colons, or hyphens.')
    ids.add(id)
    return { id, ...parse(row, item) }
  })
}

/** Parse bounded structured task facts without interpreting them as user approval. */
export function parseTaskV2(row: Record<string, unknown>): TaskV2Facts {
  const result: TaskV2Facts = {}
  if (row.confirmed !== undefined) result.confirmed = facts(row.confirmed, 'confirmed', (value, path) => ({ text: text(value, 'text', path), sourceMessageId: text(value, 'sourceMessageId', path, 256) }))
  if (row.openIssues !== undefined) result.openIssues = facts(row.openIssues, 'openIssues', (value, path) => ({ text: text(value, 'text', path) }))
  if (row.rejected !== undefined) result.rejected = facts(row.rejected, 'rejected', (value, path) => ({ option: text(value, 'option', path), reason: text(value, 'reason', path) }))
  if (row.baseline !== undefined) {
    const baseline = rowOf(row.baseline, 'baseline')
    result.baseline = { text: text(baseline, 'text', 'baseline'), ...(baseline.evidence === undefined ? {} : { evidence: text(baseline, 'evidence', 'baseline') }) }
  }
  if (row.nonNegotiables !== undefined) result.nonNegotiables = facts(row.nonNegotiables, 'nonNegotiables', (value, path) => ({ text: text(value, 'text', path) }))
  return result
}
