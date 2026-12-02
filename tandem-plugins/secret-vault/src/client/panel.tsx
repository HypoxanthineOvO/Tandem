/** The “密钥” sidebar tab: header, entries with search and kind filter, records and advanced actions. */
import { createElement, useEffect, useState, type ReactNode } from 'react'
import type { UserEntryMetadata } from '../contract/index.ts'
import { useSnapshot, useT, useVault } from './react.ts'
import { vaultState } from './rpc.ts'
import type { VaultController } from './controller.ts'
import { TypedEntryEditor } from './typed-editor.tsx'
import { UnlockDialog } from './unlock.tsx'
import { RecordsView } from './records.tsx'
import { Button, IconButton, SavedSecretField } from './primitives.tsx'
import {
  IconApi, IconChevron, IconKey, IconList, IconLock, IconPlus, IconRight, IconSearch, IconUser,
} from './icons.tsx'
import { categoryTitle, entryDisplayName, entryIdentity, entryKind, entryMatches, errorText, type EntryKind } from './labels.ts'
import { shortTimeLabel } from './time.ts'
import { redactionNoticeKey, type VaultTranslator } from './text.ts'

const KINDS: readonly EntryKind[] = ['account', 'api', 'generic']

const KIND_ICON: Record<EntryKind, ReactNode> = {
  account: createElement(IconUser, { size: 13 }),
  api: createElement(IconApi, { size: 13 }),
  generic: createElement(IconKey, { size: 13 }),
}

/** Session scope and public session-list feed supplied by Better Sidebar. */
export interface VaultPanelProps {
  readonly visible?: boolean
  readonly scope?: { readonly sessionId?: string }
  readonly ctx?: unknown
}

function usageText(t: VaultTranslator, controller: VaultController, entry: UserEntryMetadata, now: Date): string {
  const use = controller.getSnapshot().lastUse[entry.entryId]
  if (use === undefined) return t.t('neverUsed')
  const who = use.actorKind === 'program'
    ? t.t('programRead', { program: use.sessionId })
    : use.sessionId === 'executor'
      ? t.t('usedSubagent', { name: 'executor' })
      : t.t('usedMainSession')
  return t.t('usedBy', { time: shortTimeLabel(use.time, now), who })
}

function entryMeta(t: VaultTranslator, entry: UserEntryMetadata, now: Date, controller: VaultController): string {
  const { site, username, baseUrl } = entryIdentity(entry)
  return [site || baseUrl, username, usageText(t, controller, entry, now)].filter(Boolean).join(' · ')
}

/** One entry row with per-field expansion, user-initiated reveal and edit. */
function EntryRow({ entry, now }: { readonly entry: UserEntryMetadata; readonly now: Date }): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const [expanded, setExpanded] = useState(false)
  const name = entryDisplayName(entry)
  const fieldRows = entry.fields.map(field =>
    createElement('div', { key: field.fieldId, style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
      createElement('span', { className: 'sv-mono', style: { color: 'var(--dsw-alias-label-tertiary)' } }, field.fieldId),
      createElement('span', { className: 'sv-grow' }),
      createElement(SavedSecretField, { key: entry.revision, fieldRef: field.ref })))

  return createElement('div', { className: 'sv-row top', 'data-entry': entry.entryId },
    createElement('div', { className: 'sv-kicon' }, KIND_ICON[entryKind(entry)]),
    createElement('div', { className: 'sv-main' },
      createElement('button', {
        type: 'button', className: 'sv-expand', onClick: () => setExpanded(value => !value), 'aria-expanded': expanded,
      },
      createElement('span', { className: 'sv-name' }, name),
      expanded ? createElement(IconChevron, { size: 12 }) : createElement(IconRight, { size: 12 })),
      entry.alias && entry.alias !== name ? createElement('div', { className: 'sv-alias sv-mono', 'data-alias': entry.alias }, entry.alias) : null,
      createElement('div', { className: 'sv-meta' }, entryMeta(t, entry, now, controller)),
      expanded ? createElement('div', { style: { marginTop: 6, display: 'grid', gap: 4 } }, fieldRows) : null),
    createElement(Button, { small: true, tone: 'ghost', onClick: () => controller.openDialog('editor', { entryId: entry.entryId }) }, t.t('editorEdit')))
}

