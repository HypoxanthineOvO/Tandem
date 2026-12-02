/**
 * Unlock and first-setup form. The master password is posted once to the user
 * RPC, never trimmed (leading/trailing spaces are significant) and never put
 * into the UI store. A line break is refused before any request is sent.
 */
import { createElement, useState, type ReactNode } from 'react'
import { useSnapshot, useT, useVault } from './react.ts'
import { Button, Modal, SecretField, Segmented } from './primitives.tsx'
import { IconFile, IconLock, IconShield } from './icons.tsx'
import { errorText } from './labels.ts'

/** A master password is never trimmed; only an empty value or a line break is refused locally. */
function masterPasswordIssue(value: string): 'empty' | 'newline' | undefined {
  if (value.includes('\n') || value.includes('\r')) return 'newline'
  return value === '' ? 'empty' : undefined
}

/** Unlock, rebind, or first-time setup/attach dialog. */
export function UnlockDialog(): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const snapshot = useSnapshot()
  const isBootstrap = snapshot.dialog === 'setup' || snapshot.dialog === 'attach'
  const rebind = snapshot.dialog === 'rebind'
  const [mode, setMode] = useState<'setup' | 'attach'>(snapshot.dialog === 'attach' ? 'attach' : 'setup')
  const isCreate = isBootstrap && mode === 'setup'
  const isAttach = isBootstrap && mode === 'attach'
  const [master, setMaster] = useState('')
  const status = snapshot.status
  const backend = status?.backend
  const pathLocked = backend !== undefined && status?.capabilities?.customDatabasePath !== true
  const [database, setDatabase] = useState(backend?.database ?? '')
  const [keyFile, setKeyFile] = useState(backend?.keyFile ?? '')
  const [vaultId, setVaultId] = useState(backend?.vaultId ?? '')
  const [vaultIdTouched, setVaultIdTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const submit = (): void => {
    const issue = masterPasswordIssue(master)
    if (issue === 'newline') { setError(t.t('unlockNewline')); return }
    if (issue === 'empty') { setError(t.t('unlockEmpty')); return }
    const trimmedDatabase = database.trim()
    if (isBootstrap && trimmedDatabase === '') { setError(t.t('setupDatabaseMissing')); return }
    setBusy(true)
    const trimmedKeyFile = keyFile.trim()
    const trimmedVaultId = vaultId.trim()
    const run = isBootstrap
      ? controller.setup({
          ...(pathLocked
            ? { database: backend!.database, vaultId: backend!.vaultId }
            : {
                path: trimmedDatabase,
                ...(isAttach && trimmedVaultId !== '' ? { vaultId: trimmedVaultId } : {}),
              }),
          masterPassword: master,
          keyFile: trimmedKeyFile === '' ? null : trimmedKeyFile,
          create: isCreate,
        })
      : rebind ? controller.rebindMaster(master) : controller.unlock(master)
    void run.then(ok => {
      setBusy(false)
      if (!ok) setError(t.t('unlockFailed', { code: errorText(t, controller.getSnapshot().notice?.key ?? controller.getSnapshot().status?.status ?? 'UNKNOWN') }))
      else setMaster('')
    })
  }

  const submitLabel = busy
    ? t.t('unlockBusy')
    : isCreate ? t.t('setupSubmit')
      : isAttach ? t.t('attachSubmit')
        : rebind ? t.t('rebindTitle') : t.t('unlockSubmit')

  const footer = createElement('span', { style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%' } },
    createElement('span', { className: 'sv-hint' }, 'keepassxc-cli'),
    createElement('span', { className: 'sv-grow' }),
    createElement(Button, { onClick: () => controller.closeDialog() }, t.t('editorCancel')),
    createElement(Button, { tone: 'primary', onClick: submit, disabled: busy }, submitLabel))

  const title = isCreate ? t.t('setupTitle')
    : isAttach ? t.t('attachTitle')
      : rebind ? t.t('rebindTitle') : t.t('unlockTitle')

  return createElement(Modal, {
    title,
    icon: createElement(IconLock, { size: 15 }),
    narrow: true, onClose: () => controller.closeDialog(), footer,
  },
  isBootstrap && !pathLocked
    ? createElement(Segmented<'setup' | 'attach'>, {
        value: mode,
        onChange: next => { setMode(next); setError(undefined) },
        options: [
          { value: 'setup', label: t.t('setupModeCreate') },
          { value: 'attach', label: t.t('setupModeAttach') },
        ],
      })
    : null,
  isBootstrap
    ? createElement('label', { className: 'sv-field' }, t.t('unlockDatabase'),
      createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        createElement(IconFile, { size: 13 }),
        createElement('input', {
          className: 'sv-input', value: database, spellCheck: false, readOnly: pathLocked,
          placeholder: pathLocked ? undefined : t.t('setupDatabasePlaceholder'),
          onChange: (event: { target: { value: string } }) => {
            const next = event.target.value
            setDatabase(next)
            if (!vaultIdTouched && backend?.database !== undefined && next !== backend.database) setVaultId('')
            setError(undefined)
          },
        })))
    : null,
  isAttach && !pathLocked
    ? createElement('label', { className: 'sv-field' }, t.t('setupVaultId'),
      createElement('input', {
        className: 'sv-input', value: vaultId, spellCheck: false, placeholder: t.t('setupVaultIdPlaceholder'),
        onChange: (event: { target: { value: string } }) => { setVaultId(event.target.value); setVaultIdTouched(true); setError(undefined) },
      }))
    : null,
  createElement('label', { className: 'sv-field' }, t.t('unlockMaster'),
    createElement(SecretField, { value: master, onChange: value => { setMaster(value); setError(undefined) } })),
  createElement('label', { className: 'sv-field' }, t.t('unlockKeyFile'),
    createElement('input', {
      className: 'sv-input', value: keyFile, readOnly: pathLocked || !isBootstrap, placeholder: t.t('unlockNone'), spellCheck: false,
      onChange: (event: { target: { value: string } }) => { setKeyFile(event.target.value); setError(undefined) },
    })),
  error === undefined ? null : createElement('div', { className: 'sv-error', role: 'alert' }, error),
  createElement('div', { className: 'sv-safe' }, createElement(IconShield, { size: 15 }),
    createElement('span', null, t.t('unlockMasterHint'))))
}
