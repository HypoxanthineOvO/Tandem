import { createHmac, randomBytes } from 'node:crypto'
import { safeError } from '@deepseek-ai/dsh-util-values'
/** Authenticated native Connection routes: the signed-in user acts AS the selected viewer session.
 * These are user controls, not model-callable permission grants; Host rechecks true-tree/direct-parent authority.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcFailure, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import type { CollaborationHost } from './host.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TaskDigestPattern } from './task-cas.ts'
import { CollabReadError } from './tree-wire.ts'
import { object } from './util.ts'
interface FetchRegistry { register(route: { path: string; methods: string[]; requestBody: 'buffered'; fetch(request: Request): Promise<Response> }): () => void }
interface HostConnection { fetch: FetchRegistry }
type RemoteHost = Pick<CollaborationHost, 'action' | 'badge' | 'poll'> & { config: Pick<CollaborationHost['config'], 'clientPollMs'> }

function publicFailure(error: unknown): ConnectionRpcFailure {
  if (error instanceof CollabReadError) return { code: error.code, message: error.message, details: { retryable: error.retryable } }
  const code = object(error).code
  switch (code) {
    case 'collab-invalid-request':
      return { code, message: 'The collaboration request is invalid.', details: { retryable: false } }
    case 'collab-outside-tree':
      return { code, message: 'This session is outside the collaboration tree.', details: { retryable: false } }
    case 'SESSION_QUERY_SESSION_NOT_FOUND':
      return { code, message: 'The session could not be found.', details: { retryable: false } }
    case 'SESSION_QUERY_PERSISTENCE_FAILED':
      return { code, message: 'Stored session data could not be read.', details: { retryable: true } }
    default:
      return { ...safeError('collab-operation-failed'), details: { retryable: true } }
  }
}

function invalidRequest(): never {
  throw Object.assign(new Error('Invalid collaboration request'), { code: 'collab-invalid-request' })
}

function session(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value)) invalidRequest()
  return value
}

/** Register authenticated collaboration routes with public, structured failures. */
export function registerRemote(ctx: Context, host: RemoteHost, tree?: Pick<CollaborationHost, 'first' | 'children' | 'detail' | 'firstBadge' | 'questions' | 'handBack' | 'handoffStatus'>): void {
  ctx.inject(['connection'], scope => {
    const connection = scope.get('connection') as HostConnection
    const traceSecret = randomBytes(32)
    for (const endpoint of ['snapshot','poll','badge','answerQuestion','stageAnswer','sendMessage','interrupt','config', ...(tree ? ['first', 'children', 'detail', 'questions', 'handoffStatus', 'handBack'] : [])]) {
      const method = `collab.${endpoint}`
      scope.effect(() => connection.fetch.register({ path: `/api/${method}`, methods: ['POST'], requestBody: 'buffered', async fetch(request) {
        const received = performance.now()
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return new Response('Expected JSON', { status: 415 })
        let envelope: Record<string, unknown>
        try { const body = await request.text(); if (body.length > 65536) return new Response('Request too large', { status: 413 }); envelope = object(JSON.parse(body)) }
        catch (_error) { return new Response('Invalid JSON', { status: 400 }) }
        if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 128 || envelope.method !== method) return new Response('Invalid request envelope', { status: 400 })
        const afterGate = performance.now()
        let result: ConnectionRpcResult<unknown>
        try {
          const p = object(envelope.payload)
          if (endpoint === 'config') result = { ok: true, value: { pollMs: host.config.clientPollMs } }
          else if (tree && endpoint === 'handoffStatus') {
            if (Object.keys(p).some(key => key !== 'sessionId')) invalidRequest()
            result = { ok: true, value: await tree.handoffStatus(SessionId(session(p.sessionId)), request.signal) }
          }
          else if (tree && endpoint === 'handBack') {
            if (Object.keys(p).some(key => !['sessionId', 'childId', 'expectedRevision', 'expectedDigest', 'requestId'].includes(key))) invalidRequest()
            const { expectedRevision, expectedDigest, requestId } = p
            if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || typeof expectedDigest !== 'string'
              || !TaskDigestPattern.test(expectedDigest) || typeof requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) invalidRequest()
            result = { ok: true, value: await tree.handBack(SessionId(session(p.sessionId)), { childId: SessionId(session(p.childId)), expectedRevision, expectedDigest, requestId }, request.signal) }
          }
          else if (tree && endpoint === 'first') result = { ok: true, value: await tree.first(session(p.viewerSessionId), request.signal) }
          else if (tree && endpoint === 'badge' && p.viewerSessionId !== undefined) result = { ok: true, value: await tree.firstBadge(session(p.viewerSessionId), request.signal) }
          else if (tree && (endpoint === 'children' || endpoint === 'detail' || endpoint === 'questions')) {
            const target = { viewerSessionId: session(p.viewerSessionId), rootId: session(p.rootId) }
            if (endpoint === 'detail') result = { ok: true, value: await tree.detail({ ...target, nodeId: session(p.nodeId) }, request.signal) }
            else if (endpoint === 'questions') result = { ok: true, value: await tree.questions(target, request.signal) }
            else {
              const { epoch, cursor, limit, parentRevision, firstRevision } = p
              if (typeof epoch !== 'string' || epoch.length > 128 || cursor !== undefined && typeof cursor !== 'string'
                || limit !== undefined && typeof limit !== 'number'
                || parentRevision !== undefined && (typeof parentRevision !== 'number' || !Number.isSafeInteger(parentRevision) || parentRevision < 0)
                || firstRevision !== undefined && (typeof firstRevision !== 'number' || !Number.isSafeInteger(firstRevision) || firstRevision < 0)) invalidRequest()
              result = { ok: true, value: await tree.children({ ...target, epoch, cursor, limit, parentRevision, firstRevision, parentId: session(p.parentId) }, request.signal) }
            }
          }
          else {
            const viewerId = session(p.sessionId)
            if (endpoint === 'badge') result = { ok: true, value: await host.badge(viewerId, request.signal) }
            else if (endpoint === 'snapshot' || endpoint === 'poll') {
              if (p.detailIds !== undefined && (!Array.isArray(p.detailIds) || p.detailIds.length > 128 || !p.detailIds.every(id => typeof id === 'string'))) invalidRequest()
              result = { ok: true, value: await host.poll(viewerId, p.detailIds as string[] | undefined, typeof p.afterRevision === 'number' ? p.afterRevision : undefined, request.signal) }
            }
            else result = { ok: true, value: await host.action(viewerId, endpoint, session(p.targetId), p, request.signal) }
          }
        } catch (error) { result = { ok: false, error: publicFailure(request.signal.aborted ? new CollabReadError('collab-cancelled') : error) } }
        const beforeSerialize = performance.now()
        const response = Response.json({ type: 'server-response', rpcId: envelope.rpcId, result }, { headers: { 'cache-control': 'no-store' } })
        if (tree && ['first', 'children', 'detail', 'badge', 'questions', 'snapshot', 'poll'].includes(endpoint)) {
          const rpcKey = createHmac('sha256', traceSecret).update(envelope.rpcId).digest('hex').slice(0, 12)
          scope.logger.debug('collab-rpc rpcId=%s method=%s gateMs=%s readMs=%s serializeMs=%s result=%s', rpcKey, method,
            (afterGate - received).toFixed(2), (beforeSerialize - afterGate).toFixed(2), (performance.now() - beforeSerialize).toFixed(2), result.ok ? 'ok' : result.error.code)
        }
        return response
      } }), `hypo-collab: ${method}`)
    }
  })
}
