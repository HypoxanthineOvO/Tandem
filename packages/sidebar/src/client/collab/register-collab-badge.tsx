/**
 * Mount the "● N" entry into the host's session header utilities list
 * (`conversation.session.header.utilities`, the same seat the bottom-dock
 * toggle uses; the host passes `sessionId`). `slots.inject` waits for the
 * declaration and re-runs if it is re-declared. Nothing in the host header is
 * hidden: replacing the native subagent readout is left to a later core
 * `headerPresentation` setting.
 */
import type { Context } from '../../context-types.ts'
import { CollabRunBadge } from './CollabBadge.tsx'

export function registerCollabBadge(ctx: Context): () => void {
  return ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'dsh-better-sidebar:collab-badge',
    order: 5,
    registrant: 'dsh-better-sidebar',
  }, (props: { sessionId?: string }) => (typeof props.sessionId === 'string' && props.sessionId !== ''
    ? <CollabRunBadge ctx={ctx} sessionId={props.sessionId} />
    : null)))
}
