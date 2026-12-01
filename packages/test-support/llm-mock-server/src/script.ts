/** Validation for JSON/YAML scenario scripts received on the control listener. */

import { parseDocument } from 'yaml'
import { isMockLlmBehavior, MAX_MOCK_LLM_TIMER_DELAY_MS } from './behaviors.ts'
import type { MockLlmBarrier, MockLlmProtocol, MockLlmQueue, MockLlmRequestMatch, MockLlmScript, MockLlmStep } from './types.ts'

const TEXT_BEHAVIORS = ['success', 'slow_success', 'reasoning_success', 'max_tokens', 'partial_eof', 'partial_disconnect', 'wrong_content_type']

/**
 * Narrow a wire value to an object carrying fields, not an array.
 * @param value - Parsed wire value.
 * @returns The object, or undefined for another JSON value.
 */
export function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function fields(value: unknown, at: string, keys: readonly string[]): Record<string, unknown> {
  const object = fieldsOf(value)
  if (object === undefined) throw new Error(`${at} must be an object`)
  for (const key of Object.keys(object)) {
    if (!keys.includes(key)) throw new Error(`${at}.${key} is not supported`)
  }
  return object
}

function array(value: unknown, at: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${at} must be a non-empty array`)
  return value
}

function name(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${at} must be a non-empty string`)
  return value
}

