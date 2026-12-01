/** HTTP dispatch for the optional loopback-only scenario control listener. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { MockLlmLedger } from './index.ts'
import { parseScript } from './script.ts'
import type { MockLlmScript } from './types.ts'

const MAX_SCRIPT_BYTES = 1_048_576

interface ControlOperations {
  ledger: () => MockLlmLedger
  load: (script: MockLlmScript) => boolean
  settle: (id: string, action: 'release' | 'disconnect') => readonly number[]
  reset: () => Promise<boolean>
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

function error(response: ServerResponse, status: number, code: string, message: string): void {
  send(response, status, { error: { code, message } })
}

function only(request: IncomingMessage, response: ServerResponse, method: string): boolean {
  if (request.method === method) return true
  response.setHeader('allow', method)
  error(response, 405, 'MOCK_CONTROL_METHOD', `Use ${method} for this control endpoint`)
  return false
}

async function scriptText(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const value of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.from(value as Uint8Array)
    length += chunk.length
    if (length > MAX_SCRIPT_BYTES) {
      request.resume()
      return undefined
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length).toString('utf8')
}

async function load(request: IncomingMessage, response: ServerResponse, operations: ControlOperations): Promise<void> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  const format = contentType === 'application/json' ? 'json'
    : contentType === 'application/yaml' || contentType === 'text/yaml' || contentType === 'application/x-yaml' ? 'yaml' : undefined
  if (format === undefined) {
    error(response, 415, 'MOCK_CONTROL_CONTENT_TYPE', 'Use application/json or application/yaml for a script')
    return
  }
  const text = await scriptText(request)
  if (text === undefined) {
    error(response, 413, 'MOCK_CONTROL_SCRIPT_TOO_LARGE', `Script exceeds ${MAX_SCRIPT_BYTES} UTF-8 bytes`)
    return
  }
  let script: MockLlmScript
  try {
    script = parseScript(text, format)
  } catch (cause) {
    error(response, 400, 'MOCK_CONTROL_INVALID_SCRIPT', cause instanceof Error ? cause.message : String(cause))
    return
  }
  if (!operations.load(script)) {
    error(response, 409, 'MOCK_CONTROL_BUSY', 'Wait for active requests to end, or reset before loading a script')
    return
  }
  send(response, 200, { queues: operations.ledger().queues })
}

/**
 * Dispatch a request on the separate control listener. Browser-origin requests are not accepted.
 * @param request - HTTP request addressed to the control port.
 * @param response - Associated HTTP response.
 * @param operations - Instance-owned script, ledger, and barrier operations.
 * @returns Completion of the control handler, including reset teardown when requested.
 */
export async function handleMockControl(request: IncomingMessage, response: ServerResponse, operations: ControlOperations): Promise<void> {
  if (request.headers.origin !== undefined || request.headers.host !== `127.0.0.1:${request.socket.localPort}`) {
    error(response, 403, 'MOCK_CONTROL_FORBIDDEN', 'Use the loopback control URL from a test process')
    return
  }
  const path = new URL(request.url ?? '/', 'http://mock.invalid').pathname
  if (path === '/ledger') {
    if (only(request, response, 'GET')) send(response, 200, operations.ledger())
    return
  }
  if (path === '/script') {
    if (only(request, response, 'PUT')) await load(request, response, operations)
    return
  }
  if (path === '/reset') {
    if (!only(request, response, 'POST')) return
    if (await operations.reset()) send(response, 200, { ok: true })
    else error(response, 409, 'MOCK_CONTROL_BUSY', 'A reset is already in progress')
    return
  }
  const barrier = /^\/barriers\/([^/]+)\/(release|disconnect)$/.exec(path)
  if (barrier !== null && barrier[1] !== undefined) {
    if (!only(request, response, 'POST')) return
    let id: string
    try {
      id = decodeURIComponent(barrier[1])
    } catch (_invalidEncoding) {
      error(response, 400, 'MOCK_CONTROL_INVALID_BARRIER', 'Use a URL-encoded barrier ID')
      return
    }
    const attempts = operations.settle(id, barrier[2] === 'release' ? 'release' : 'disconnect')
    if (attempts.length > 0) send(response, 200, { attempts })
    else error(response, 409, 'MOCK_CONTROL_BARRIER_NOT_WAITING', 'Wait for the ledger to report this barrier as waiting')
    return
  }
  error(response, 404, 'MOCK_CONTROL_NOT_FOUND', 'Unknown mock control endpoint')
}
