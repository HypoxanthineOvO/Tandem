/** Translate verified native and parent-owned ACP lifecycle receipts into Sidebar states. */
import type { SidebarChildLifecycle, SidebarSessionEvent } from './context-types.ts'

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function nativeLifecycle(status: 'running' | 'idle' | undefined, mode: 'one-shot' | 'continuable' | undefined, events: readonly SidebarSessionEvent[], own: number): SidebarChildLifecycle {
  if (status === 'running') return { status: 'running', source: 'agent/status' }
  for (let i = events.length - 1; i >= own; i--) {
    const event = events[i]!
    if (event.type === 'turn/start') return { status: 'unknown', source: 'unverified' }
    if (event.type !== 'turn/end') continue
    const kind = object(object(event.data).reason).kind
    const source = 'turn/end', seq = event.seq
    if (kind === 'completed' || kind === 'settled' || kind === 'end_turn') return { status: mode === 'one-shot' ? 'done' : 'idle', source, seq }
    if (kind === 'error' || kind === 'max-tokens' || kind === 'refusal' || kind === 'blocked') return { status: 'error', source, seq }
    if (kind === 'aborted' || kind === 'cancelled' || kind === 'interrupted') return { status: 'cancelled', source, seq }
    return { status: 'unknown', source: 'unverified', seq }
  }
  return status === 'idle' ? { status: 'idle', source: 'agent/status' } : { status: 'unknown', source: 'unverified' }
}

/** Only a matching direct parent's own receipt can establish an external run. */
export function externalLifecycle(id: string, events: readonly SidebarSessionEvent[], own: number, processStartedAt: number): SidebarChildLifecycle {
  for (let i = events.length - 1; i >= own; i--) {
    const event = events[i]!, data = object(event.data), descriptor = object(data.descriptor)
    const native = event.type === 'subagent/external-turn' || event.type === 'plugin:subagent/external-turn'
    if (native ? descriptor.childId !== id : event.type !== 'plugin:vsp/external-task' || data.childId !== id) continue
    const source = 'external-receipt', seq = event.seq
    const result = native ? object(data.result) : data, receipt = object(result.modelReceipt)
    if (data.status === 'running') return typeof data.at === 'number' && Number.isFinite(data.at) && data.at >= processStartedAt ? { status: 'running', source, seq } : { status: 'unknown', source: 'unverified', seq }
    if (data.status === 'failed' || data.status === 'error' || object(result.cleanup).status === 'failed' || receipt.permissionDenied) return { status: 'error', source, seq }
    if (data.status === 'aborted' || data.status === 'cancelled') return { status: 'cancelled', source, seq }
    if (data.status === 'completed') {
      const continuable = typeof descriptor.remoteSessionId === 'string' && descriptor.continuation !== undefined || typeof receipt.remoteSessionId === 'string' && receipt.continuation !== undefined
      return { status: continuable ? 'idle' : 'done', source, seq }
    }
    break
  }
  return { status: 'unknown', source: 'unverified' }
}
