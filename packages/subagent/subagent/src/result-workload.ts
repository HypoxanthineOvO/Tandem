/** Optional Host measurement carried verbatim by report and settlement replay. */
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ExternalTurnRecord } from './external-continuation.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** The rendering and optional DTO are captured together; the core interprets neither. */
export interface FrozenResultWorkload {
  readonly workload?: { readonly [key: string]: JsonValue }
  readonly workloadText: { readonly zh: string; readonly en: string }
}

/** Native references carry the verified owner; external references carry its parent-log carrier. */
export type ResultWorkloadOwner = { readonly session: Session }
  | { readonly parent: Session; readonly childId: SessionId; readonly terminal?: ExternalTurnRecord }

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Sample cached telemetry for one already-authorized result, without log or model I/O.
     * @mode bail
     * @param owner - native owner or the verified external carrier and child.
     */
    'subagent/result-workload'(owner: ResultWorkloadOwner): FrozenResultWorkload | undefined
  }
}

/**
 * Add the Host-owned label and data to a newly admitted explicit report; preserve old messages.
 * @param message - freshly constructed relay after authority and duplicate checks.
 * @param sample - frozen optional Host reading.
 * @returns the same message when the Host has no workload contribution.
 */
export function withResultWorkload(message: UserMessage, sample: FrozenResultWorkload | undefined): UserMessage {
  if (sample === undefined || message.source.kind !== 'agent-message') return message
  return { ...message, source: { ...message.source, ...sample }, content: [...message.content, { type: 'text', text: sample.workloadText.zh }] }
}
