/**
 * "Retry this step" card. Shown only
 * while a retry checkpoint is current. Button availability comes solely from
 * the Host's `session/list` readiness hint, matched on both cursor fields.
 *
 * - Readiness is read when the card appears, when the owner stops running,
 *   when the page becomes visible again, and on the read-only "check again"
 *   control; while the page is hidden nothing is read. Two bounded follow-up
 *   reads (15 s, 30 s) cover a Host that settles without a running change.
 * - A click mints one request id (getRandomValues, so LAN HTTP pages work).
 * - `session/retry-unconfirmed` enters `confirming`: the card keeps the
 *   original ticket and disables retry until a readback decides. One human
 *   action (the click, or "check again") resends at most once, with the same
 *   request id, and only when the readback still advertises the same cursor
 *   as ready. A ticket still unconfirmed after that, or whose readback fails,
 *   stays read-only with "check again" until the user acts.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import {
  DetailsBlock, Disclosure, IconWarningTriangleOutlineRegular, InlineConfirmCard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import type { RetryStepChatData } from '../conversation-nodes/retry-step.ts'
import type { ChatKey } from '../locale.ts'
import css from './RetryStepCard.module.css'

/** Host readiness for the current cursor; absent means "not advertised". */
export interface RetryReadiness {
  readonly retryId: number
  readonly expectedRevision: number
  readonly state: 'settling' | 'ready'
}

