import type { Redactor, StreamSanitizer, SynchronousPublicationPolicy } from '../contract/modules.ts'
import type { JsonValue } from '../contract/common.ts'
import { EntryIdSchema, FieldIdSchema, VaultError } from '../contract/common.ts'
export type { Redactor } from '../contract/modules.ts'

interface Pattern { text: string; marker: string; bytes?: Buffer; percent?: RegExp }
/**
 * Cookie subvalues shorter than this many characters are not registered on their own:
 * they collide with ordinary output (timestamps, counters, single digits) and would
 * fail every later publication. The complete header value stays registered whatever
 * its length, so short subvalues remain masked while the full cookie is present.
 */
const minimumCookieValueChars = 8
/** Configured validation bounds; oversize values are rejected, never partially registered. */
export interface RedactorOptions { fieldBytes: number; maxPatternChars: number; initialReady?: boolean }

/** Sanitizer health gate; vault lock and backend availability do not change this state. */
export interface ManagedRedactor extends Redactor { setReady(ready: boolean): void }
/** Private synchronous dictionary; old values remain registered until all producers stop and dispose runs. */
export function createRedactor(options: RedactorOptions): ManagedRedactor {
  if (!Number.isSafeInteger(options.fieldBytes) || options.fieldBytes <= 0 || !Number.isSafeInteger(options.maxPatternChars) || options.maxPatternChars <= 0) throw new Error('INVALID_CONFIG')
  let disposed = false, ready = options.initialReady ?? true
  const patterns: Pattern[] = []
  let longestBytes = 1
  const check = (): void => { if (disposed || !ready) throw new Error('REDACTION_UNAVAILABLE') }
  const build = (entryId: string, fieldId: string, value: string, added: Pattern[]): void => {
    if (disposed) throw new Error('REDACTION_UNAVAILABLE')
    if (!EntryIdSchema.safeParse(entryId).success || !FieldIdSchema.safeParse(fieldId).success) throw new Error('INVALID_REFERENCE')
    if (Buffer.byteLength(value, 'utf8') > options.fieldBytes) throw new Error('FIELD_TOO_LARGE')
    // Empty values have no nonempty reflection and must not match every position.
    if (value.length === 0) return
    const marker = `[vault:${entryId}/${fieldId}]`
    const materials = new Set([value])
    // Cookie strings register the complete header plus every parsed value that is
    // long enough to be registered alone; shorter subvalues live on only inside the
    // complete header pattern.
    if (value.includes('=')) {
      for (const part of value.split(';')) {
        const at = part.indexOf('=')
        if (at >= 0) {
          let item = part.slice(at + 1).trim()
          if (item.startsWith('"') && item.endsWith('"')) item = item.slice(1, -1)
          if (item.length >= minimumCookieValueChars) materials.add(item)
        }
      }
    }
    for (const material of materials) {
      const bytes = Buffer.from(material, 'utf8')
      const encoded = encodeURIComponent(material)
      const variants = new Set([
        material, JSON.stringify(material).slice(1, -1), encoded,
        bytes.toString('base64'), bytes.toString('base64').replace(/=+$/u, ''), bytes.toString('base64url'), bytes.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_'),
      ])
      for (const text of variants) {
        if (text.length > options.maxPatternChars) throw new Error('FIELD_TOO_LARGE')
        if (!patterns.some(p => p.text === text) && !added.some(p => p.text === text)) {
          added.push({ text, marker, bytes: Buffer.from(text) })
        }
      }
      // Hex digits may independently vary in case, without folding ordinary URL characters.
      if (encoded.includes('%')) {
        const expression = encoded.split(/(%[0-9A-Fa-f]{2})/u).map(part => /^%[0-9A-Fa-f]{2}$/u.test(part)
          ? '%' + [...part.slice(1)].map(char => /[a-f]/iu.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : char).join('')
          : part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('')
        added.push({ text: encoded, marker, percent: new RegExp(expression, 'gu') })
      }
    }
  }
  const stage = (entryId: string, values: Readonly<Record<string, string>>) => {
    const added: Pattern[] = []
    for (const [fieldId, value] of Object.entries(values)) build(entryId, fieldId, value, added)
    return () => {
      if (disposed) throw new Error('REDACTION_UNAVAILABLE')
      for (const pattern of added) {
        patterns.push(pattern)
        longestBytes = Math.max(longestBytes, pattern.bytes?.length ?? pattern.text.length)
      }
    }
  }
  const register = (entryId: string, fieldId: string, value: string) => stage(entryId, { [fieldId]: value })()
  const nextMatch = (text: string, from: number): { at: number; length: number; marker: string } | undefined => {
    let best: { at: number; length: number; marker: string } | undefined
    for (const pattern of patterns) {
      let at: number
      let length = pattern.text.length
      if (pattern.percent) {
        pattern.percent.lastIndex = from
        const match = pattern.percent.exec(text)
        at = match?.index ?? -1
        length = match?.[0].length ?? length
      } else at = text.indexOf(pattern.text, from)
      if (at >= 0 && (best === undefined || at < best.at || at === best.at && length > best.length)) best = { at, length, marker: pattern.marker }
    }
    return best
  }
  const consume = (text: string, limit: number): { output: string; rest: string } => {
    let output = '', at = 0
    while (at < limit) {
      const match = nextMatch(text, at)
      if (!match || match.at >= limit) { output += text.slice(at, limit); at = limit; break }
      if (nextMatch(match.marker, 0)) throw new Error('REDACTION_UNAVAILABLE')
      output += text.slice(at, match.at) + match.marker
      at = match.at + match.length
    }
    return { output, rest: text.slice(at) }
  }
  const sanitizeText = (value: string): string => { check(); return consume(value, value.length).output }
  const createStream = (): StreamSanitizer => {
    check()
    let pending: Buffer = Buffer.alloc(0), finished = false
    const consumeBytes = (limit: number): Uint8Array => {
      const pieces: Buffer[] = []
      let at = 0
      const ascii = patterns.some(pattern => pattern.percent) ? pending.toString('latin1') : ''
      while (at < limit) {
        let best: { at: number; length: number; marker: string } | undefined
        for (const pattern of patterns) {
          let index: number, length: number
          if (pattern.percent) {
            pattern.percent.lastIndex = at
            const match = pattern.percent.exec(ascii)
            index = match?.index ?? -1; length = match?.[0].length ?? 0
          } else {
            const bytes = pattern.bytes!
            index = pending.indexOf(bytes, at); length = bytes.length
          }
          if (index >= 0 && (!best || index < best.at || index === best.at && length > best.length)) best = { at: index, length, marker: pattern.marker }
        }
        if (!best || best.at >= limit) { pieces.push(pending.subarray(at, limit)); at = limit; break }
        if (nextMatch(best.marker, 0)) throw new Error('REDACTION_UNAVAILABLE')
        pieces.push(pending.subarray(at, best.at), Buffer.from(best.marker))
        at = best.at + best.length
      }
      pending = Buffer.from(pending.subarray(at))
      return Buffer.concat(pieces)
    }
    return {
      push(chunk) {
        check()
        if (finished) throw new Error('REDACTION_UNAVAILABLE')
        pending = Buffer.concat([pending, chunk])
        let limit = Math.max(0, pending.length - longestBytes + 1)
        // Never publish a partial UTF-8 character; binary bytes otherwise remain exact.
        while (limit > 0 && limit < pending.length && (pending[limit]! & 0xc0) === 0x80) limit--
        return consumeBytes(limit)
      },
      finish() {
        check()
        if (finished) return new Uint8Array()
        finished = true
        return consumeBytes(pending.length)
      },
    }
  }
  const publicationPolicy = (): SynchronousPublicationPolicy => ({
    sanitize(value, context) {
      check()
      const allowed = new Set(context.contentPaths.map(path => JSON.stringify(path)))
      const walk = (item: JsonValue, path: (string | number)[]): JsonValue => {
        if (typeof item === 'string') {
          const sanitized = sanitizeText(item)
          if (sanitized !== item && !allowed.has(JSON.stringify(path))) throw new Error('REDACTION_UNAVAILABLE')
          return sanitized
        }
        if (typeof item === 'number' || typeof item === 'boolean' || item === null) {
          if (sanitizeText(String(item)) !== String(item)) throw new Error('REDACTION_UNAVAILABLE')
          return item
        }
        if (Array.isArray(item)) return item.map((child, index) => walk(child, [...path, index]))
        if (item !== null && typeof item === 'object') {
          const result: Record<string, JsonValue> = Object.create(null)
          for (const [key, child] of Object.entries(item)) {
            if (sanitizeText(key) !== key) throw new Error('REDACTION_UNAVAILABLE')
            result[key] = walk(child, [...path, key])
          }
          return result
        }
        return item
      }
      // Context identity is protected even when the producer supplies only content as value.
      for (const identity of [context.sessionId, context.callId]) if (identity !== undefined && sanitizeText(identity) !== identity) throw new Error('REDACTION_UNAVAILABLE')
      const detached = structuredClone(value)
      // Packed Session delta runs reconstruct one text/argument stream per index.
      // Preserve record counts, timestamps and array lengths while moving a changed run's text to its first leaf.
      if (context.producer === 'session' && detached !== null && typeof detached === 'object' && !Array.isArray(detached)) {
        const data = detached.data
        if (data !== null && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.stream)) {
          const groups = new Map<string, Array<{ values: JsonValue[]; index: number; path: (string | number)[] }>>()
          data.stream.forEach((record, recordIndex) => {
            if (record === null || typeof record !== 'object' || Array.isArray(record)) return
            const key = record.type === 'tool-call-chunks' ? 'args' : record.type === 'text-chunks' || record.type === 'reasoning-chunks' ? 'texts' : undefined
            if (key === undefined || !Array.isArray(record[key])) return
            const values = record[key]
            const groupKey = String(record.type) + ':' + String(record.index)
            const group = groups.get(groupKey) ?? []
            values.forEach((text, index) => { if (typeof text === 'string') group.push({ values, index, path: ['data', 'stream', recordIndex, key, index] }) })
            groups.set(groupKey, group)
          })
          for (const group of groups.values()) {
            const original = group.map(item => item.values[item.index]).join('')
            const clean = sanitizeText(original)
            if (clean !== original) group.forEach((item, index) => {
              if (!allowed.has(JSON.stringify(item.path))) throw new Error('REDACTION_UNAVAILABLE')
              item.values[item.index] = index === 0 ? clean : ''
            })
          }
        }
      }
      return walk(detached, [])
    },
  })
  return { register, stage, setReady(value) { ready = value }, ready: () => !disposed && ready, sanitizeText, createStream, publicationPolicy, dispose() { disposed = true; patterns.length = 0 } }
}

