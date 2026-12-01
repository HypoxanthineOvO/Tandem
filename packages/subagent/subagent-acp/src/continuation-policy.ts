/** Credential-free execution policy retained for ACP reattachment. */
import { z } from 'zod'
import type { AcpRunSpec } from './run.ts'
const timeout = z.number().finite().nonnegative().optional()
const schema = z.object({
  readonlyTask: z.boolean().optional(),
  permission: z.enum(['allow', 'read-only', 'reject']), writePermission: z.enum(['allow', 'read-only', 'reject']).optional(), readonlyRoles: z.enum(['reject', 'trust-instructions']).optional(),
  initializeTimeoutMs: timeout, newSessionTimeoutMs: timeout, promptTimeoutMs: timeout, promptIdleTimeoutMs: timeout,
  disposeEofGraceMs: z.number().nonnegative(), disposeGraceMs: z.number().nonnegative(), disposeExitTimeoutMs: timeout,
})
/** Serialize only validated policy fields, never environment, auth or MCP credentials. */
export function continuationPolicy(spec: AcpRunSpec): string { return JSON.stringify(schema.parse(spec)) }
/** Restore historical policy without exceeding the currently configured authority or deadlines. */
export function restoreContinuationPolicy(spec: AcpRunSpec, state: string | undefined): AcpRunSpec {
  if (state === undefined) throw new Error('ACP continuation policy unavailable')
  const value = schema.parse(JSON.parse(state))
  const readonlyTask = value.readonlyTask ?? spec.readonlyTask ?? value.readonlyRoles === 'trust-instructions'
  if (readonlyTask && spec.readonlyRoles !== 'trust-instructions') {
    throw new Error('ACP continuation refused: current readonlyRoles rejects this historical read-only task')
  }
  const rank = { reject: 0, 'read-only': 1, allow: 2 }
  const current = readonlyTask ? spec.permission : spec.writePermission ?? spec.permission
  const savedWrite = value.writePermission ?? value.permission
  const historical = readonlyTask || rank[value.permission] < rank[savedWrite] ? value.permission : savedWrite
  const currentWrite = spec.writePermission ?? spec.permission, historicalWrite = value.writePermission ?? value.permission
  const restored: AcpRunSpec = { ...spec,
    permission: rank[current] < rank[historical] ? current : historical,
    writePermission: rank[currentWrite] < rank[historicalWrite] ? currentWrite : historicalWrite,
    readonlyTask,
    readonlyRoles: spec.readonlyRoles === 'trust-instructions' && value.readonlyRoles === 'trust-instructions' ? 'trust-instructions' : 'reject',
    disposeEofGraceMs: Math.min(spec.disposeEofGraceMs, value.disposeEofGraceMs),
    disposeGraceMs: Math.min(spec.disposeGraceMs, value.disposeGraceMs),
  }
  const defaults = { initializeTimeoutMs: 30_000, newSessionTimeoutMs: 30_000, promptTimeoutMs: 7_200_000, promptIdleTimeoutMs: 900_000, disposeExitTimeoutMs: 30_000 }
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    const current = spec[key] ?? defaults[key], historical = value[key] ?? defaults[key]
    // Prompt zero disables that watchdog; it is not a zero-millisecond deadline.
    const limit = Math.min(current === 0 ? Infinity : current, historical === 0 ? Infinity : historical)
    restored[key] = limit === Infinity ? 0 : limit
  }
  return restored
}
