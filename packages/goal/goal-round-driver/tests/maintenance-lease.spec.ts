import { describe, expect, it } from 'vitest'
import { validateGoalLease } from '../src/maintenance-lease.ts'

const current = { id: 'goal-1', revision: 2, roundsStarted: 1, maxGoalRounds: 4, phase: 'active' } as const
const lease = { goalId: 'goal-1', revision: 2, wasArmed: true, roundsStarted: 1 } as const

describe('goal-lease', () => {
  it('accepts only the original armed current revision, with budget and exact round', () => {
    expect(validateGoalLease(current, lease)).toBe(true)
    expect(validateGoalLease({ ...current, revision: 3 }, lease)).toBe(false)
    expect(validateGoalLease({ ...current, roundsStarted: 2 }, lease)).toBe(false)
    expect(validateGoalLease({ ...current, maxGoalRounds: 1 }, lease)).toBe(false)
    expect(validateGoalLease({ ...current, phase: 'paused' }, lease)).toBe(false)
    expect(validateGoalLease(undefined, lease)).toBe(false)
    expect(validateGoalLease(current, { ...lease, reservation: { messageId: 'm', round: 3, phase: 'queued' } })).toBe(false)
    expect(validateGoalLease(current, { ...lease, reservation: { messageId: 'm', round: 2, phase: 'queued' } })).toBe(true)
  })
})
