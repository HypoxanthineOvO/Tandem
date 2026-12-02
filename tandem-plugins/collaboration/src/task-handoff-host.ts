import type { SessionId, Session } from '@deepseek-ai/dsh-session'
import { cardCoverage, taskAttempt } from './task-dialogue.ts'
import type { TaskFiles } from './task-files.ts'
import type { TaskCoordinate } from './task-cas.ts'

export interface HandBackRequest {
  readonly childId: SessionId
  readonly expectedRevision: number
  readonly expectedDigest: string
  readonly requestId: string
}
export type HandBackFailure = { status: 'unsupported' | 'needs-update' | 'conflict' | 'unavailable' }
export type HandBackResult = HandBackFailure | { status: 'delivered' | 'duplicate' | 'unconfirmed'; messageId: string }

/** Ack only a current, complete card. The last direct turn must have a matching review. */
export async function handoffCard(tasks: TaskFiles, session: Session, root: SessionId, expected?: TaskCoordinate) {
  const snapshot = await tasks.acceptedCard(session, root)
  if (!snapshot) return { status: 'needs-update' } as const
  if (expected && (snapshot.revision !== expected.revision || snapshot.digest !== expected.digest)) return { status: 'conflict' } as const
  if (!snapshot.fields.goal.trim()) return { status: 'needs-update' } as const
  const attemptId = taskAttempt(session)
  const coverage = cardCoverage(session, attemptId)
  if (coverage && (coverage.needsUpdate || coverage.covered?.digest !== snapshot.digest || coverage.covered?.revision !== snapshot.revision)) return { status: 'needs-update' } as const
  return { status: 'ready', snapshot, attemptId, direct: coverage !== undefined } as const
}
