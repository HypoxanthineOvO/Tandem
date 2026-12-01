/** Strict ACP routing-option validation and configuration receipts, never execution evidence.
 * @module @deepseek-ai/dsh-subagent-acp/configuration
 */
import type { ExternalModelSelection, SubagentModelConfigEvidence, SubagentModelReceipt } from '@deepseek-ai/dsh-subagent'

interface SelectOption { id: string; currentValue: string; values: readonly string[] }

/** A malformed or contradictory remote configuration cannot authorize a prompt. */
export class AcpConfigurationError extends Error {
  constructor() { super('ACP routing configuration was not confirmed'); this.name = 'AcpConfigurationError' }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(): never { throw new AcpConfigurationError() }

/** Validate complete option arrays before the SDK's forward-compatible normalization can drop malformed entries.
 * @param raw - untrusted configOptions from the ACP wire.
 * @returns routing selectors with exact opaque values.
 */
export function routingOptions(raw: unknown): SelectOption[] {
  if (!Array.isArray(raw) || raw.length > 256) return fail()
  const ids = new Set<string>()
  const routing: SelectOption[] = []
  for (const option of raw) {
    if (!record(option) || typeof option.id !== 'string' || !option.id || typeof option.name !== 'string' || ids.has(option.id)) return fail()
    ids.add(option.id)
    if (option.type === 'boolean') {
      if (typeof option.currentValue !== 'boolean' || option.id === 'model' || option.id === 'thought_level') return fail()
      continue
    }
    if (option.type !== 'select' || typeof option.currentValue !== 'string' || !Array.isArray(option.options) || option.options.length === 0) return fail()
    const values: string[] = []
    const groups = new Set<string>()
    let grouped: boolean | undefined
    for (const entry of option.options) {
      if (!record(entry)) return fail()
      const isGroup = Object.hasOwn(entry, 'group')
      if (grouped !== undefined && grouped !== isGroup) return fail()
      grouped = isGroup
      let entries: unknown[]
      if (isGroup) {
        if (typeof entry.group !== 'string' || !entry.group || groups.has(entry.group) || typeof entry.name !== 'string' || !Array.isArray(entry.options) || entry.options.length === 0) return fail()
        groups.add(entry.group)
        entries = entry.options
      } else { entries = [entry] }
      for (const value of entries) {
        if (!record(value) || typeof value.value !== 'string' || !value.value || typeof value.name !== 'string' || values.includes(value.value)) return fail()
        values.push(value.value)
      }
    }
    if (!values.includes(option.currentValue)) return fail()
    if (option.id === 'model' || option.id === 'thought_level') routing.push({ id: option.id, currentValue: option.currentValue, values })
  }
  return routing
}

/** One run's accepted configuration facts; actual request model remains unverified. */
export class AcpConfiguration {
  private options: SelectOption[] = []
  private readonly evidence: SubagentModelConfigEvidence[] = []
  private locked = false
  private confirmedAt: string | undefined

  constructor(private readonly requested: ExternalModelSelection | undefined) {}

  /** Record a validated full replacement, rejecting routing drift after prompt admission.
   * @param raw - raw wire option array.
   * @param source - response or notification that supplied the array.
   */
  accept(raw: unknown, source: SubagentModelConfigEvidence['source']): void {
    const options = routingOptions(raw)
    if (this.evidence.length >= 256) return fail()
    this.options = options
    this.confirmedAt = new Date().toISOString()
    this.evidence.push({ source, observedAt: this.confirmedAt, configOptions: options.map(({ id, currentValue }) => ({ id, currentValue })) })
    if (this.locked) this.assertRequested()
  }

  /** Require an advertised exact value before sending set_config_option.
   * @param id - model or thought_level.
   * @param value - opaque route value; never translated or inferred.
   */
  requireValue(id: string, value: string): void {
    if (!this.options.find(option => option.id === id)?.values.includes(value)) return fail()
  }

  /** Check the full set-config response independently of notifications.
   * @param raw - the response option array.
   * @param id - changed selector.
   * @param value - requested exact value.
   */
  confirm(raw: unknown, id: string, value: string): void {
    if (routingOptions(raw).find(option => option.id === id)?.currentValue !== value) return fail()
    if (this.options.find(option => option.id === id)?.currentValue !== value) return fail()
  }

  /** Admit a prompt only after every requested selector is confirmed; later updates must retain them. */
  lock(): void { this.assertRequested(); this.locked = true }

  private assertRequested(): void {
    if (this.requested === undefined) return
    if (this.options.find(option => option.id === 'model')?.currentValue !== this.requested.model) return fail()
    if (this.requested.effort !== undefined && this.options.find(option => option.id === 'thought_level')?.currentValue !== this.requested.effort) return fail()
  }

  /** Snapshot independent requested/configured facts, omitting execution evidence.
   * @param remoteSessionId - remote ACP identity; not a local Session.
   * @returns detached receipt, or undefined when the endpoint supplied no model facts.
   */
  receipt(remoteSessionId: string): SubagentModelReceipt | undefined {
    const model = this.options.find(option => option.id === 'model')?.currentValue
    const effort = this.options.find(option => option.id === 'thought_level')?.currentValue
    if (this.requested === undefined && model === undefined && this.evidence.length === 0) return undefined
    return {
      remoteSessionId,
      ...(this.requested === undefined ? {} : { requested: { ...this.requested } }),
      ...(model === undefined || this.confirmedAt === undefined ? {} : { configured: { model, ...(effort === undefined ? {} : { effort }), source: 'acp-config-options' as const, confirmedAt: this.confirmedAt } }),
      evidence: this.evidence.map(entry => ({ ...entry, configOptions: entry.configOptions.map(option => ({ ...option })) })),
    }
  }
}

/** Guard raw new/set responses and option updates, including entries the SDK would otherwise discard.
 * @param value - raw JSON-RPC payload.
 * @returns a record when the value is a JSON object.
 */
export function acpRecord(value: unknown): Record<string, unknown> | undefined { return record(value) ? value : undefined }
