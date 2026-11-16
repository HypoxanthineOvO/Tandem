/** Authenticated native Connection routes: the signed-in user acts AS the selected viewer session.
 * These are user controls, not model-callable permission grants; Host rechecks true-tree/direct-parent authority.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CollaborationHost } from './host.ts'
import { object } from './util.ts'
interface FetchRegistry { register(route: { path: string; methods: string[]; requestBody: 'buffered'; fetch(request: Request): Promise<Response> }): () => void }
interface HostConnection { fetch: FetchRegistry }
function session(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value)) throw new Error('invalid sessionId')
  return value
}
export function registerRemote(ctx: Context, host: CollaborationHost): void {
  ctx.inject(['connection'], scope => {
    const connection = scope.get('connection') as HostConnection
    for (const prefix of ['agentTeams.collaboration','collab']) for (const endpoint of ['snapshot','poll','answerQuestion','stageAnswer','sendMessage','interrupt','config']) {
      const method = `${prefix}.${endpoint}`
      scope.effect(() => connection.fetch.register({ path: `/api/${method}`, methods: ['POST'], requestBody: 'buffered', async fetch(request) {
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return new Response('Expected JSON', { status: 415 })
        let envelope: Record<string, unknown>
        try { const body = await request.text(); if (body.length > 65536) return new Response('Request too large', { status: 413 }); envelope = object(JSON.parse(body)) }
        catch (_error) { return new Response('Invalid JSON', { status: 400 }) }
        if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 128 || envelope.method !== method) return new Response('Invalid request envelope', { status: 400 })
        let result: { ok: boolean; value?: unknown; error?: { code: string; message: string } }
        try {
          const p = object(envelope.payload)
          if (endpoint === 'config') result = { ok: true, value: { pollMs: host.config.clientPollMs } }
          else {
            const viewerId = session(p.sessionId)
            if (endpoint === 'snapshot' || endpoint === 'poll') result = { ok: true, value: await host.snapshot(viewerId) }
            else result = { ok: true, value: await host.action(viewerId, endpoint, session(p.targetId), p, request.signal) }
          }
        } catch (error) { result = { ok: false, error: { code: 'collab-operation-failed', message: error instanceof Error ? error.message : 'collaboration operation failed' } } }
        return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result }, { headers: { 'cache-control': 'no-store' } })
      } }), `hypo-collab: ${method}`)
    }
  })
}
