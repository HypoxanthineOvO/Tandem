/**
 * Mount the running-subagent count into the host's header status list
 * (`conversation.session.header.status`, shown in the header row itself, not in its "More" panel;
 * the host passes `sessionId`). `slots.inject` waits for the declaration and re-runs if it is re-declared.
 */
import type { Context } from '../../context-types.ts'
import { CollabRunBadge } from './CollabBadge.tsx'

export function registerCollabBadge(ctx: Context): () => void {
  return ctx.slots.inject('conversation.session.header.status', () => ctx.slots.register({
    name: 'conversation.session.header.status',
    id: 'dsh-better-sidebar:collab-badge',
    order: 5,
    registrant: 'dsh-better-sidebar',
  }, (props: { sessionId?: string }) => (typeof props.sessionId === 'string' && props.sessionId !== ''
    ? <CollabRunBadge ctx={ctx} sessionId={props.sessionId} />
    : null)))
}
