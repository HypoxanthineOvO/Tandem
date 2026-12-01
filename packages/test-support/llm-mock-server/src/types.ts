/** Scenario configuration and protocol evidence for the mock server. */

import type { MockLlmBehavior } from './behaviors.ts'

/** Model endpoint protocol, independent of the configured provider ID. */
export type MockLlmProtocol = 'anthropic-messages' | 'openai-chat-completions' | 'openai-responses'

/** Observable pause points in a response. */
export type MockLlmBarrierPhase = 'request-start' | 'partial' | 'tool-start'

/** A named pause; multiple requests can wait on the same name. */
export interface MockLlmBarrier {
  /** Name addressed by the control API. */
  readonly id: string
  /** Before headers, after the first text delta/prefix, or before tool arguments. */
  readonly phase: MockLlmBarrierPhase
  /** If present, reset the connection this many milliseconds after reaching the pause. */
  readonly disconnectAfterMs?: number
}

/** One request behavior with optional overrides of server-wide response defaults. */
export type MockLlmStep = MockLlmBehavior | (
  {
    readonly text?: string
    /** For Anthropic success, echo this single successful tool_result's text without rewriting it. */
    readonly echoToolResultId?: string
    readonly partialText?: string
    readonly reasoningText?: string
    readonly toolName?: string
    /** JSON argument text, sent in pieces when streaming. */
    readonly toolArguments?: string
    readonly toolCallId?: string
    readonly chunkDelayMs?: number
    readonly disconnectDelayMs?: number
    readonly retryAfterMs?: number
    readonly barrier?: MockLlmBarrier
  } & (
    | { readonly behavior: MockLlmBehavior }
    | { readonly behavior: 'http_error'; readonly status: number }
  )
)

/** All supplied criteria must match the incoming request. An omitted criterion matches anything. */
export interface MockLlmRequestMatch {
  readonly protocol?: MockLlmProtocol
  readonly model?: string
  /** Prefix of the gateway path, matched at a slash boundary. */
  readonly sourcePrefix?: string
  /** Substring of a wire session header, ID, metadata value, or prompt cache key. */
  readonly sessionMarker?: string
  /** Substring of the wire system/developer instructions. */
  readonly systemMarker?: string
  /** Substring of a user message's text, excluding tool results in Anthropic user envelopes. */
  readonly userMarker?: string
}

/** First-match routing and its one independent FIFO. */
export interface MockLlmQueue {
  readonly id: string
  /** Omission makes this queue the catch-all. */
  readonly match?: MockLlmRequestMatch
  readonly sequence: readonly MockLlmStep[]
  readonly repeatLast?: boolean
}

/** Ordered queues accepted by the programmatic options or the control API. */
export interface MockLlmScript {
  readonly queues: readonly MockLlmQueue[]
}

/** Reached pause and its most recent settlement. Times are Unix milliseconds. */
export interface MockLlmBarrierRecord {
  readonly id: string
  readonly phase: MockLlmBarrierPhase
  readonly reachedAt: number
  state: 'waiting' | 'released' | 'disconnected' | 'client_closed'
  settledAt?: number
}

/** Synthetic usage sent in a complete response; not downstream billing evidence. */
export interface MockLlmUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** Potential repeated user message or repeated tool result in one request. */
export interface MockLlmDuplicate {
  readonly kind: 'user' | 'tool'
  readonly firstIndex: number
  readonly duplicateIndex: number
  /** Present when a repeated tool result names its call. */
  readonly toolCallId?: string
}
