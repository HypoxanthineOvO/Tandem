/** Compaction inputs restored from committed continuity, preset, and role records. */
import { foldLedgerEvent, initialLedger, type LedgerState } from '@deepseek-ai/dsh-continuity'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const integer = z.number().int().nonnegative()
const strings = z.array(z.string())
const actor = z.object({ kind: z.enum(['user', 'agent', 'program']), id: z.string() })
const source = z.object({ sessionId: z.string(), turnId: z.string() })
const patch = z.object({ key: z.string(), before: z.json(), after: z.json() })
const decision = z.object({
  id: z.string(), eventId: z.string(), status: z.enum(['proposed', 'committed', 'superseded']),
  baseRev: integer, rev: integer, actor, source, patch: z.array(patch), reason: z.string(), at: integer,
  supersedes: z.string().optional(), fieldRevAtProposal: z.record(z.string(), integer.nullable()).optional(),
})
const workItem = z.object({
  id: z.string(), sourceRefs: strings, owner: actor, acceptance: strings,
  closePolicy: z.enum(['user-accept', 'on-complete', 'main-judge']), taskRefs: strings,
  dueAt: integer.optional(), acceptedAt: integer.optional(),
})
const inboxItem = z.object({
  id: z.string(), eventId: z.string(), kind: z.enum(['decision', 'proposal']), recipient: z.string(),
  summary: z.string(), impactKeys: strings, mode: z.enum(['defer', 'wake']), dedupeKey: z.string(),
  committedAt: integer, deliveredAt: integer.optional(), ackedAt: integer.optional(),
})
const effect = z.object({
  effectId: z.string(), observedRev: integer, taskRef: z.string().optional(),
  desiredAttempt: z.string().optional(), appliedAt: integer.optional(),
})
const ledger = z.object({
  schemaVersion: z.literal(1), mainSessionId: z.string(), branchSessionId: z.string().optional(),
  rev: integer, fieldRevs: z.record(z.string(), integer), fields: z.record(z.string(), z.json()),
  decisions: z.record(z.string(), decision), workItems: z.record(z.string(), workItem),
  inbox: z.record(z.string(), inboxItem), activeReadKeys: strings, contextObservedRev: integer,
  transactionsById: z.record(z.string(), z.string()), effectsByEventId: z.record(z.string(), effect),
})
const role = z.object({ role: z.string() })
const nestedRole = z.object({ identity: role })
const preset = z.object({ agentPreset: z.string() })

/** Host-only compaction inputs at one Session cursor. */
export interface CompactionContinuityState {
  readonly ledger: LedgerState
  readonly preset: string | null
  readonly role: string | null
  readonly inheritedEventCount: number
}

const stateSchema = z.custom<CompactionContinuityState>(value => z.object({
  ledger, preset: z.string().nullable(), role: z.string().nullable(), inheritedEventCount: integer,
}).safeParse(value).success)

/** Replay continuity from the same log prefix as the selected compaction surface. */
export const continuityProjection = {
  key: 'compactionContinuity',
  stateVersion: 1,
  stateSchema,
  init: (header, inheritedEventCount) => ({
    ledger: initialLedger(header.id, header.parentSession), preset: header.agentPreset ?? null,
    role: null, inheritedEventCount,
  }),
  apply: (state, event) => {
    if (event.seq < state.inheritedEventCount) return state
    if (String(event.type) === 'agent-preset/selected') {
      const parsed = preset.safeParse(event.data)
      if (parsed.success && parsed.data.agentPreset !== state.preset) return { ...state, preset: parsed.data.agentPreset }
    }
    const record = pluginRecordOf(event)
    const nested = record?.type === 'plugin:vsp/policy-identity' || record?.type === 'plugin:vsp/policy-settings'
      ? nestedRole.safeParse(record.data).data?.identity.role
      : undefined
    const flat = record?.type === 'plugin:vsp/policy-identity' ? role.safeParse(record.data).data?.role : undefined
    const selectedRole = nested ?? flat
    if (selectedRole !== undefined && selectedRole !== state.role) return { ...state, role: selectedRole }
    const next = foldLedgerEvent(state.ledger, event)
    return next === state.ledger ? state : { ...state, ledger: next }
  },
} satisfies ProjectionDefinition<'compactionContinuity', CompactionContinuityState>
