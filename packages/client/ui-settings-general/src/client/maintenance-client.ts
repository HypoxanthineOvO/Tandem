/**
 * Browser client of the Host maintenance protocol (apps/cli/MAINTENANCE.md):
 * `GET /api/lifecycle/status`, `POST /api/lifecycle/prepare` and
 * `POST /api/lifecycle/withdraw`, authenticated by the Web session cookie.
 * Mutations carry the `X-DSH-Maintenance-Intent: restart` header; the browser
 * adds `Origin` and `Sec-Fetch-Site: same-origin` itself. No Agent tool or
 * Remote method reaches these routes.
 */

/** Batch state reported by the Host. */
export type MaintenanceState =
  | 'idle' | 'requested' | 'draining' | 'ready' | 'blocked' | 'resuming' | 'resumed' | 'withdrawn'

/** One session row of the batch. */
export interface MaintenanceSessionRow {
  sessionId: string
  /** `pending`, `claimed`, `resumed`, `settled`, `waiting-check`, `continuable`, `failed`, or a newer value. */
  result: string
  code?: string | undefined
}

/** Fields of `GET /api/lifecycle/status` the GUI reads. */
export interface MaintenanceStatus {
  protocolVersion: number
  hostEpoch: string
  operationId: string | null
  scope: { kind: 'host' } | { kind: 'tree'; rootId: string } | null
  revision: number
  state: MaintenanceState
  total: number
  safe: number
  blockers: ReadonlyArray<{ code: string; sessionId?: string | undefined }>
  sessions: readonly MaintenanceSessionRow[]
  frozen: boolean
  activationGate: 'open' | 'awaiting-release'
  controlError: string | null
}

/** Structured failure of a maintenance request. */
export class MaintenanceRequestError extends Error {
  /**
   * @param code - Host error code (`maintenance/...`) or `maintenance/transport` / `maintenance/unsupported`.
   * @param status - HTTP status, or 0 for a transport failure.
   * @param detail - raw diagnostic text for the details disclosure.
   */
  constructor(readonly code: string, readonly status: number, readonly detail: string) {
    super(code)
    this.name = 'MaintenanceRequestError'
  }
}

/** Transport the controller uses; tests substitute it. */
export type MaintenanceFetch = (input: string, init?: RequestInit) => Promise<Response>

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const STATES = new Set<MaintenanceState>(['idle', 'requested', 'draining', 'ready', 'blocked', 'resuming', 'resumed', 'withdrawn'])

/**
 * Validate one status body (a wire boundary).
 * @param value - parsed JSON body.
 * @returns the status, or undefined for an unknown protocol or malformed body.
 */
export function parseMaintenanceStatus(value: unknown): MaintenanceStatus | undefined {
  const body = record(value)
  if (body?.protocolVersion !== 1) return undefined
  const state = body.state
  if (typeof state !== 'string' || !STATES.has(state as MaintenanceState)) return undefined
  if (typeof body.hostEpoch !== 'string' || typeof body.revision !== 'number') return undefined
  const sessions = Array.isArray(body.sessions)
    ? body.sessions.flatMap((row) => {
      const item = record(row)
      return typeof item?.sessionId === 'string' && typeof item.result === 'string'
        ? [{ sessionId: item.sessionId, result: item.result, ...(typeof item.code === 'string' ? { code: item.code } : {}) }]
        : []
    })
    : []
  const blockers = Array.isArray(body.blockers)
    ? body.blockers.flatMap((row) => {
      const item = record(row)
      return typeof item?.code === 'string'
        ? [{ code: item.code, ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}) }]
        : []
    })
    : []
  const scope = record(body.scope)
  return {
    protocolVersion: 1,
    hostEpoch: body.hostEpoch,
    operationId: typeof body.operationId === 'string' ? body.operationId : null,
    scope: scope?.kind === 'host' ? { kind: 'host' } : scope?.kind === 'tree' && typeof scope.rootId === 'string' ? { kind: 'tree', rootId: scope.rootId } : null,
    revision: body.revision,
    state: state as MaintenanceState,
    total: typeof body.total === 'number' ? body.total : 0,
    safe: typeof body.safe === 'number' ? body.safe : 0,
    blockers,
    sessions,
    frozen: body.frozen === true,
    activationGate: body.activationGate === 'awaiting-release' ? 'awaiting-release' : 'open',
    controlError: typeof body.controlError === 'string' ? body.controlError : null,
  }
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed
  } catch {
    // A non-JSON body is diagnostic text; the status code still classifies it.
    return text
  }
}

async function request(fetcher: MaintenanceFetch, path: string, init: RequestInit): Promise<MaintenanceStatus> {
  let response: Response
  try {
    response = await fetcher(path, { credentials: 'same-origin', cache: 'no-store', ...init })
  } catch (error) {
    throw new MaintenanceRequestError('maintenance/transport', 0, error instanceof Error ? error.message : String(error))
  }
  const body = await readBody(response)
  if (!response.ok) {
    const code = record(body)?.code
    throw new MaintenanceRequestError(typeof code === 'string' ? code : `maintenance/http-${response.status}`, response.status,
      typeof body === 'string' ? body : JSON.stringify(body ?? null))
  }
  const status = parseMaintenanceStatus(body)
  if (status === undefined) throw new MaintenanceRequestError('maintenance/unsupported', response.status, JSON.stringify(body ?? null))
  return status
}

/** HTTP face of the maintenance routes. */
export interface MaintenanceApi {
  status(): Promise<MaintenanceStatus>
  prepare(input: { requestId: string; expectedHostEpoch: string }): Promise<MaintenanceStatus>
  withdraw(input: { operationId: string; expectedRevision: number }): Promise<MaintenanceStatus>
}

/**
 * Build the browser API over a fetch implementation. Routes resolve against the
 * document base, so a Host mounted under a sub-path (for example `/tools/dsh/`)
 * keeps the requests inside its mount. The browser adds `Sec-Fetch-Site` to
 * these same-origin requests; the intent header is set here.
 * @param fetcher - same-origin fetch.
 * @param base - document base URL (`document.baseURI`).
 * @returns the three maintenance calls.
 */
export function createMaintenanceApi(fetcher: MaintenanceFetch, base: () => string = () => globalThis.document.baseURI): MaintenanceApi {
  const at = (route: string): string => new URL(route, base()).href
  const mutation = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-maintenance-intent': 'restart' },
    body: JSON.stringify(body),
  })
  return {
    status: () => request(fetcher, at('api/lifecycle/status'), { method: 'GET' }),
    prepare: ({ requestId, expectedHostEpoch }) => request(fetcher, at('api/lifecycle/prepare'),
      mutation({ requestId, expectedHostEpoch, reason: 'restart', scope: { kind: 'host' } })),
    withdraw: ({ operationId, expectedRevision }) => request(fetcher, at('api/lifecycle/withdraw'),
      mutation({ operationId, expectedRevision })),
  }
}

/** Batch states during which new turns are not admitted and the GUI shows the banner. */
export function isPausedState(status: MaintenanceStatus | undefined): boolean {
  if (status === undefined) return false
  return status.frozen && (status.state === 'requested' || status.state === 'draining' || status.state === 'ready' || status.state === 'blocked')
}