/** Health actions for the selected password vault. */
function PanelHeader(): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const { status, mode } = useSnapshot()
  const state = vaultState(status)
  const dialog = state === 'notConfigured' ? 'setup' : state === 'unbound' || status?.status === 'KEYRING_UNAVAILABLE' ? 'rebind' : state === 'locked' ? 'unlock' : undefined
  return createElement('div', { className: 'sv-head' },
    createElement('span', { className: 'sv-head-title' }, t.t('panelTitle')),
    mode === 'demo' ? createElement('span', { className: 'sv-demo' }, t.t('demoData')) : null,
    createElement('span', { className: 'sv-grow' }),
    createElement(Button, { small: true, tone: 'ghost', onClick: () => { void controller.load() } }, t.t('vaultRefresh')),
    dialog === undefined ? null : createElement(Button, { small: true, tone: 'primary', onClick: () => controller.openDialog(dialog) }, t.t(`${dialog}Title`)),
    state === 'ready' ? createElement(IconButton, { label: t.t('vaultLockAction'), onClick: () => { void controller.lock() } }, createElement(IconLock, { size: 15 })) : null,
    state === 'ready' ? createElement(IconButton, { label: t.t('addEntry'), onClick: () => controller.openDialog('editor') }, createElement(IconPlus, { size: 15 })) : null)
}

/** Entries section with search, kind chips and grouped rows. */
function EntriesSection({ now }: { readonly now: Date }): ReactNode {
  const t = useT()
  const snapshot = useSnapshot()
  const [search, setSearch] = useState('')
  const [kind, setKind] = useState<'all' | EntryKind>('all')
  const entries = snapshot.entries
  const needle = search.trim().toLowerCase()
  const filtered = entries.filter(entry => (kind === 'all' || entryKind(entry) === kind) && entryMatches(entry, needle))
  const groups = KINDS
    .map(value => ({ kind: value, items: filtered.filter(entry => entryKind(entry) === value) }))
    .filter(group => group.items.length > 0)
  const content = entries.length === 0
    ? createElement('div', { className: 'sv-row' }, createElement('span', { className: 'sv-hint' }, t.t('noEntries')))
    : filtered.length === 0
      ? createElement('div', { className: 'sv-row' }, createElement('span', { className: 'sv-hint' }, t.t('noMatches')))
      : groups.map(group => createElement('div', { key: group.kind },
        createElement('div', { className: 'sv-cat' }, KIND_ICON[group.kind], categoryTitle(t, group.kind)),
        group.items.map(entry => createElement(EntryRow, { key: entry.entryId, entry, now }))))
  return createElement('div', { className: 'sv-sec' },
    createElement('div', { className: 'sv-sech' }, t.t('entriesHeading'), createElement('span', { className: 'sv-count' }, String(entries.length))),
    createElement('div', { className: 'sv-search' },
      createElement(IconSearch, { size: 13 }),
      createElement('input', {
        value: search, placeholder: t.t('searchPlaceholder'), 'aria-label': t.t('searchPlaceholder'),
        onChange: (event: { target: { value: string } }) => setSearch(event.target.value),
      })),
    createElement('div', { className: 'sv-chips' },
      createElement('button', { type: 'button', className: `sv-chipbtn${kind === 'all' ? ' on' : ''}`, onClick: () => setKind('all') },
        t.t('allCategories', { count: entries.length })),
      KINDS.filter(value => value !== 'generic' || entries.some(entry => entryKind(entry) === 'generic')).map(value => createElement('button', {
        key: value, type: 'button', className: `sv-chipbtn${kind === value ? ' on' : ''}`, onClick: () => setKind(value),
      }, `${categoryTitle(t, value)} ${entries.filter(entry => entryKind(entry) === value).length}`))),
    createElement('div', { className: 'sv-card' },
      snapshot.phase === 'loading' && entries.length === 0
        ? createElement('div', { className: 'sv-row' }, createElement('span', { className: 'sv-hint' }, t.t('loading')))
        : snapshot.phase === 'error'
          ? createElement('div', { className: 'sv-row' }, createElement('span', { className: 'sv-error' }, errorText(t, snapshot.errorCode ?? 'UNKNOWN')))
          : content))
}

