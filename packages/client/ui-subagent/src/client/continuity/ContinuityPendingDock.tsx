/** "Pending" strip above the main-line composer: decisions waiting to be brought into the main line. */
import { useState } from 'react'
import {
  Disclosure, IconClockOutlineRegular, StateDot, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from '../locales.ts'
import type { PendingRow, PendingSnapshot } from './pending-source.ts'
import css from './Continuity.module.css'

/** Registrant face of the pending dock. */
export interface ContinuityPendingInjected {
  hooks: { continuityPending: HostObservable<PendingSnapshot> }
}

/** Full props of the dock entry. */
export type ContinuityPendingDockProps =
  PropsRuntime<'conversation.input.dock'> & PropsLocale<typeof NS> & InjectFace<ContinuityPendingInjected>

type Translate = ContinuityPendingDockProps['t']

const ROW_DOT: Record<PendingRow['state'], StateDotState> = {
  delivering: 'ongoing',
  wake: 'warning',
  defer: 'idle',
  proposal: 'warning',
}

function rowLabel(state: PendingRow['state'], t: Translate): string {
  switch (state) {
    case 'delivering': return t('continuity.pending.state.delivering')
    case 'wake': return t('continuity.pending.state.wake')
    case 'defer': return t('continuity.pending.state.defer')
    case 'proposal': return t('continuity.pending.state.proposal')
  }
}

/**
 * Render the pending strip for the bound main Session only. Nothing renders,
 * and no space is taken, while the Session has nothing pending.
 * @param props - Session identity, the pending source hook, and the process-now action.
 * @returns the strip, or null.
 */
export function ContinuityPendingDock({ sessionId, useContinuityPending, t }: ContinuityPendingDockProps) {
  const snapshot = useContinuityPending(value => value)
  const [open, setOpen] = useState(false)
  // The strip belongs to the addressed main line only; a managed branch shows
  // its own bring-back action instead.
  if (snapshot.role !== 'main' || snapshot.mainSessionId !== sessionId || snapshot.count === 0) return null
  const first = snapshot.rows[0]?.summary
  const summary = first === undefined
    ? t('continuity.pending.count', { count: snapshot.count })
    : t('continuity.pending.summary', { count: snapshot.count, first })
  return (
    <div aria-label={t('continuity.pending.aria')} data-testid="continuity-pending">
      <Disclosure
        label={`${t('continuity.pending.title')} · ${summary}`}
        icon={<IconClockOutlineRegular />}
        open={open}
        onOpenChange={setOpen}
      >
        <ul className={css.pendingList}>
          {snapshot.rows.map(row => (
            <li key={row.id} className={css.pendingRow}>
              <StateDot state={ROW_DOT[row.state]} />
              <span>{row.summary}</span>
              <span>{rowLabel(row.state, t)}</span>
            </li>
          ))}
        </ul>
      </Disclosure>
    </div>
  )
}
