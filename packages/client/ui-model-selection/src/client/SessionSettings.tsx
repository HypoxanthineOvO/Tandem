/**
 * Session settings: the three route switches plus the
 * provider-lock sub-choice, opened from the conversation header utility controls.
 * Every value, lock row and disabled reason is the Host readback shared with
 * the model pickers (RouteControl); writes go through CAS + readback.
 * Desktop shows a 480px dialog; phones a bottom sheet.
 */
import { useEffect, useState } from 'react'
import type { ConversationLock } from '@deepseek-ai/dsh-api-session-controller/types'
import {
  BottomSheet, DetailsBlock, Disclosure, IconLockOutlineRegular, IconSettingsOutlineRegular, Modal, SegmentedControl, Switch,
  useIsPhoneLayout,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RouteControlNotice, RouteControlState } from './route-control.ts'
import type { SessionSettingsInjected } from './slots.ts'
import css from './SessionSettings.module.css'

type Translate = PropsLocale<'model'>['t']

/** Props of the header entry. */
export type SessionSettingsProps = PropsRuntime<'conversation.session.header.utilities'> & InjectFace<SessionSettingsInjected> & PropsLocale<'model'>

function lockOn(state: RouteControlState, axis: ConversationLock['axis']): ConversationLock | undefined {
  return state.constraints?.locks.find(lock => lock.axis === axis)
}

/** Exported for the spec: structured notice → localized sentence and raw details. */
export function noticeText(notice: RouteControlNotice, t: Translate): { tone: 'accent' | 'warn' | 'error'; text: string; details?: string } {
  switch (notice.kind) {
    case 'applied': return { tone: 'accent', text: t('settings.applied') }
    case 'conflict': return { tone: 'warn', text: t('settings.conflict') }
    case 'choice-required': return { tone: 'warn', text: t('settings.choiceRequired') }
    case 'route-locked': return {
      tone: 'warn',
      // The lock's owner decides the sentence: an ancestor's lock is "inherited", this Session's own is "locked here".
      text: `${notice.lock.axis === 'provider' ? t('error.lockedProvider') : t('error.lockedModel')} · ${
        notice.lock.reasonCode === 'inherited' ? t('settings.inherited') : t('error.routeLocked')}`,
      details: [notice.code, notice.message, `axis: ${notice.lock.axis}`, `reasonCode: ${notice.lock.reasonCode}`].filter(Boolean).join('\n'),
    }
    case 'unconfirmed': return { tone: 'warn', text: t('settings.unconfirmed'), details: [notice.code, notice.message].filter(Boolean).join('\n') }
    case 'read-failed': return { tone: 'error', text: t('settings.readFailed'), details: notice.message }
    case 'failed': return { tone: 'error', text: t('settings.failed'), details: [notice.code, notice.message].filter(Boolean).join('\n') }
  }
}

/**
 * Header entry and its settings surface.
 * @param props - route-control readback, write callbacks, and the model locale seat.
 * @returns the entry button and, while open, the settings dialog or sheet.
 */