/** Audit entry row. */
function RecordsEntry(): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const snapshot = useSnapshot()
  return createElement('div', { className: 'sv-sec' },
    createElement('div', { className: 'sv-card' },
      createElement('div', { className: 'sv-row' },
        createElement(IconList, { size: 14, className: 'sv-muted' }),
        createElement('div', { className: 'sv-main' },
          createElement('div', { className: 'sv-name' }, t.t('recordsEntry')),
          createElement('div', { className: 'sv-meta' }, t.t('recordsSummary', {
            uses: snapshot.audit.length, denials: snapshot.denials.length, changes: 0,
          }))),
        createElement(Button, { small: true, onClick: () => controller.setView('records') }, t.t('recordsHeading')))))
}

/** The complete sidebar panel. */
export function VaultPanel({ visible = true }: VaultPanelProps): ReactNode {
  const t = useT()
  const { controller, observeHealth } = useVault()
  const snapshot = useSnapshot()
  const [now, setNow] = useState(() => new Date())
  const [advanced, setAdvanced] = useState(false)

  useEffect(() => {
    if (!visible) return undefined
    const interval = setInterval(() => { setNow(new Date()) }, 30_000)
    return () => { clearInterval(interval) }
  }, [visible])

  useEffect(() => {
    if (!visible) return
    const dispose = observeHealth?.()
    if (dispose !== undefined) return dispose
    controller.ensureLoaded()
  }, [visible, observeHealth, controller])

  const notice = snapshot.notice
  const body = createElement('div', { className: 'sv-body' },
    notice === undefined ? null : createElement('div', { className: notice.kind === 'error' ? 'sv-error' : 'sv-notice', role: 'status' },
      t.t(notice.key, notice.params)),
    Object.entries(snapshot.collectionErrors).map(([name, code]) => createElement('div', { className: 'sv-error', role: 'alert', key: name }, t.t('collectionUnavailable', { collection: t.t(`collection_${name}`), code: errorText(t, code) }))),
    vaultState(snapshot.status) === 'ready' ? createElement(EntriesSection, { now }) : null,
    createElement('button', { type: 'button', className: 'sv-btn sm', onClick: () => setAdvanced(value => !value), 'aria-expanded': advanced }, t.t('vaultAdvanced')),
    advanced ? createElement('div', { className: 'sv-sec' },
      vaultState(snapshot.status) === 'ready' ? createElement(Button, { small: true, onClick: () => controller.openDialog('rebind') }, t.t('rebindTitle')) : null,
      createElement(RecordsEntry)) : null)
  const selectedEntry = snapshot.editorEntry ?? snapshot.entries.find(row => row.entryId === snapshot.editorEntryId)
  const records = snapshot.view === 'records' ? createElement(RecordsView, { now }) : null
  return createElement('div', { 'data-secret-vault': '', style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    createElement(PanelHeader),
    snapshot.status?.redaction?.ready === false ? createElement('div', {
      className: snapshot.status.redaction.reason === 'PRELOAD_PENDING' ? 'sv-banner soft' : 'sv-banner',
      role: 'alert', 'data-redaction-warning': '', 'data-redaction-reason': snapshot.status.redaction.reason, style: { margin: '8px 10px', flexShrink: 0 },
    },
      t.t(vaultState(snapshot.status) === 'notConfigured' ? 'entriesNotConfigured' : vaultState(snapshot.status) === 'unbound' ? 'vaultUnbound' : snapshot.status.reason === 'RECOVERY_REQUIRED' ? 'vaultRecoveryRequired' : redactionNoticeKey(snapshot.status.redaction.reason)),
      // The status RPC re-runs the host's self-healing preload attempt; the same
      // click also refreshes the banner once that attempt settles.
      snapshot.status.redaction.reason === 'PRELOAD_FAILED' ? createElement(Button, { small: true, onClick: () => { void controller.refresh() } }, t.t('redactionRetry')) : null) : null,
    records,
    createElement('div', { style: { display: records === null ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' } }, body),
    snapshot.dialogOwner !== 'settings' && snapshot.dialog === 'editor'
      ? createElement(TypedEntryEditor, { key: snapshot.editorEntryId ?? 'new', entry: selectedEntry, revision: snapshot.vaultRevision, initialName: snapshot.editorAlias })
      : null,
    snapshot.dialogOwner !== 'settings' && (snapshot.dialog === 'unlock' || snapshot.dialog === 'setup' || snapshot.dialog === 'attach' || snapshot.dialog === 'rebind') ? createElement(UnlockDialog, { key: snapshot.dialog }) : null)
}