function integer(value: unknown, at: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${at} must be an integer between ${min} and ${max}`)
  }
  return value
}

function isProtocol(value: unknown): value is MockLlmProtocol {
  return value === 'anthropic-messages' || value === 'openai-chat-completions' || value === 'openai-responses'
}

function matchOf(value: unknown, at: string): MockLlmRequestMatch {
  const { protocol, model, sourcePrefix, sessionMarker, systemMarker, userMarker } = fields(value, at, [
    'protocol', 'model', 'sourcePrefix', 'sessionMarker', 'systemMarker', 'userMarker',
  ])
  if (protocol !== undefined && !isProtocol(protocol)) throw new Error(`${at}.protocol is not a supported model protocol`)
  if (sourcePrefix !== undefined && (typeof sourcePrefix !== 'string' || (sourcePrefix !== '' && (!sourcePrefix.startsWith('/') || sourcePrefix.endsWith('/'))))) {
    throw new Error(`${at}.sourcePrefix must be empty or a slash-prefixed path without a trailing slash`)
  }
  return {
    ...protocol === undefined ? {} : { protocol },
    ...model === undefined ? {} : { model: name(model, `${at}.model`) },
    ...sourcePrefix === undefined ? {} : { sourcePrefix },
    ...sessionMarker === undefined ? {} : { sessionMarker: name(sessionMarker, `${at}.sessionMarker`) },
    ...systemMarker === undefined ? {} : { systemMarker: name(systemMarker, `${at}.systemMarker`) },
    ...userMarker === undefined ? {} : { userMarker: name(userMarker, `${at}.userMarker`) },
  }
}

function barrierOf(value: unknown, at: string, behavior: string): MockLlmBarrier {
  const { id, phase, disconnectAfterMs } = fields(value, at, ['id', 'phase', 'disconnectAfterMs'])
  if (phase !== 'request-start' && phase !== 'partial' && phase !== 'tool-start') {
    throw new Error(`${at}.phase must be request-start, partial, or tool-start`)
  }
  if ((phase === 'partial' && !TEXT_BEHAVIORS.includes(behavior)) || (phase === 'tool-start' && behavior !== 'tool_call_success')) {
    throw new Error(`${at}.phase ${phase} is not reachable with ${behavior}`)
  }
  return {
    id: name(id, `${at}.id`), phase,
    ...disconnectAfterMs === undefined ? {} : {
      disconnectAfterMs: integer(disconnectAfterMs, `${at}.disconnectAfterMs`, 0, MAX_MOCK_LLM_TIMER_DELAY_MS),
    },
  }
}

function stepOf(value: unknown, at: string): MockLlmStep {
  if (isMockLlmBehavior(value)) return value
  const { behavior, barrier, status, text, echoToolResultId, partialText, reasoningText, toolName, toolArguments, toolCallId,
    chunkDelayMs, disconnectDelayMs, retryAfterMs } = fields(value, at, [
    'behavior', 'status', 'barrier', 'text', 'echoToolResultId', 'partialText', 'reasoningText', 'toolName', 'toolArguments', 'toolCallId',
    'chunkDelayMs', 'disconnectDelayMs', 'retryAfterMs',
  ])
  if (behavior !== 'http_error' && !isMockLlmBehavior(behavior)) throw new Error(`${at}.behavior is not supported`)
  if (echoToolResultId !== undefined && (behavior !== 'success' || text !== undefined)) {
    throw new Error(`${at}.echoToolResultId requires success without static text`)
  }
  if (behavior !== 'http_error' && status !== undefined) throw new Error(`${at}.status requires http_error`)
  const args = toolArguments === undefined ? undefined : name(toolArguments, `${at}.toolArguments`)
  if (args !== undefined) {
    try {
      JSON.parse(args)
    } catch (error) {
      throw new Error(`${at}.toolArguments must be valid JSON`, { cause: error })
    }
  }
  const overrides = {
    ...text === undefined ? {} : { text: name(text, `${at}.text`) },
    ...echoToolResultId === undefined ? {} : { echoToolResultId: name(echoToolResultId, `${at}.echoToolResultId`) },
    ...partialText === undefined ? {} : { partialText: name(partialText, `${at}.partialText`) },
    ...reasoningText === undefined ? {} : { reasoningText: name(reasoningText, `${at}.reasoningText`) },
    ...toolName === undefined ? {} : { toolName: name(toolName, `${at}.toolName`) },
    ...args === undefined ? {} : { toolArguments: args },
    ...toolCallId === undefined ? {} : { toolCallId: name(toolCallId, `${at}.toolCallId`) },
    ...chunkDelayMs === undefined ? {} : { chunkDelayMs: integer(chunkDelayMs, `${at}.chunkDelayMs`, 0, MAX_MOCK_LLM_TIMER_DELAY_MS) },
    ...disconnectDelayMs === undefined ? {} : { disconnectDelayMs: integer(disconnectDelayMs, `${at}.disconnectDelayMs`, 0, MAX_MOCK_LLM_TIMER_DELAY_MS) },
    ...retryAfterMs === undefined ? {} : { retryAfterMs: integer(retryAfterMs, `${at}.retryAfterMs`, 1, MAX_MOCK_LLM_TIMER_DELAY_MS) },
    ...barrier === undefined ? {} : { barrier: barrierOf(barrier, `${at}.barrier`, behavior) },
  }
  if (behavior === 'http_error') return { behavior, status: integer(status, `${at}.status`, 400, 599), ...overrides }
  return { behavior, ...overrides }
}

function queueOf(value: unknown, at: string): MockLlmQueue {
  const { id, match, sequence, repeatLast } = fields(value, at, ['id', 'match', 'sequence', 'repeatLast'])
  if (repeatLast !== undefined && typeof repeatLast !== 'boolean') throw new Error(`${at}.repeatLast must be a boolean`)
  return {
    id: name(id, `${at}.id`),
    sequence: array(sequence, `${at}.sequence`).map((step, i) => stepOf(step, `${at}.sequence[${i}]`)),
    ...match === undefined ? {} : { match: matchOf(match, `${at}.match`) },
    ...repeatLast === undefined ? {} : { repeatLast },
  }
}

/**
 * Validate the scenario declaration and detach it from the caller's input.
 * @param value - Decoded JSON or YAML.
 * @returns The validated script; throws with a field location on invalid input.
 */
export function validateScript(value: unknown): MockLlmScript {
  const { queues: input } = fields(value, 'script', ['queues'])
  const queues = array(input, 'script.queues').map((queue, i) => queueOf(queue, `script.queues[${i}]`))
  const ids = new Set<string>()
  for (const [index, queue] of queues.entries()) {
    if (ids.has(queue.id)) throw new Error(`script.queues[${index}].id duplicates ${queue.id}`)
    ids.add(queue.id)
    if (index !== queues.length - 1 && (queue.match === undefined || Object.keys(queue.match).length === 0)) {
      throw new Error(`script.queues[${index}]: the catch-all queue must be last`)
    }
  }
  return { queues }
}

/**
 * Decode and validate a control API script body. YAML aliases and multiple documents are rejected.
 * @param text - Request body text.
 * @param format - JSON or YAML, selected from the request Content-Type.
 * @returns The detached script; throws if the body or script fields are invalid.
 */
export function parseScript(text: string, format: 'json' | 'yaml'): MockLlmScript {
  if (format === 'json') return validateScript(JSON.parse(text))
  const document = parseDocument(text)
  if (document.errors.length > 0 || document.warnings.length > 0) {
    throw new Error([...document.errors, ...document.warnings].map(issue => issue.message).join('\n'))
  }
  return validateScript(document.toJS({ maxAliasCount: 0 }))
}
