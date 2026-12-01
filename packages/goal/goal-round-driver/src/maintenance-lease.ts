/** Check the original armed authority against current durable Goal state. */
import type { MaintenanceGoalLease } from '@deepseek-ai/dsh-agent'

export function validateGoalLease(goal: { id: string; revision: number; phase: string; roundsStarted: number; maxGoalRounds: number } | undefined,
  lease: MaintenanceGoalLease): boolean {
  if (goal === undefined || !lease.wasArmed || goal.phase !== 'active' || goal.id !== lease.goalId
    || goal.revision !== lease.revision || goal.roundsStarted !== lease.roundsStarted || goal.roundsStarted >= goal.maxGoalRounds) return false
  const reservation = lease.reservation
  return reservation === undefined || reservation.round === goal.roundsStarted + (reservation.phase === 'admitted' ? 0 : 1)
}
