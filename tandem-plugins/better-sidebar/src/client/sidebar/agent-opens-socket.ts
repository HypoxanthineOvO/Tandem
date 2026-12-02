/**
 * The `sidebar/ws/agent-opens` reconnect loop for one session.
 *
 * Failure counting follows H-10: a closed socket counts toward the give-up
 * limit only while the Host connection reports `connected`. While the Host is
 * `starting` (503 `gateway/starting`) or the Connection loop is still
 * reconnecting, a close is expected and the loop waits for the connection to
 * become ready instead of spending its budget. Every transition back to
 * `connected` resets the counter and, when the loop had given up or was
 * waiting, reconnects immediately — so a Host restart never leaves the loop
 * permanently stopped.
 */

/** Connection lifecycle face the loop reads (`ctx.connection.state`). */
export interface AgentOpensConnectionState {
  getSnapshot(): string | undefined
  subscribe(listener: () => void): () => void
}

/** Options for {@link startAgentOpensSocket}. */
export interface AgentOpensSocketOptions {
  /** Absolute WebSocket URL for this session's agent-opens push. */
  readonly url: string
  /** Called with each text frame. */
  readonly onMessage: (data: string) => void
  /** Host connection lifecycle; absent means "treat as connected". */
  readonly connection?: AgentOpensConnectionState
  /** WebSocket constructor (tests inject a fake). */
  readonly createSocket?: (url: string) => WebSocket
  /** Consecutive failures while connected before the loop gives up until the next recovery. */
  readonly failureLimit?: number
  /** Base delay of the bounded exponential backoff, in ms. */
  readonly baseDelayMs?: number
  /** Upper bound of the backoff, in ms. */
  readonly maxDelayMs?: number
}

/**
 * Start the reconnect loop.
 * @param options - URL, frame handler, connection lifecycle and limits.
 * @returns a disposer closing the socket and releasing every timer/listener.
 */
export function startAgentOpensSocket(options: AgentOpensSocketOptions): () => void {
  const failureLimit = options.failureLimit ?? 3
  const baseDelay = options.baseDelayMs ?? 2000
  const maxDelay = options.maxDelayMs ?? 30_000
  const create = options.createSocket ?? ((url: string) => new WebSocket(url))
  const ready = (): boolean => {
    const state = options.connection?.getSnapshot()
    return state === undefined || state === 'connected'
  }
  let socket: WebSocket | null = null
  let retry: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let failures = 0
  /** `idle` = no socket and no timer: gave up, or waiting for `connected`. */
  let phase: 'open' | 'retrying' | 'idle' = 'idle'

  const connect = (): void => {
    if (closed) return
    retry = undefined
    phase = 'open'
    const current = create(options.url)
    socket = current
    current.onopen = () => { failures = 0 }
    current.onmessage = (event: MessageEvent) => {
      if (typeof event.data === 'string') options.onMessage(event.data)
    }
    current.onclose = () => {
      if (closed || socket !== current) return
      socket = null
      if (!ready()) {
        // Host starting or reconnecting: not a failure. Wait for `connected`.
        phase = 'idle'
        return
      }
      failures += 1
      if (failures >= failureLimit) {
        phase = 'idle'
        return
      }
      phase = 'retrying'
      const delay = Math.min(maxDelay, baseDelay * 2 ** (failures - 1))
      retry = setTimeout(connect, delay)
    }
    current.onerror = () => { current.close() }
  }

  const offState = options.connection?.subscribe(() => {
    if (closed || !ready()) return
    // Recovery (or a fresh `connected`): reset the budget; reconnect when idle.
    failures = 0
    if (phase === 'idle') connect()
  })

  if (ready()) connect()

  return () => {
    closed = true
    offState?.()
    if (retry !== undefined) clearTimeout(retry)
    socket?.close()
    socket = null
  }
}
