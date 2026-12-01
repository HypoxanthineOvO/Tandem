/** Per-run credential redaction for external ACP output and diagnostics.
 * @module @deepseek-ai/dsh-subagent-acp/redact
 */

/** Build an immutable credential redactor for one external run.
 * @param values - secret values resolved for this child; never recorded by the redactor.
 * @returns string, payload and Error redaction helpers.
 */
export function acpRedactor(values: readonly string[]) {
  const secrets = [...new Set(values.filter(value => value.length > 0))].sort((a, b) => b.length - a.length)
  const text = (value: string): string => secrets.reduce((safe, secret) => safe.replaceAll(secret, '[redacted]'), value)
  const payload = <T>(value: T): T => {
    if (secrets.length === 0) return value
    if (typeof value === 'string') return text(value) as T
    if (Array.isArray(value)) return value.map(item => payload(item)) as T
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, member]) => [text(key), payload(member)])) as T
    }
    return value
  }
  const error = (value: Error): Error => {
    if (secrets.length === 0) return value
    const cause = value.cause instanceof Error ? error(value.cause) : payload(value.cause)
    const safe = value instanceof AggregateError
      ? new AggregateError(value.errors.map(member => member instanceof Error ? error(member) : payload(member)), text(value.message), { cause })
      : new Error(text(value.message), { cause })
    safe.name = text(value.name)
    if (value.stack !== undefined) safe.stack = text(value.stack)
    return safe
  }
  return { text, payload, error }
}
