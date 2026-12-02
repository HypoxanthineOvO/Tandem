/**
 * Settings › Vault (spec 04-modules §9, IB-4/IB-5/IB-6): the entry table in three
 * kinds (accounts, keys and tokens, other untyped entries), first setup, the four abnormal vault states (no
 * vault, unbound, locked, recovery), the local/private API address switch
 * (VLT-108), and the advanced group. Shares the sidebar panel's controller, so
 * both surfaces show one readback. Dialogs opened here render here
 * (`dialogOwner: 'settings'`).
 */
import { createElement as h, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  Button, ConfirmPopover, Disclosure, EmptyState, ErrorState, Input, Skeleton, SkeletonGate, StatusBadge, Switch, Tabs,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { UserEntryMetadata } from '../contract/index.ts'
import { useSnapshot, useT, useVault } from './react.ts'
import { vaultState } from './rpc.ts'
import { TypedEntryEditor } from './typed-editor.tsx'
import { UnlockDialog } from './unlock.tsx'
import { entryIdentity, entryKind, entryMatches, type EntryKind } from './labels.ts'

type Kind = EntryKind

/** Short, human error sentences for the private-origin switch (VLT-108). */
const PRIVATE_ORIGIN_ERRORS: Readonly<Record<string, string>> = {
  USER_CHANNEL_REQUIRED: 'settingsPrivateErrorChannel',
  INVALID_REQUEST: 'settingsPrivateErrorInvalid',
  TARGET_NOT_ALLOWED: 'settingsPrivateErrorTarget',
  REVISION_CONFLICT: 'settingsPrivateErrorConflict',
}

function dateText(iso: string | undefined, locale: string): string {
  if (iso === undefined) return ''
  const value = Date.parse(iso)
  if (!Number.isFinite(value)) return ''
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(value)
}

/**
 * Render the Vault settings page.
 * @returns the page content.
 */
export function VaultSettingsPage(): ReactNode {
  const t = useT()
  const { controller, observeHealth } = useVault()
  const snapshot = useSnapshot()
  const tabsId = useId()
  const [kind, setKind] = useState<Kind>('account')
  const [query, setQuery] = useState('')
  const [advanced, setAdvanced] = useState(false)

  // Follow live hostState when available (daemon polls only while subscribed);
  // when mounted standalone or before optional hostStateStore is available, lightly probe status/revision while open.
  useEffect(() => {
    const dispose = observeHealth?.()
    if (dispose === undefined) {
      controller.ensureLoaded()
      const timer = setInterval(() => { void controller.checkExternalChange() }, 4000)
      return () => { clearInterval(timer) }
    }
    // A Host without a live vault status frame (plugin not serving, older Host) gets one direct read,
    // so the page settles on a state or an error instead of a lasting skeleton.
    const fallback = setTimeout(() => { controller.ensureLoaded() }, 3000)
    return () => { clearTimeout(fallback); dispose() }
  }, [observeHealth, controller])

  const state = vaultState(snapshot.status)
  const loading = snapshot.phase === 'idle' || (snapshot.phase === 'loading' && snapshot.status === undefined)
  const open = (dialog: 'setup' | 'attach' | 'unlock' | 'rebind' | 'editor', entryId?: string) => {
    const show = () => controller.openDialog(dialog, { owner: 'settings', ...(entryId === undefined ? {} : { entryId }) })
    // The live health frame omits the configured backend and revisions; fetch full status only when needed.
    if ((dialog === 'setup' || dialog === 'attach' || dialog === 'rebind') && snapshot.status?.backend === undefined && snapshot.status?.revisions === undefined) {
      void controller.readStatus().then(show)
    } else show()
  }

  const entries = snapshot.entries
  const counts = { account: 0, api: 0, generic: 0 }
  for (const entry of entries) counts[entryKind(entry)]++
  const needle = query.trim().toLowerCase()
  const rows = entries.filter(entry => entryKind(entry) === kind && entryMatches(entry, needle))

  const errorLabels = { details: t.t('settingsDetails'), copy: t.t('settingsCopy'), copied: t.t('settingsCopied') }
  const stateBlock = (): ReactNode => {
    if (snapshot.phase === 'error') {
      return h(ErrorState, { message: t.t('settingsLoadError'), details: snapshot.errorCode, actions: [{ label: t.t('settingsRetry'), onClick: () => { void controller.refresh() } }], labels: errorLabels })
    }
    if (state === 'notConfigured') {
      const canAttach = snapshot.status?.capabilities?.attachExisting ?? (snapshot.status?.backend === undefined)
      return h('div', { className: 'sv-settings-state' },
        h('p', null, t.t('settingsNoVault')),
        h('span', { className: 'sv-settings-actions' },
          h(Button, { variant: 'primary', onClick: () => open('setup') }, t.t('settingsCreateVault')),
          canAttach ? h(Button, { variant: 'outline', onClick: () => open('attach') }, t.t('settingsAttachVault')) : null))
    }
    if (state === 'unbound') {
      return h('div', { className: 'sv-settings-state' },
        h(StatusBadge, { state: 'warning', label: t.t('settingsUnboundBadge') }),
        h('p', null, t.t('vaultUnbound')),
        h(Button, { variant: 'primary', onClick: () => open('rebind') }, t.t('settingsBind')))
    }
    if (state === 'locked') {
      return h('div', { className: 'sv-settings-state' },
        h(StatusBadge, { state: 'locked', label: t.t('settingsLockedBadge') }),
        h('p', null, t.t('settingsLockedText')),
        h(Button, { variant: 'primary', onClick: () => open('unlock') }, t.t('settingsUnlock')))
    }
    if (state === 'recovering') {
      return h('div', { className: 'sv-settings-state' },
        h(StatusBadge, { state: 'failed', label: t.t('settingsRecoveryBadge') }),
        h('p', null, t.t('vaultRecoveryRequired')),
        h('p', { className: 'sv-settings-hint' }, t.t('settingsRecoveryGuide')),
        // TODO(VLT-107, 0.2.12): wire the recovery RPC when it lands (IB-6); the button keeps its place.
        h('span', { className: 'sv-settings-actions' },
          h(Button, { variant: 'outline', disabled: true }, t.t('settingsStartRecovery')),
          h('span', { className: 'sv-settings-hint' }, t.t('settingsRecoveryPending'))))
    }
    if (state === 'error') {
      return h(ErrorState, { message: t.t('settingsLoadError'), details: snapshot.status?.status ?? snapshot.status?.reason, actions: [{ label: t.t('settingsRetry'), onClick: () => { void controller.refresh() } }], labels: errorLabels })
    }
    return null
  }

  const selected = snapshot.editorEntry ?? snapshot.entries.find(entry => entry.entryId === snapshot.editorEntryId)
  const dialogs = snapshot.dialogOwner !== 'settings' ? null
    : snapshot.dialog === 'editor'
      ? h(TypedEntryEditor, { key: snapshot.editorEntryId ?? 'new', entry: selected, revision: snapshot.vaultRevision, initialName: snapshot.editorAlias, defaultKind: kind === 'account' ? 'account' : 'api' })
      : snapshot.dialog === 'unlock' || snapshot.dialog === 'setup' || snapshot.dialog === 'attach' || snapshot.dialog === 'rebind' ? h(UnlockDialog, { key: snapshot.dialog }) : null

  const ready = state === 'ready'
  return h('div', { className: 'sv-settings', 'data-secret-vault': '' },
    snapshot.notice === undefined ? null : h('p', { className: snapshot.notice.kind === 'error' ? 'sv-settings-error' : 'sv-settings-notice', role: 'status' }, t.t(snapshot.notice.key, snapshot.notice.params)),
    h(SkeletonGate, { loading, skeleton: h('div', { className: 'sv-settings-skeleton' }, [0, 1, 2].map(i => h(Skeleton, { key: i, shape: 'block', height: 44 }))), slowLabel: '', busyLabel: '' },
      ready
        ? h('div', { className: 'sv-settings-body' },
          h('div', { className: 'sv-settings-toolbar' },
            h(Tabs<Kind>, { id: tabsId, label: t.t('settingsKinds'), value: kind, onChange: setKind, items: [
              { value: 'account', label: `${t.t('settingsAccounts')} ${counts.account}` },
              { value: 'api', label: `${t.t('settingsAiKeys')} ${counts.api}` },
              ...(counts.generic > 0 || kind === 'generic' ? [{ value: 'generic' as const, label: `${t.t('settingsOther')} ${counts.generic}` }] : []),
            ] }),
            h('span', { className: 'sv-settings-actions' },
              h(Input, { type: 'search', 'aria-label': t.t('settingsSearch'), placeholder: t.t('settingsSearch'), value: query, onChange: (event: { target: { value: string } }) => setQuery(event.target.value) }),
              h(Button, { variant: 'primary', onClick: () => open('editor') }, t.t('settingsAdd')))),
          Object.keys(snapshot.collectionErrors).includes('entries')
            ? h(ErrorState, { layout: 'inline', message: t.t('settingsEntriesError'), details: snapshot.collectionErrors.entries, labels: errorLabels })
            : rows.length === 0
              ? h(EmptyState, needle
                ? { message: t.t('settingsNoMatch', { query }), action: { label: t.t('settingsClearSearch'), onClick: () => setQuery('') } }
                : { message: t.t(kind === 'account' ? 'settingsEmptyAccounts' : kind === 'api' ? 'settingsEmptyKeys' : 'settingsEmptyOther') })
              : h('div', { className: 'sv-settings-table', role: 'table' },
                h('div', { className: 'sv-settings-head', role: 'row' },
                  [t.t('settingsColName'), t.t(kind === 'account' ? 'settingsColSite' : 'settingsColBaseUrl'), t.t(kind === 'account' ? 'settingsColUser' : 'settingsColKeys'), kind === 'api' ? t.t('settingsColPrivateOrUpdated') : t.t('settingsColUpdated'), '']
                    .map((label, i) => h('span', { key: i, role: 'columnheader' }, label))),
                rows.map(entry => h(EntryRow, { key: entry.entryId, entry, kind, onOpen: () => open('editor', entry.entryId) }))),
        )
        : stateBlock()),
    ready
      ? h(Disclosure, { open: advanced, onOpenChange: setAdvanced, label: t.t('settingsAdvanced'), className: 'sv-settings-advanced' },
        h('div', { className: 'sv-settings-advanced-body' },
          h('div', { className: 'sv-settings-adv-row' }, h('span', null, t.t('settingsLockText')), h(Button, { variant: 'outline', size: 'sm', onClick: () => { void controller.lock() } }, t.t('settingsLock'))),
          h('div', { className: 'sv-settings-adv-row' }, h('span', null, t.t('rebindTitle')), h(Button, { variant: 'outline', size: 'sm', onClick: () => open('rebind') }, t.t('settingsBind'))),
          h('div', { className: 'sv-settings-adv-row' }, h('span', null, t.t('settingsAuditText', { count: snapshot.audit.length })), h(Button, { variant: 'ghost', size: 'sm', onClick: () => controller.setView('records') }, t.t('settingsAuditOpen')))))
      : null,
    dialogs)
}

function EntryRow({ entry, kind, onOpen }: { entry: UserEntryMetadata; kind: Kind; onOpen: () => void }): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const deleteRef = useRef<HTMLButtonElement>(null)
  const typed = entry.typed
  const { site, username, baseUrl } = entryIdentity(entry)
  const second = site || baseUrl || ''
  const keyCount = typed?.kind === 'api' ? t.t('settingsKeyCount', { count: typed.keys.length }) : undefined
  const third = [username, keyCount].filter(Boolean).join(' · ')
  const updated = typed?.updatedAt
  const displayName = entry.publicName || entry.alias
  return h('div', { className: 'sv-settings-row', role: 'row', 'data-entry': entry.entryId },
    h('span', { className: 'sv-settings-namecell' },
      h('button', { type: 'button', className: 'sv-settings-name', onClick: onOpen }, displayName),
      entry.alias && entry.alias !== displayName ? h('span', { className: 'sv-alias sv-mono', 'data-alias': entry.alias, title: entry.alias }, entry.alias) : null),
    h('span', { className: 'sv-settings-cell' }, second),
    h('span', { className: 'sv-settings-cell' }, third),
    kind === 'api' && typed?.kind === 'api' && typed.baseUrl
      ? h('span', { className: 'sv-settings-private' },
        h(Switch, { checked: typed.allowPrivateOrigin, disabled: busy, label: t.t('settingsPrivateLabel', { name: entry.publicName || entry.alias }), onChange: (allow: boolean) => {
          setBusy(true); setError(undefined)
          void controller.setPrivateOrigin(typed, allow).then((code) => { setBusy(false); if (code !== 'ok') setError(code) })
        } }),
        error === undefined ? null : h('span', { className: 'sv-settings-error', role: 'alert' }, t.t(PRIVATE_ORIGIN_ERRORS[error] ?? 'settingsPrivateErrorOther')))
      : h('span', { className: 'sv-settings-cell sv-settings-meta' }, dateText(updated, t.locale)),
    h('span', { className: 'sv-settings-row-actions' },
      h(Button, { ref: deleteRef, variant: 'danger', size: 'sm', disabled: busy, onClick: () => setConfirming(true) }, t.t('settingsDelete'))),
    h(ConfirmPopover, {
      open: confirming, anchorRef: deleteRef, busy,
      labels: { question: t.t('settingsDeleteQuestion', { name: displayName }), impact: t.t('settingsDeleteImpact'), confirm: t.t('settingsDelete'), cancel: t.t('editorCancel'), dragHandle: t.t('settingsDragHandle') },
      onCancel: () => setConfirming(false),
      onConfirm: () => {
        setBusy(true)
        void controller.deleteTypedEntry(entry.entryId, typed?.revision ?? entry.revision).then((result) => {
          setBusy(false); setConfirming(false)
          if (result === 'conflict') controller.notify('settingsDeleteConflict', 'info')
          else if (result !== 'deleted') controller.notify(`error${result}`, 'error')
        })
      },
    }))
}
