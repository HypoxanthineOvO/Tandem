import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationLocation, ConversationMatch, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { chatNode } from './common.ts'

/** The current manual retry checkpoint as the card renders it. */
export interface RetryStepChatData {
  readonly retryId: number
  readonly expectedRevision: number
  readonly originalTurn: number
  readonly originalStep: number
  readonly reasonCode: string
  readonly attemptCount: number
  readonly seq: number
  readonly time: number
  /** Set once `retry/revoked` invalidated the checkpoint: the card turns read-only. */
  readonly revoked: boolean
}

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** "Retry this step" card for an exhausted, durably checkpointed failure. */
    'retry-step': RetryStepChatData
  }
}

/**
 * Session-wide retry state: only the newest still-valid checkpoint shows a card.
 * `last` keeps the most recent card payload after it is superseded, because a
 * materialized Chat Node may not be withdrawn: it stays under the same key
 * with hidden visibility.
 */
export interface RetryStepState {
  readonly current: RetryStepChatData | null
  readonly last: RetryStepChatData | null
  readonly location: ConversationLocation
}

const UNRESOLVED: ConversationLocation = { kind: 'unresolved' }

function reduce(state: RetryStepState, match: ConversationMatch): RetryStepState {
  const event = match.event
  switch (event.type) {
    case 'retry/checkpoint': {
      const data = event.data
      const current: RetryStepChatData = {
        retryId: Number(data.retryId),
        expectedRevision: Number(data.expectedRevision),
        originalTurn: data.originalTurn,
        originalStep: data.originalStep,
        reasonCode: data.reasonCode,
        attemptCount: data.attemptCount,
        seq: event.seq,
        time: event.time,
        revoked: false,
      }
      return { current, last: current, location: match.location }
    }
    case 'retry/revoked': {
      if (state.current === null || state.current.retryId !== Number(event.data.retryId)) return state
      const revoked = { ...state.current, revoked: true }
      return { ...state, current: revoked, last: revoked }
    }
    // A claimed ticket or any later Turn (the continuation itself, or new
    // business) supersedes the checkpoint; the new Turn renders in its place.
    case 'retry/claimed':
    case 'turn/start':
      return state.current === null ? state : { ...state, current: null }
    default:
      return state
  }
}

/**
 * One Session-wide Context tracking the newest retry checkpoint. Every
 * relevant event may start it so the earliest loaded event initializes State.
 */
export const retryStepDefinition: ConversationNodeDefinition<RetryStepState> = {
  kind: 'retry-step',
  target: 'chat',
  match: (event) => {
    if (event.type === 'retry/checkpoint' || event.type === 'turn/start') return { id: 'session', role: 'start' }
    if (event.type === 'retry/claimed' || event.type === 'retry/revoked') return { id: 'session', role: 'update' }
    return null
  },
  start: (_context, match) => reduce({ current: null, last: null, location: UNRESOLVED }, match),
  update: (context, match) => reduce(context.state, match),
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined || state.last === null) return null
    // Once shown, the card keeps its key; a superseded checkpoint is hidden, never withdrawn.
    return chatNode(context, 'retry-step', state.last.seq, state.last, {
      location: state.location,
      visibility: state.current === null ? 'hidden' : 'visible',
    })
  },
}

/**
 * Register the manual retry-step contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerRetryStepConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(retryStepDefinition)
}
