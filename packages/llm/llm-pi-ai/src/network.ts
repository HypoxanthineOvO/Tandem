import type { SimpleStreamOptions } from '@earendil-works/pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'

export type { ProviderNetworkTransport } from '@deepseek-ai/dsh-llm/types'

const scopedHttpApis = new Set(['openai-completions', 'openai-responses', 'openai-codex-responses', 'anthropic-messages'])

/** Check whether the SDK accepts an observation-only custom inference fetch.
 * @param api - the model's pi-ai API.
 * @returns whether that API can expose failed HTTP responses to the adapter's fetch hook.
 */
export function supportsResponseObservation(api: string): boolean {
  return scopedHttpApis.has(api) || api === 'azure-openai-responses' || api === 'pi-messages' || api === 'mistral-conversations'
}

/** Resolve a wire Retry-After value without accepting JavaScript's non-HTTP date formats.
 * @param value - the header value, or null if the response did not include it.
 * @param now - response receipt time in Unix milliseconds.
 * @returns a positive delay in milliseconds, or undefined if no valid future delay was supplied.
 */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined
  if (/^[0-9]+$/u.test(value)) {
    const delay = Number(value) * 1000
    return Number.isSafeInteger(delay) && delay > 0 ? delay : undefined
  }
  // Normalize the two obsolete HTTP-date formats before validating the same UTC calendar fields.
  const legacyDate = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d\d)-([A-Za-z]{3})-(\d\d) (\d\d:\d\d:\d\d) GMT$/u
  const rfc850 = legacyDate.exec(value)
  const asctime = /^[A-Z][a-z]{2} [A-Z][a-z]{2} (?:\d\d| \d) \d\d:\d\d:\d\d \d{4}$/u.test(value)
  let canonical = value
  if (rfc850 !== null) {
    const currentYear = new Date(now).getUTCFullYear()
    let year = Math.floor((currentYear + 50) / 100) * 100 + Number(rfc850[3])
    if (year > currentYear + 50) year -= 100
    canonical = `${value.slice(0, 3)}, ${rfc850[1]} ${rfc850[2]} ${year} ${rfc850[4]} GMT`
  } else if (asctime) {
    canonical = `${value.slice(0, 3)}, ${value.slice(8, 10).replace(' ', '0')} ${value.slice(4, 7)} ${value.slice(20)} ${value.slice(11, 19)} GMT`
  }
  const date = new Date(canonical)
  const delay = date.valueOf() - now
  return delay > 0 && date.toUTCString() === canonical ? delay : undefined
}

/** A custom transport must not silently fall through an adapter's WebSocket or ambient refresh path.
 * @param options - Pi model, credential and resolved fetch selection.
 * @returns scoped HTTP options; empty for a route that uses its prior transport.
 */
export function scopedStreamOptions(options: {
  api: string
  transport?: SimpleStreamOptions['transport']
  fetch: SimpleStreamOptions['fetch']
  apiKey: string | undefined
}): SimpleStreamOptions {
  if (options.fetch === undefined) return {}
  if (!scopedHttpApis.has(options.api) || (options.transport !== undefined && options.transport !== 'sse' && options.transport !== 'auto')) {
    throw new LlmError('The selected network cannot be applied to this provider transport.', 'NETWORK_TRANSPORT_UNSUPPORTED')
  }
  if (options.apiKey === undefined) {
    throw new LlmError('The selected network cannot be applied to implicit authentication or OAuth refresh.', 'NETWORK_AUTH_UNSUPPORTED')
  }
  return { fetch: options.fetch, transport: 'sse' }
}
