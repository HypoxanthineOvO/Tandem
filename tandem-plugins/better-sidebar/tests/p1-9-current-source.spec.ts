/**
 * Stage-1 review P1-9: "current source" only from a real dispatch. A request
 * header (prepared, or an old Host's actual without dispatch evidence) reads as
 * "preparing"; a queued-then-cancelled attempt never becomes current; a
 * terminal receipt is history; "fallback took over" needs the same attempt's
 * real first output; an outdated detail row cannot resurrect a stale current.
 */
import { describe, expect, it } from 'vitest'
import { fallbackTookOver, runtimeSource, type AgentRuntime } from '../src/client/agent-runtime.ts'

const assigned = { provider: 'openai-codex', model: 'gpt-6-1-sol' }
const backup = { provider: 'kimi-coding', model: 'k3.1-pro' }
const base: AgentRuntime = { sessionId: 's', history: [], assigned }

describe('current source needs dispatch evidence', () => {
  it('header only: an old Host actual or COL-009 prepared reads as preparing, never current or fallback', () => {
    expect(runtimeSource({ ...base, actual: backup })).toEqual({ kind: 'preparing', route: backup })
    expect(fallbackTookOver({ ...base, actual: backup })).toBe(false)
    expect(runtimeSource({ ...base, prepared: backup })).toEqual({ kind: 'preparing', route: backup })
  })

  it('queued then cancelled: waiting, then nothing current and no fallback', () => {
    expect(runtimeSource({ ...base, execution: { phase: 'queued', route: backup } })).toEqual({ kind: 'waiting', route: backup })
    const cancelled: AgentRuntime = { ...base, execution: { phase: 'terminal', route: backup, outcome: 'cancelled' } }
    expect(runtimeSource(cancelled)).toBeUndefined()
    expect(fallbackTookOver(cancelled)).toBe(false)
  })

  it('dispatch → first output → terminal: current while live, history after, fallback only after real output', () => {
    const dispatch: AgentRuntime = { ...base, dispatched: backup, execution: { phase: 'dispatch', route: backup, dispatched: true } }
    expect(runtimeSource(dispatch)).toEqual({ kind: 'current', route: backup })
    expect(fallbackTookOver(dispatch)).toBe(false)
    const output: AgentRuntime = { ...dispatch, execution: { phase: 'firstOutput', route: backup, dispatched: true, actual: backup } }
    expect(fallbackTookOver(output)).toBe(true)
    const done: AgentRuntime = { ...output, execution: { phase: 'terminal', route: backup, dispatched: true, actual: backup, outcome: 'success' } }
    expect(runtimeSource(done)).toEqual({ kind: 'last', route: backup })
  })

  it('a dispatch phase without the dispatched flag is not proof', () => {
    expect(runtimeSource({ ...base, actual: backup, execution: { phase: 'dispatch', route: backup } })).toBeUndefined()
  })

  it('outdated detail: a header-only actual next to a newer planned receipt stays preparing', () => {
    const stale: AgentRuntime = { ...base, actual: backup, execution: { phase: 'planned', route: assigned } }
    expect(runtimeSource(stale)).toEqual({ kind: 'preparing', route: assigned })
    expect(fallbackTookOver(stale)).toBe(false)
  })
})