export function SessionSettings({
  sessionId, useAccess, useRoute, useSettingsRequest, refresh, setConstraints, clearNotice, openSettings, t,
}: SessionSettingsProps) {
  const state = useRoute(value => value)
  const canRead = useAccess('session/getConversationConstraints')
  const canEdit = useAccess('session/setConversationConstraints')
  const phone = useIsPhoneLayout()
  const [open, setOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  // An inherited-lock link elsewhere asked for this Session's settings; open once per request.
  const request = useSettingsRequest(value => value)
  const [handledSeq, setHandledSeq] = useState(0)
  if (request !== null && request.sessionId === sessionId && request.seq > handledSeq) {
    setHandledSeq(request.seq)
    setOpen(true)
  }
  // A provider lock enabled without its sub-choice is held locally until the user chooses (no default).
  const [pendingProviderLock, setPendingProviderLock] = useState(false)
  useEffect(() => { if (open && canRead) { clearNotice(); void refresh() } }, [open, canRead, refresh, clearNotice])
  const local = state.constraints?.local
  const providerLock = lockOn(state, 'provider')
  const modelLock = lockOn(state, 'model')
  const summaryLock = lockOn(state, 'summaryModel')
  const providerInherited = providerLock?.reasonCode === 'inherited'
  const modelInherited = modelLock?.reasonCode === 'inherited'
  const summaryInherited = summaryLock?.reasonCode === 'inherited'
  const providerOn = providerInherited || local?.lockProvider === true || pendingProviderLock
  const choice = local?.allowModelChangeWithinProvider
  const busy = state.writing || state.constraints === null || !canEdit
  if (!canRead) return null

  const toggleProvider = (next: boolean): void => {
    if (next) {
      if (choice === undefined) { setPendingProviderLock(true); return }
      void setConstraints({ lockProvider: true, allowModelChangeWithinProvider: choice })
      return
    }
    setPendingProviderLock(false)
    void setConstraints({ lockProvider: false })
  }
  const chooseWithinProvider = (value: 'allow' | 'deny'): void => {
    const allow = value === 'allow'
    if (pendingProviderLock || local?.lockProvider !== true) {
      setPendingProviderLock(false)
      void setConstraints({ lockProvider: true, allowModelChangeWithinProvider: allow })
      return
    }
    void setConstraints({ allowModelChangeWithinProvider: allow })
  }

  // Each row links to the ancestor that owns its own lock (rows can inherit from different ancestors).
  const inheritedNote = (lock: ConversationLock | undefined) => lock?.reasonCode === 'inherited' && (
    <p className={css.note}>
      {t('settings.inherited')}
      {lock.inheritedFromSessionId !== undefined && (
        <>
          {' · '}
          <button type="button" className={css.link} onClick={() => { setOpen(false); openSettings(lock.inheritedFromSessionId as string) }}>
            {t('settings.openParent')}
          </button>
        </>
      )}
    </p>
  )

  const notice = state.notice === null ? null : noticeText(state.notice, t)
  const body = (
    <div className={css.body} aria-busy={busy}>
      {state.status === 'error' && state.constraints === null && <p className={css.notice} data-tone="error" role="alert">{t('settings.loadFailed')}</p>}
      <div className={css.row}>
        <div className={css.copy}>
          <span className={css.title}>{t('settings.lockProvider')}{providerOn && <IconLockOutlineRegular size={12} className={css.lockGlyph} />}</span>
          {inheritedNote(providerLock)}
        </div>
        <Switch
          label={t('settings.lockProvider')}
          checked={providerOn}
          disabled={busy || providerInherited}
          onChange={toggleProvider}
        />
      </div>
      <div className={css.subRow} data-disabled={!providerOn || undefined}>
        <span className={css.subTitle}>{t('settings.withinProvider')}</span>
        <SegmentedControl<'allow' | 'deny'>
          id="session-settings-within-provider"
          label={t('settings.withinProvider')}
          value={choice === undefined ? ('' as 'allow') : choice ? 'allow' : 'deny'}
          options={[{ value: 'allow', label: t('settings.allow') }, { value: 'deny', label: t('settings.deny') }]}
          disabled={busy || !providerOn || providerInherited}
          onChange={chooseWithinProvider}
        />
        {pendingProviderLock && <p className={css.note} data-tone="warn">{t('settings.choiceRequired')}</p>}
      </div>
      <div className={css.row}>
        <div className={css.copy}>
          <span className={css.title}>{t('settings.lockModel')}{modelLock !== undefined && <IconLockOutlineRegular size={12} className={css.lockGlyph} />}</span>
          {modelLock?.reasonCode === 'impliedByProvider' && <p className={css.note}>{t('settings.impliedByProvider')}</p>}
          {inheritedNote(modelLock)}
        </div>
        <Switch
          label={t('settings.lockModel')}
          checked={modelLock !== undefined || local?.lockModel === true}
          disabled={busy || modelInherited || modelLock?.reasonCode === 'impliedByProvider'}
          onChange={(next) => { void setConstraints({ lockModel: next }) }}
        />
      </div>
      <div className={css.row}>
        <div className={css.copy}>
          <span className={css.title}>{t('settings.lockSummary')}</span>
          {inheritedNote(summaryLock)}
        </div>
        {/* Inverse semantics: on = allowDifferentSummaryModel false (spec §2.5, G-7). */}
        <Switch
          label={t('settings.lockSummary')}
          checked={summaryLock !== undefined || local?.allowDifferentSummaryModel === false}
          disabled={busy || summaryInherited}
          onChange={(next) => { void setConstraints({ allowDifferentSummaryModel: !next }) }}
        />
      </div>
      {notice !== null && <p className={css.notice} data-tone={notice.tone} role="status">{notice.text}</p>}
      {notice?.details !== undefined && notice.details !== '' && (
        <Disclosure open={detailsOpen} onOpenChange={setDetailsOpen} label={t('settings.details')}>
          <DetailsBlock text={notice.details} copyLabel={t('settings.copy')} copiedLabel={t('settings.copied')} />
        </Disclosure>
      )}
    </div>
  )

  return (
    <>
      <button type="button" className={css.entry} onClick={() => { setOpen(true) }}>
        <IconSettingsOutlineRegular size={14} />
        <span>{t('settings.entry')}</span>
      </button>
      {phone
        ? (
          <BottomSheet open={open} onClose={() => { setOpen(false) }} title={t('settings.title')} showTitle labels={{ dragHandle: t('settings.dragHandle'), cancel: t('settings.close') }}>
            {body}
          </BottomSheet>
        )
        : (
          <Modal open={open} onClose={() => { setOpen(false) }} title={t('settings.title')} closeLabel={t('settings.close')} className={css.dialog!}>
            {body}
          </Modal>
        )}
    </>
  )
}
