/** Maintenance controls, progress, and results for the current Web Host. */
import { useState } from 'react'
import {
  Button, Disclosure, ErrorState, Modal, StatusBadge, useIsPhoneLayout,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { isPausedState, type MaintenanceSessionRow, type MaintenanceStatus } from './maintenance-client.ts'
import type { MaintenanceFailure, MaintenanceSnapshot } from './maintenance-controller.ts'
import type { SettingsKey } from './locales.ts'
import css from './MaintenanceFlow.module.css'

/** Registrant-private face shared by the dialog, entry, and banner. */
export interface MaintenanceInjected {
  hooks: { maintenance: SnapshotStore<MaintenanceSnapshot> }
  open: () => void
  close: () => void
  prepare: () => void
  withdraw: () => void
  refresh: () => void
  /** One status read after an unconfirmed write (never a resend). */
  recheck: () => void
  /** Open one session in the main column (resume results). */
  openSession: (sessionId: string) => void
}

type Translate = (key: SettingsKey, values?: Record<string, string | number>) => string

const RESULT_KEYS: Readonly<Record<string, SettingsKey>> = {
  'pending': 'maintenance.result.pending',
  'claimed': 'maintenance.result.claimed',
  'resumed': 'maintenance.result.resumed',
  'settled': 'maintenance.result.settled',
  'waiting-check': 'maintenance.result.waiting-check',
  'continuable': 'maintenance.result.continuable',
  'failed': 'maintenance.result.failed',
}

/** Results that need the user (spec: "需要查看" first). */
const ATTENTION = new Set(['waiting-check', 'continuable', 'failed'])

function resultText(t: Translate, row: MaintenanceSessionRow): string {
  return t(RESULT_KEYS[row.result] ?? 'maintenance.result.other')
}

function failureText(t: Translate, failure: MaintenanceFailure): string {
  if (failure.code === 'maintenance/not-ready') return t('maintenance.error.notReady')
  if (failure.status >= 500) return t('maintenance.error.unavailable')
  return t('maintenance.error.generic')
}

type SessionTitles = (sessionId: string) => string

function SessionRows({ status, titleOf, t, onOpen }: {
  status: MaintenanceStatus
  titleOf: SessionTitles
  t: Translate
  onOpen?: ((id: string) => void) | undefined
}) {
  const rows = status.sessions.length > 0
    ? status.sessions
    : status.blockers.flatMap(blocker => blocker.sessionId === undefined ? [] : [{ sessionId: blocker.sessionId, result: 'failed', code: blocker.code }])
  return (
    <ul className={css.sessionList}>
      {rows.map(row => (
        <li key={row.sessionId} className={css.sessionRow}>
          {onOpen === undefined
            ? <span className={css.sessionName}>{titleOf(row.sessionId)}</span>
            : <button type="button" className={css.sessionLink} onClick={() => { onOpen(row.sessionId) }}>{titleOf(row.sessionId)}</button>}
          <span className={ATTENTION.has(row.result) ? css.sessionAttention : css.sessionState}>{resultText(t, row)}</span>
        </li>
      ))}
    </ul>
  )
}

function Notice({ snapshot, t, recheck }: { snapshot: MaintenanceSnapshot; t: Translate; recheck?: (() => void) | undefined }) {
  return (
    <>
      {snapshot.notice !== undefined && (
        <p className={snapshot.notice === 'conflict' ? css.noticeWarn : css.notice} role="status">
          {t(`maintenance.notice.${snapshot.notice}`)}
          {snapshot.notice === 'unconfirmed' && recheck !== undefined && (
            <Button variant="ghost" size="sm" onClick={recheck}>{t('maintenance.recheck')}</Button>
          )}
        </p>
      )}
      {snapshot.actionError !== undefined && (
        <ErrorState layout="inline" message={failureText(t, snapshot.actionError)} details={snapshot.actionError.detail}
          labels={{ details: t('maintenance.error.details'), copy: t('maintenance.error.copy'), copied: t('maintenance.error.copied') }} />
      )}
    </>
  )
}

/** Props of the dialog overlay. */
export type MaintenanceFlowProps = PropsRuntime<'shell.overlay'> & PropsLocale<'settings'> & InjectFace<MaintenanceInjected>

/**
 * Render the maintenance dialog while open.
 * @param props - controller face and locale.
 * @returns the dialog, or null.
 */
export function MaintenanceFlow({ useMaintenance, useSessions, close, prepare, withdraw, recheck, openSession, t }: MaintenanceFlowProps) {
  const snapshot = useMaintenance(value => value)
  const sessions = useSessions(value => value)
  const phone = useIsPhoneLayout()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const status = snapshot.status
  if (snapshot.flow === 'closed') return null
  const titleOf: SessionTitles = id => sessions.byId[id as keyof typeof sessions.byId]?.displayTitle || t('maintenance.untitled')
  const running = Object.values(sessions.byId).filter(session => session.running).length
  const busy = snapshot.busy !== undefined

  if (snapshot.flow === 'results' && status !== undefined) {
    const attention = status.sessions.filter(row => ATTENTION.has(row.result))
    const resumed = status.sessions.filter(row => !ATTENTION.has(row.result))
    const go = (id: string) => { close(); openSession(id) }
    return (
      <Modal open onClose={close} title={t('maintenance.results.title')} closeLabel={t('maintenance.progress.close')}
        className={phone ? css.phoneDialog! : css.dialog!} contentClassName={css.dialogContent!}
        footer={<div className={css.footer}><Button variant="primary" onClick={close}>{t('maintenance.results.done')}</Button></div>}>
        {status.sessions.length === 0 && <p className={css.body}>{t('maintenance.results.empty')}</p>}
        {attention.length > 0 && (
          <section className={css.group}>
            <h3 className={css.groupTitle}>{t('maintenance.results.attention')}</h3>
            <SessionRows status={{ ...status, sessions: attention }} titleOf={titleOf} t={t} onOpen={go} />
          </section>
        )}
        {resumed.length > 0 && (
          <section className={css.group}>
            <h3 className={css.groupTitle}>{t('maintenance.results.resumed')}</h3>
            <SessionRows status={{ ...status, sessions: resumed }} titleOf={titleOf} t={t} onOpen={go} />
          </section>
        )}
      </Modal>
    )
  }

  if (snapshot.flow === 'progress' && status !== undefined && isPausedState(status)) {
    const ready = status.state === 'ready'
    const waiting = Math.max(0, status.total - status.safe)
    const percent = status.total > 0 ? Math.round(status.safe / status.total * 100) : (ready ? 100 : 0)
    return (
      <Modal open onClose={close} title={t('maintenance.progress.title')} closeLabel={t('maintenance.progress.close')}
        className={phone ? css.phoneDialog! : css.dialog!} contentClassName={css.dialogContent!}
        footer={(
          <div className={css.footer}>
            <Button variant="danger" disabled={busy} onClick={withdraw}>{t('maintenance.progress.withdraw')}</Button>
            <Button variant="outline" onClick={close}>{t('maintenance.progress.close')}</Button>
          </div>
        )}>
        <p className={css.summary}>
          {t('maintenance.progress.summary', { safe: status.safe, total: status.total })}
          {!ready && status.state !== 'blocked' && waiting > 0 && <> · {t('maintenance.progress.waiting', { count: waiting })}</>}
        </p>
        <div className={css.track} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <div className={css.fill} style={{ width: `${percent}%` }} />
        </div>
        {status.state === 'blocked' && (
          <p className={css.noticeWarn}>
            <StatusBadge state="failed" label={t('maintenance.progress.blocked', { count: status.blockers.length })} />
          </p>
        )}
        {ready && <p className={css.body}>{t('maintenance.progress.ready')}</p>}
        <Notice snapshot={snapshot} t={t} recheck={recheck} />
        {(status.sessions.length > 0 || status.blockers.length > 0) && (
          <Disclosure open={detailsOpen} onOpenChange={setDetailsOpen}
            animate={status.sessions.length <= 20} label={t('maintenance.progress.sessions')}>
            <SessionRows status={status} titleOf={titleOf} t={t} />
          </Disclosure>
        )}
      </Modal>
    )
  }

  return (
    <Modal open onClose={close} title={t('maintenance.confirm.title')} closeLabel={t('maintenance.confirm.cancel')}
      className={phone ? css.phoneDialog! : css.dialog!} contentClassName={css.dialogContent!}
      footer={(
        <div className={css.footer}>
          <Button variant="outline" onClick={close}>{t('maintenance.confirm.cancel')}</Button>
          <Button variant="primary" disabled={busy || status === undefined} onClick={prepare}>{t('maintenance.confirm.submit')}</Button>
        </div>
      )}>
      <ul className={css.effects}>
        <li>{t('maintenance.confirm.effect1')}</li>
        <li>{t('maintenance.confirm.effect2')}</li>
        <li>{t('maintenance.confirm.effect3')}</li>
      </ul>
      <p className={css.counts}>{t('maintenance.confirm.counts', { sessions: sessions.ids.length, running })}</p>
      <Notice snapshot={snapshot} t={t} recheck={recheck} />
      {snapshot.readError !== undefined && (
        <ErrorState layout="inline" message={t('maintenance.readError')} details={snapshot.readError.detail}
          labels={{ details: t('maintenance.error.details'), copy: t('maintenance.error.copy'), copied: t('maintenance.error.copied') }} />
      )}
    </Modal>
  )
}

/** Props of the Run page entry. */
export type MaintenanceRunItemProps = PropsRuntime<'settings.general.group.data.item'> & PropsLocale<'settings'> & InjectFace<MaintenanceInjected>

/**
 * Render the "Maintenance" group of the Run page.
 * @param props - controller face and locale.
 * @returns the group card.
 */
export function MaintenanceRunItem({ useMaintenance, open, refresh, t }: MaintenanceRunItemProps) {
  const snapshot = useMaintenance(value => value)
  const paused = isPausedState(snapshot.status)
  // The Host reports its stop control unavailable (socket error): pausing would be refused.
  const controlDown = !paused && snapshot.status?.controlError != null
  const description = snapshot.unsupported ? t('maintenance.entry.unavailable') : controlDown ? t('maintenance.error.unavailable') : t('maintenance.entry.description')
  return (
    <section className={css.runGroup}>
      <h3 className={css.runGroupTitle}>{t('maintenance.group')}</h3>
      <div className={css.card}>
        <div className={css.row}>
          <div className={css.rowText}>
            <div className={css.rowTitle}>{t('maintenance.entry.title')}</div>
            <div className={css.rowDesc}>{description}</div>
          </div>
          <Button variant="outline" size="sm" disabled={snapshot.unsupported || controlDown} onClick={open}>
            {paused ? t('maintenance.entry.view') : t('maintenance.entry.open')}
          </Button>
        </div>
        {snapshot.readError !== undefined && (
          <ErrorState layout="inline" message={t('maintenance.readError')} details={snapshot.readError.detail}
            actions={[{ label: t('maintenance.retry'), onClick: refresh }]}
            labels={{ details: t('maintenance.error.details'), copy: t('maintenance.error.copy'), copied: t('maintenance.error.copied') }} />
        )}
      </div>
    </section>
  )
}

/** Props of the global banner. */
export type MaintenanceBannerProps = PropsRuntime<'shell.overlay'> & PropsLocale<'settings'> & InjectFace<MaintenanceInjected>

/**
 * Render the non-blocking maintenance banner while a batch pauses admission.
 * @param props - controller face and locale.
 * @returns the banner, or null in the normal state (H-6).
 */
export function MaintenanceBanner({ useMaintenance, open, t }: MaintenanceBannerProps) {
  const status = useMaintenance(value => value.status)
  if (!isPausedState(status)) return null
  return (
    <div className={css.banner} role="status">
      <span>{status?.state === 'ready' ? t('maintenance.banner.ready') : t('maintenance.banner.paused')}</span>
      <button type="button" className={css.bannerAction} onClick={open}>{t('maintenance.banner.details')}</button>
    </div>
  )
}