/** Settled outcome of one `session/retryStep` attempt. */
export type RetryAttemptResult =
  | { readonly ok: true; readonly duplicate: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** Business face injected into the card registration. */
export interface RetryStepInjected {
  /** Read the Host readiness hint for this Session (one point read of session/list). */
  readReadiness: () => Promise<RetryReadiness | undefined>
  /** Send one manual retry ticket with the given identity. */
  retryStep: (ticket: { retryId: number; expectedRevision: number; requestId: string }) => Promise<RetryAttemptResult>
  hooks: {
    /** Whether the page is visible; readiness is never read while hidden. */
    pageVisible: import('@deepseek-ai/dsh-client-store').ObservableSnapshot<boolean>
  }
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'retrying'; requestId: string }
  /** Unconfirmed: the original ticket is held until a readback decides. */
  | { kind: 'confirming'; requestId: string }
  /** The confirming readback failed: only re-checking is offered. */
  | { kind: 'unverified'; requestId: string; message: string }
  /** Still unconfirmed after this action's one same-id resend: only re-checking is offered. */
  | { kind: 'unconfirmed'; requestId: string }
  /** The Host no longer advertises the cursor after an unconfirmed send: the continuation is expected. */
  | { kind: 'submitted'; requestId: string }
  | { kind: 'error'; code: string; message: string; requestId: string }

const REASON_KEYS: Record<string, ChatKey> = {
  STREAM_CLOSED: 'retryStep.reason.streamClosed',
  SERVER: 'retryStep.reason.server',
  RATE_LIMIT: 'retryStep.reason.rateLimit',
  TIMEOUT: 'retryStep.reason.timeout',
  TRANSPORT: 'retryStep.reason.transport',
  EMPTY_RESPONSE: 'retryStep.reason.empty',
  MALFORMED_RESPONSE: 'retryStep.reason.malformed',
  QUOTA: 'retryStep.reason.quota',
}

const ERROR_KEYS: Record<string, ChatKey> = {
  'session/retry-stale': 'retryStep.error.stale',
  'session/retry-unconfirmed': 'retryStep.error.unconfirmed',
  'session/retry-request-conflict': 'retryStep.error.conflict',
  'session/retry-unavailable': 'retryStep.error.unavailable',
  'session/agent-busy': 'retryStep.error.busy',
  'maintenance/paused': 'retryStep.error.paused',
}

/** Follow-up readiness reads after the card appears, only while visible: at most two per 30 s. */
const READINESS_FOLLOW_UP_MS = [15_000, 30_000] as const

/** Same-request-id resends one human action may trigger after `session/retry-unconfirmed`. */
const RESENDS_PER_ACTION = 1

type RetryStepCardProps = ChatNodeViewProps<'retry-step'> & InjectFace<RetryStepInjected>

/**
 * Render the current retry checkpoint with state scoped to its durable cursor.
 * @param props - keyed Chat node and authenticated retry controls.
 * @returns the checkpoint card.
 */
export function RetryStepCard(props: RetryStepCardProps) {
  const { retryId, expectedRevision } = props.node.data
  return <RetryStepCardBody key={`${retryId}:${expectedRevision}`} {...props} />
}

const RetryStepCardBody = memo(function RetryStepCardBody({
  node, t, readReadiness, retryStep, usePageVisible, useSession, useAccess,
}: RetryStepCardProps) {
  const data: RetryStepChatData = node.data
  const visible = usePageVisible(value => value)
  const canRetry = useAccess('session/retryStep')
  const running = useSession(s => s.running) ?? false
  const [readiness, setReadiness] = useState<RetryReadiness | undefined>(undefined)
  const [readFailed, setReadFailed] = useState(false)
  const [checking, setChecking] = useState(false)
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [detailsOpen, setDetailsOpen] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  // Read by timers and settled reads: a hidden page or an unmounted card never issues a read.
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  const sameCursor = (value: RetryReadiness | undefined): value is RetryReadiness => value !== undefined
    && value.retryId === data.retryId && value.expectedRevision === data.expectedRevision

  /** One readiness read; a failure clears the old hint instead of keeping a stale "ready". */
  const read = useCallback(async (): Promise<{ ok: true; value: RetryReadiness | undefined } | { ok: false; message: string }> => {
    setChecking(true)
    try {
      const value = await readReadiness()
      if (alive.current) { setReadiness(value); setReadFailed(false) }
      return { ok: true, value }
    } catch (error: unknown) {
      if (alive.current) { setReadiness(undefined); setReadFailed(true) }
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    } finally {
      if (alive.current) setChecking(false)
    }
  }, [readReadiness])

  const ready = sameCursor(readiness) && readiness.state === 'ready'
  const waiting = !data.revoked && !ready && (phase.kind === 'idle' || phase.kind === 'error')

  // Event-driven reads: card appearance, the owner going idle, the page becoming visible.
  useEffect(() => {
    if (!visible || running || !waiting) return
    let cancelled = false
    const live = (): boolean => !cancelled && alive.current && visibleRef.current
    void read()
    let step = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      if (!live()) return
      const delay = READINESS_FOLLOW_UP_MS[step]
      if (delay === undefined) return
      timer = setTimeout(() => {
        if (!live()) return
        step += 1
        void read().then(schedule)
      }, delay - (READINESS_FOLLOW_UP_MS[step - 1] ?? 0))
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [visible, running, waiting, data.retryId, data.expectedRevision, read])

  const send = async (requestId: string, resendsLeft: number): Promise<void> => {
    setPhase({ kind: 'retrying', requestId })
    const result = await retryStep({ retryId: data.retryId, expectedRevision: data.expectedRevision, requestId })
    if (!alive.current) return
    if (result.ok) return // The continuation Turn supersedes this card.
    if (result.code === 'session/retry-unconfirmed') {
      setPhase({ kind: 'confirming', requestId })
      await confirm(requestId, resendsLeft)
      return
    }
    setPhase({ kind: 'error', code: result.code, message: result.message, requestId })
    // busy / stale / paused: refresh state only; the user clicks again.
    void read()
  }

  /**
   * Decide an unconfirmed ticket from a fresh readback. A still-ready cursor
   * resends the same request id while this action's budget lasts; otherwise
   * the ticket stays read-only until the user checks again.
   */
  const confirm = async (requestId: string, resendsLeft: number): Promise<void> => {
    const outcome = await read()
    if (!alive.current) return
    if (!outcome.ok) { setPhase({ kind: 'unverified', requestId, message: outcome.message }); return }
    if (!sameCursor(outcome.value)) { setPhase({ kind: 'submitted', requestId }); return }
    if (outcome.value.state === 'ready' && resendsLeft > 0) { await send(requestId, resendsLeft - 1); return }
    setPhase({ kind: 'unconfirmed', requestId })
  }

  const onRetry = (): void => {
    if (phase.kind !== 'idle' && phase.kind !== 'error') return
    void send(randomUUID(), RESENDS_PER_ACTION)
  }

  const onRecheck = (): void => {
    if (phase.kind === 'confirming' || phase.kind === 'unverified' || phase.kind === 'unconfirmed') {
      const { requestId } = phase
      setPhase({ kind: 'confirming', requestId })
      void confirm(requestId, RESENDS_PER_ACTION)
      return
    }
    void read()
  }

  const unavailable = data.revoked || (phase.kind === 'error' && phase.code === 'session/retry-unavailable')
  const conflict = phase.kind === 'error' && phase.code === 'session/retry-request-conflict'
  const paused = phase.kind === 'error' && phase.code === 'maintenance/paused'
  const reason = t(REASON_KEYS[data.reasonCode] ?? 'retryStep.reason.other')
  const holding = phase.kind === 'confirming' || phase.kind === 'unverified' || phase.kind === 'unconfirmed'
    || phase.kind === 'submitted'
  const label = phase.kind === 'retrying'
    ? t('retryStep.retrying')
    : holding ? t('retryStep.confirming') : ready ? t('retryStep.action') : t('retryStep.settling')
  const errorKey = phase.kind === 'error' ? ERROR_KEYS[phase.code] : undefined
  const details = [
    `reasonCode: ${data.reasonCode}`,
    `retryId: ${data.retryId}`,
    `expectedRevision: ${data.expectedRevision}`,
    `turn ${data.originalTurn} · step ${data.originalStep}`,
    ...phase.kind === 'error' ? [`error: ${phase.code}`, phase.message, `requestId: ${phase.requestId}`] : [],
    ...phase.kind === 'confirming' || phase.kind === 'submitted' || phase.kind === 'unconfirmed'
      ? ['error: session/retry-unconfirmed', `requestId: ${phase.requestId}`]
      : [],
    ...phase.kind === 'unverified' ? ['error: session/retry-unconfirmed', `readback: ${phase.message}`, `requestId: ${phase.requestId}`] : [],
  ].join('\n')

  return (
    <div className={css.root} data-retry-step={data.retryId}>
      <InlineConfirmCard
        tone="error"
        icon={<IconWarningTriangleOutlineRegular size={16} />}
        title={t('retryStep.title')}
        purpose={reason}
        {...unavailable || conflict ? {} : {
          primary: {
            label,
            onClick: onRetry,
            disabled: !canRetry || !ready || phase.kind === 'retrying' || holding || paused,
            ...holding ? { disabledReason: t('retryStep.confirming') } : !ready ? { disabledReason: t('retryStep.settling') } : {},
          },
        }}
      >
        <span className={css.tag}>{t('retryStep.attempts', { count: data.attemptCount })}</span>
        {(unavailable && phase.kind !== 'error') && <p className={css.message}>{t('retryStep.error.unavailable')}</p>}
        {errorKey !== undefined && <p className={css.message} role="status">{t(errorKey)}</p>}
        {errorKey === undefined && phase.kind === 'error' && <p className={css.message} role="status">{t('retryStep.error.other')}</p>}
        {phase.kind === 'confirming' && <p className={css.message} role="status">{t('retryStep.error.unconfirmed')}</p>}
        {phase.kind === 'unverified' && <p className={css.message} role="status">{t('retryStep.unverified')}</p>}
        {phase.kind === 'unconfirmed' && <p className={css.message} role="status">{t('retryStep.stillUnconfirmed')}</p>}
        {phase.kind === 'submitted' && <p className={css.message} role="status">{t('retryStep.submitted')}</p>}
        {(readFailed || holding || (!ready && !data.revoked && phase.kind !== 'retrying')) && (
          <button
            type="button"
            className={css.recheck}
            disabled={checking}
            onClick={onRecheck}
          >
            {t('retryStep.recheck')}
          </button>
        )}
        <Disclosure open={detailsOpen} onOpenChange={setDetailsOpen} label={t('retryStep.details')} rowClassName={css.details}>
          <DetailsBlock text={details} copyLabel={t('retryStep.details.copy')} copiedLabel={t('retryStep.details.copied')} />
        </Disclosure>
      </InlineConfirmCard>
    </div>
  )
})
