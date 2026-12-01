/** Local maintenance control and authenticated browser approval. */
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { claimSchema, MaintenanceError, permitActionSchema, prepareSchema } from './host-maintenance.ts'
import type { HostMaintenance } from './host-maintenance.ts'
import { z } from 'zod'

const withdrawal = z.object({ operationId: z.string().min(1), expectedRevision: z.number().int().nonnegative() }).strict()

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') throw new MaintenanceError('maintenance/bad-request', 'JSON content is required')
  let size = 0
  const blocks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new MaintenanceError('maintenance/bad-request', 'Expected byte stream')
    size += chunk.length
    if (size > 8192) { req.resume(); throw new MaintenanceError('maintenance/bad-request', 'Request body exceeds 8192 bytes') }
    blocks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(blocks).toString('utf8')) }
  catch (error) { throw new MaintenanceError('maintenance/bad-request', 'Request body is not JSON', { cause: error }) }
}

function fail(host: HostMaintenance, res: ServerResponse, status: number, code: string, message: string): void {
  const { revision, state } = host.status()
  respond(res, status, { code, message, revision, state })
}
function reject(host: HostMaintenance, res: ServerResponse, error: unknown): void {
  if (!(error instanceof MaintenanceError)) {
    fail(host, res, 503, 'maintenance/control-unavailable', 'Maintenance data is unavailable')
    return
  }
  const code = error.code
  const status = code === 'maintenance/bad-request' ? 400
    : code === 'maintenance/not-ready' ? 412
      : code.endsWith('conflict') || code.endsWith('mismatch') || code.endsWith('active') ? 409 : 503
  fail(host, res, status, code, error.message)
}

async function startPrepare(host: HostMaintenance, req: IncomingMessage, res: ServerResponse, principal: string): Promise<void> {
  const parsed = prepareSchema.safeParse(await readBody(req))
  if (!parsed.success) { fail(host, res, 400, 'maintenance/bad-request', 'Invalid prepare request'); return }
  const { controlError } = host.status()
  if (parsed.data.scope.kind === 'host' && controlError !== null) {
    fail(host, res, 503, controlError, 'External stop control is unavailable')
    return
  }
  const completion = host.prepare({ ...parsed.data, principal })
  void completion.catch((error) => { process.stderr.write(`dsh maintenance prepare failed: ${error instanceof Error ? error.name : 'unknown'}\n`) })
  respond(res, 202, host.status())
}

/** Begin serving the local-only protocol; the fixture approval route is opt-in and not used by the launcher's production path. */
export async function listenMaintenanceControl(host: HostMaintenance, profileDir: string, options: { testPrepare?: boolean } = {}) {
  const path = join(profileDir, 'maintenance', 'control.sock')
  if (Buffer.byteLength(path) > (process.platform === 'linux' ? 107 : 103)) {
    throw new MaintenanceError('maintenance/socket-path-too-long', 'Maintenance socket path exceeds the platform byte limit')
  }
  const stale = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (stale !== undefined) {
    if (!stale.isSocket()) throw new MaintenanceError('maintenance/socket-unavailable', 'Existing maintenance control path is not a socket')
    // The journal lease is already held: no previous Host can still own the socket.
    await unlink(path)
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = `${req.method} ${req.url}`
    if (route === 'GET /lifecycle/status') { respond(res, 200, host.status()); return }
    if (route === 'GET /lifecycle/resume-report') { respond(res, 200, host.resumeReport()); return }
    if (route === 'POST /lifecycle/prepare' && options.testPrepare === true) { await startPrepare(host, req, res, 'isolated-test'); return }
    if (route === 'POST /lifecycle/stop-permit') {
      const parsed = claimSchema.safeParse(await readBody(req))
      if (!parsed.success) { fail(host, res, 400, 'maintenance/bad-request', 'Invalid stop claim'); return }
      respond(res, 200, await host.claimStop(parsed.data)); return
    }
    if (route === 'POST /lifecycle/stop-permit/cancel' || route === 'POST /lifecycle/release-resume') {
      const parsed = permitActionSchema.safeParse(await readBody(req))
      if (!parsed.success) { fail(host, res, 400, 'maintenance/bad-request', 'Invalid permit action'); return }
      respond(res, 200, route.endsWith('/cancel') ? host.cancelStop(parsed.data) : await host.releaseResume(parsed.data)); return
    }
    fail(host, res, 404, 'maintenance/not-found', 'Unsupported maintenance operation')
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(error => reject(host, res, error))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => { server.off('error', reject); resolve() })
  })
  server.on('error', () => host.controlUnavailable('maintenance/socket-unavailable'))
  return { path, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }) }
}

/** Mount approval only on the browser-cookie path, not in the tool or RPC registry. */
export function mountBrowserMaintenance(ctx: Context, host: HostMaintenance): void {
  ctx.inject(['webServer'], (local: Context) => {
    local.effect(() => host.observeStatus(status => local.emit('lifecycle/status-changed', status)))
    const register = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => {
      local.effect(() => local.webServer.register({ kind: 'exact', path, auth: 'required', handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          fail(host, res, 403, 'maintenance/owner-required', 'Maintenance requires the Host owner')
          return
        }
        try { await handler(req, res) } catch (error) { reject(host, res, error) }
      } }))
    }
    register('/api/lifecycle/status', async (req, res) => {
      if (req.method !== 'GET') { fail(host, res, 405, 'maintenance/method', 'Expected GET'); return }
      respond(res, 200, host.status())
    })
    const browserMutation = (req: IncomingMessage, res: ServerResponse): boolean => {
      if (req.method === 'POST' && req.headers['sec-fetch-site'] === 'same-origin' && req.headers.origin === `${local.webServer.protocol}//${req.headers.host}`
        && req.headers['x-dsh-maintenance-intent'] === 'restart') return true
      fail(host, res, 403, 'maintenance/browser-required', 'An authenticated same-origin maintenance request is required')
      return false
    }
    register('/api/lifecycle/prepare', async (req, res) => {
      if (browserMutation(req, res)) await startPrepare(host, req, res, 'browser-owner')
    })
    register('/api/lifecycle/withdraw', async (req, res) => {
      if (!browserMutation(req, res)) return
      const parsed = withdrawal.safeParse(await readBody(req))
      if (!parsed.success) { fail(host, res, 400, 'maintenance/bad-request', 'Invalid withdrawal request'); return }
      await host.withdraw(parsed.data.operationId, parsed.data.expectedRevision)
      respond(res, 200, host.status())
    })
  })
}
