/** Synchronous, instance-owned publication policies. No matching material lives here. */
import { deepFreeze, snapshotJsonValue, type JsonValue } from './index.ts'

/** A producer-declared JSON content leaf. Object keys are never content. */
export type ContentPath = readonly (string | number)[]
/** Producer identity and the only leaves a policy may replace. */
export interface PublicationContext {
  producer: 'tool' | 'ptc' | 'session' | 'plugin-record' | 'attachment' | 'program'
  sessionId?: string
  callId?: string
  contentPaths: readonly ContentPath[]
}
/** Synchronous policy; throwing discards the unpublished candidate. */
export interface SynchronousPublicationPolicy {
  sanitize(value: JsonValue, context: PublicationContext): JsonValue
}

/** Collect string leaves under declared content roots, excluding identity and routing members. */
export function publicationContentPaths(value: unknown, roots: readonly ContentPath[]): ContentPath[] {
  const paths: ContentPath[] = []
  const structural = /^(?:type|kind|role|id|.*Id|.*ID|.*Ids|seq|.*Seq|.*Seqs|source|time|timestamp|createdAt|updatedAt|provider|model|route|name|code)$/u
  const visit = (item: JsonValue, path: ContentPath): void => {
    if (typeof item === 'string') paths.push(path)
    else if (Array.isArray(item)) item.forEach((child, i) => visit(child, [...path, i]))
    else if (item !== null && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) if (!structural.test(key)) visit(child, [...path, key])
    }
  }
  for (const root of roots) {
    let item: JsonValue | undefined = value as JsonValue
    for (const key of root) {
      if (item === null || typeof item !== 'object') { item = undefined; break }
      item = Array.isArray(item) ? item[Number(key)] : item[String(key)]
    }
    if (item !== undefined) visit(item, root)
  }
  return paths
}

/** Policies owned by one publisher; the empty path returns the identical input without walking it. */
export class PublicationPolicies {
  private readonly policies = new Map<SynchronousPublicationPolicy, number>()
  private failed = false
  /** Static health only: no rejected payload or exception is retained. */
  get health(): 'ready' | 'REDACTION_UNAVAILABLE' { return this.failed ? 'REDACTION_UNAVAILABLE' : 'ready' }
  /** Whether producers must prepare a publication candidate. */
  get active(): boolean { return this.policies.size !== 0 }
  /** Register until the returned idempotent disposer is called. */
  registerPolicy(policy: SynchronousPublicationPolicy): () => void {
    this.policies.set(policy, (this.policies.get(policy) ?? 0) + 1)
    let active = true
    return () => {
      if (!active) return
      active = false
      const count = this.policies.get(policy)
      if (count === undefined || count <= 1) this.policies.delete(policy)
      else this.policies.set(policy, count - 1)
    }
  }
  /** Apply policies to a detached JSON snapshot and enforce all undeclared fields byte-for-byte. */
  sanitize<T>(value: T, context: PublicationContext): T {
    if (!this.active) return value
    const original = snapshotJsonValue<unknown>(value) as JsonValue | undefined
    if (original === undefined) return this.stop()
    const allowed = new Set(context.contentPaths.map(path => JSON.stringify(path)))
    const compare = (before: JsonValue, after: JsonValue, path: ContentPath): void => {
      if (allowed.has(JSON.stringify(path))) {
        if (typeof before !== 'string' || typeof after !== 'string') throw new Error('REDACTION_UNAVAILABLE')
        return
      }
      if (before === null || typeof before !== 'object') {
        if (before !== after) throw new Error('REDACTION_UNAVAILABLE')
        return
      }
      if (after === null || typeof after !== 'object' || Array.isArray(before) !== Array.isArray(after)) throw new Error('REDACTION_UNAVAILABLE')
      const keys = Object.keys(before)
      if (JSON.stringify(keys) !== JSON.stringify(Object.keys(after))) throw new Error('REDACTION_UNAVAILABLE')
      for (const key of keys) compare((before as Record<string, JsonValue>)[key]!, (after as Record<string, JsonValue>)[key]!, [...path, Array.isArray(before) ? Number(key) : key])
    }
    try {
      let candidate = original
      for (const policy of [...this.policies.keys()]) {
        const next = snapshotJsonValue(policy.sanitize(deepFreeze(candidate), deepFreeze(context)))
        if (next === undefined) throw new Error('REDACTION_UNAVAILABLE')
        compare(original, next, [])
        candidate = next
      }
      const result: unknown = candidate
      return result as T
    } catch (_unsafePolicyResult) {
      this.failed = true
      throw new Error('REDACTION_UNAVAILABLE')
    }
  }
  /** Stop rather than publish a failure representation that cannot be checked safely. */
  stop(): never {
    this.failed = true
    throw new Error('REDACTION_UNAVAILABLE')
  }
}
