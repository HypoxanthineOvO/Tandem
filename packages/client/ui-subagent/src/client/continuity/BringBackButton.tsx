/** Continuity decision preview control. */
import { useEffect, useRef, useState } from 'react'
import { Button, IconBranchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: pulls the ui-conversation SlotMap merge (the input.right seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { NS } from '../locales.ts'
import type { PendingSnapshot } from './pending-source.ts'
import css from './Continuity.module.css'

/** Registrant face of the branch bring-back action. */
export interface BringBackInjected {
  hooks: { continuityPending: HostObservable<PendingSnapshot> }
  /** Request a preview in the branch, without committing a decision. */
  bringBack: () => Promise<void>
}

/** Full props of the branch bring-back action. */
export type BringBackButtonProps =
  PropsRuntime<'conversation.input.right'> & InjectFace<BringBackInjected> & PropsLocale<typeof NS>

/**
 * Render the bring-back action for a managed branch only.
 * @param props - the addressed Session's continuity snapshot and the send action.
 * @returns the button, or null on a main line or an unbound Session.
 */
export function BringBackButton({ useContinuityPending, bringBack, useAccess, t }: BringBackButtonProps) {
  const snapshot = useContinuityPending(value => value)
  const [sending, setSending] = useState(false)
  const allowed = useAccess('subagents/prompt')
  const sent = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  if (snapshot.role !== 'branch') return null

  const run = (): void => {
    if (sent.current || !allowed) return
    sent.current = true
    setSending(true)
    setError(null)
    void bringBack().then(() => {
      if (aliveRef.current) setSending(false)
    }, (reason: unknown) => {
      if (!aliveRef.current) return
      setSending(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { sent.current = false })
  }

  return (
    <span className={css.bringBackWrap}>
      <Button
        variant="outline"
        size="sm"
        icon={<IconBranchOutlineRegular />}
        aria-label={t('continuity.bringBack.aria')}
        title={t('continuity.bringBack.aria')}
        disabled={sending || !allowed}
        onClick={run}
      >
        {t(sending ? 'continuity.bringBack.sending' : 'continuity.bringBack')}
      </Button>
      {error !== null && (
        <span className={css.bringBackOutcome} role="status" title={error}>
          {t('continuity.bringBack.failed')}
        </span>
      )}
    </span>
  )
}
