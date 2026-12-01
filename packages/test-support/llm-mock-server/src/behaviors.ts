/** Request behaviors shared by the CLI, script parser, and model listener. */

/** Named behaviors accepted by the legacy FIFO and by scenario scripts. */
export const MOCK_LLM_BEHAVIORS = [
  'connection_reset',
  'stream_disconnect',
  'empty',
  'empty_body',
  'stream_eof',
  'partial_eof',
  'partial_disconnect',
  'stall',
  'malformed_json',
  'malformed_event',
  'wrong_content_type',
  'rate_limit',
  'credential_pool_cooldown',
  'server_error',
  'service_unavailable',
  'auth_error',
  'invalid_request',
  'context_overflow',
  'quota_exceeded',
  'success',
  'reasoning_success',
  'tool_call_success',
  'max_tokens',
  'slow_success',
  'random',
] as const

/** One behavior name; `random` selects a concrete behavior per request. */
export type MockLlmBehavior = typeof MOCK_LLM_BEHAVIORS[number]

/** One concrete request behavior after resolving a `random` script entry. */
export type ConcreteMockLlmBehavior = Exclude<MockLlmBehavior, 'random'>

/** Largest millisecond delay accepted by Node timers without truncation. */
export const MAX_MOCK_LLM_TIMER_DELAY_MS = 2_147_483_647

/**
 * Recognize a named behavior in untrusted input.
 * @param value - Unparsed behavior name.
 * @returns Whether the name can be used in a legacy FIFO.
 */
export function isMockLlmBehavior(value: unknown): value is MockLlmBehavior {
  return MOCK_LLM_BEHAVIORS.some(behavior => behavior === value)
}
