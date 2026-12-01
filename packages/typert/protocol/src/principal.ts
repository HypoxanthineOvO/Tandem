/**
 * Reads the non-owner caller of the current Remote call.
 * @module @deepseek-ai/dsh-typert-protocol/principal
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Principal, RemoteInvocation } from './types.ts'

/**
 * The identity a Remote-call producer records on durable output.
 * @param invocation - `ctx.invocation`; `undefined` outside a Remote call.
 * @returns the caller's principal when it is not the owner; `undefined` for the
 *   owner and for trusted in-process code outside a Remote call.
 */
export function principalOf(invocation: RemoteInvocation | undefined): Principal | undefined {
  const principal = invocation?.peer.principal
  return principal?.kind === 'owner' ? undefined : principal
}

// The token authenticator sets this on its verified browser-cookie Peer.
const tokenBrowserPeer = Symbol.for('@deepseek-ai/dsh/verified-token-browser-peer')

/**
 * Mark input from the in-process browser Peer or the token authenticator's verified browser Peer.
 * @param ctx - Host Context carrying the current authenticated invocation.
 * @returns the source fields to add to an admitted prompt, empty outside the browser.
 */
export function browserPromptSourceOf(ctx: Context): { readonly viaBrowserPeer?: true } {
  const peer = ctx.invocation?.peer
  const connection: unknown = ctx.get('connection')
  if (peer?.principal.kind !== 'owner' || peer.interactions !== 'answer' || peer.signal.aborted) return {}
  const inProcess = typeof connection === 'object' && connection !== null
    && 'browserPeer' in connection && connection.browserPeer === peer
  return inProcess || (tokenBrowserPeer in peer && peer[tokenBrowserPeer] === true) ? { viaBrowserPeer: true } : {}
}