/** Structural adapter: core registrations are fiber-owned and return async or synchronous disposers. */
export interface CoreRedactionTargets {
  tools: { registerPolicy(policy: SynchronousPublicationPolicy): (() => void) | (() => Promise<void>) }
  sessions: {
    registerPolicy(policy: SynchronousPublicationPolicy): (() => void) | (() => Promise<void>)
    registerContentPaths(type: string, paths: readonly (readonly (string | number)[])[]): (() => void) | (() => Promise<void>)
  }
  jobs?: { registerOutputSanitizer(policy: Pick<Redactor, 'createStream' | 'sanitizeText'>): (() => void) | (() => Promise<void>) }
  spillStore?: { registerTextSanitizer(policy: Pick<Redactor, 'sanitizeText'>): (() => void) | (() => Promise<void>) }
  attachments?: { registerOutputSanitizer(policy: Pick<Redactor, 'createStream' | 'sanitizeText'>): (() => void) | (() => Promise<void>) }
  subprocess: { registerOutputSanitizer(policy: Pick<Redactor, 'createStream' | 'sanitizeText'>): (() => void) | (() => Promise<void>) }
}
/** Register all active Host sinks before secret admission. A shipped Host requires the full matrix. */
export async function installCoreRedaction(redactor: Redactor, targets: CoreRedactionTargets, fullHost = false): Promise<() => Promise<void>> {
  if (fullHost && (!targets.jobs || !targets.spillStore || !targets.attachments)) throw new VaultError('REDACTION_UNAVAILABLE')
  const disposers: Array<(() => void) | (() => Promise<void>)> = []
  async function remove(): Promise<void> {
    let failed = false
    for (const dispose of disposers.splice(0).reverse()) {
      try { await dispose() } catch (_disposeFailed) { failed = true }
    }
    if (failed) throw new VaultError('REDACTION_UNAVAILABLE')
  }
  try {
    disposers.push(targets.tools.registerPolicy(redactor.publicationPolicy()))
    disposers.push(targets.sessions.registerPolicy(redactor.publicationPolicy()))
    disposers.push(targets.subprocess.registerOutputSanitizer(redactor))
    for (const type of ['plugin:secret-vault', 'plugin:secret-vault/event']) {
      disposers.push(targets.sessions.registerContentPaths(type, [
        ['card', 'purpose'], ['card', 'name'], ['grant', 'purpose'],
      ]))
    }
    if (targets.jobs) disposers.push(targets.jobs.registerOutputSanitizer(redactor))
    if (targets.spillStore) disposers.push(targets.spillStore.registerTextSanitizer(redactor))
    if (targets.attachments) disposers.push(targets.attachments.registerOutputSanitizer(redactor))
  } catch (_registrationFailed) {
    await remove()
    throw new VaultError('REDACTION_UNAVAILABLE')
  }
  return remove
}

/** Backward-compatible scaffold remains unavailable until the host installs a real dictionary. */
export function createUnavailableRedactor(): Redactor {
  const unavailable = (): never => { throw new Error('REDACTION_UNAVAILABLE') }
  return { register: unavailable, ready: () => false, sanitizeText: unavailable, createStream: unavailable, publicationPolicy: unavailable, dispose() {} }
}
