/** Durable recovery receipt fields shared by Host emission and browser adaptation. */
export interface RecoveryFailure {
  category: string
  code: string
  status?: number
  summary: string
}
export interface ReceiptRoute { provider: string; model: string; effort?: string }
export interface RouteReceipt {
  version: 1; sessionId: string; at: number; turn: number; step: number
  requested: ReceiptRoute; logical?: ReceiptRoute; dispatch?: ReceiptRoute
  previous?: ReceiptRoute; actual: ReceiptRoute; reasonCode: string; kind?: string
  failure?: RecoveryFailure & { message?: string }
}
/** Stops have no previous route; older receipts may still contain message. */
export function parseRouteReceipt(value: any): RouteReceipt | undefined {
  if (!value || value.version !== 1 || typeof value.sessionId !== 'string' || !value.sessionId || !['requested', 'actual'].every(key => typeof value[key]?.provider === 'string' && typeof value[key]?.model === 'string')) return
  if (value.previous && (typeof value.previous.provider !== 'string' || typeof value.previous.model !== 'string')) return
  return value as RouteReceipt
}
export function routeTransition(event: Pick<RouteReceipt, 'previous' | 'actual'>): string {
  const label = (route: ReceiptRoute) => `${route.provider} / ${route.model}`
  return event.previous ? `${label(event.previous)} → ${label(event.actual)}` : label(event.actual)
}
