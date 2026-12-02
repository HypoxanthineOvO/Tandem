/** Stage user-entered values outside the chat draft and render their opaque references. */
import { createElement as h, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Popover } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconLock } from './icons.tsx'
import { Button, SecretField } from './primitives.tsx'
import { useT, VaultProvider, type VaultEnvironment } from './react.ts'
import { VaultRpcError, type VaultClient } from './rpc.ts'

interface InsertionSpan { start: number; end: number; draftRev: number }
interface InsertionActions {
  captureInsertion(): InsertionSpan
  insertText(text: string, span: InsertionSpan): boolean
}
interface InputSnapshot { draft: string; phase: string }
interface SessionStatusLookup {
  get(sessionId: string): { pendingInteraction?: unknown } | undefined
}
const noInteraction = () => false

interface SecretToolbarProps {
  sessionId: string
  inputActions: InsertionActions
  useInput: <T>(select: (input: InputSnapshot) => T) => T
  useSessionStatus?: (select: (state: SessionStatusLookup) => boolean) => boolean
  environment: VaultEnvironment
  stageSecret: VaultClient['stageSecret']
}

/** Insert a reference at the selection, preserving neighboring words and retrying once on a stale revision. */
export function insertVaultToken(actions: InsertionActions, draft: () => string, token: string, span = actions.captureInsertion()): boolean {
  const insert = (target: InsertionSpan) => {
    const text = draft()
    const before = /\S/.test(text.charAt(target.start - 1)) ? ' ' : ''
    const after = /\S/.test(text.charAt(target.end)) ? ' ' : ''
    return actions.insertText(before + token + after, target)
  }
  return insert(span) || insert(actions.captureInsertion())
}

/** The toolbar belongs to one session so a switched composer cannot inherit its draft secret. */
export function SecretToolbar(props: SecretToolbarProps): ReactNode {
  const blocked = (props.useSessionStatus ?? noInteraction)(state => state.get(props.sessionId)?.pendingInteraction !== undefined)
  return h(VaultProvider, { environment: props.environment }, h(SecretInput, { ...props, blocked, key: props.sessionId }))
}

function SecretInput({ sessionId, inputActions, useInput, stageSecret, blocked }: SecretToolbarProps & { blocked: boolean }): ReactNode {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [persist, setPersist] = useState(true)
  const [pendingToken, setPendingToken] = useState('')
  const [error, setError] = useState<string>()
  const anchor = useRef<HTMLButtonElement>(null)
  const request = useRef<AbortController>(undefined)
  const [busy, setBusy] = useState(false)
  const draft = useInput(input => open || busy ? input.draft : '')
  const phase = useInput(input => input.phase)
  const draftRef = useRef(draft)
  draftRef.current = draft
  useEffect(() => () => { request.current?.abort() }, [])
  useEffect(() => {
    if (blocked) {
      setOpen(false)
      setValue('')
    }
  }, [blocked])

  const close = () => {
    if (request.current) return
    setOpen(false)
    setValue('')
    setError(undefined)
    anchor.current?.focus()
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (request.current || (!value && !pendingToken)) return
    if (pendingToken) {
      if (insertVaultToken(inputActions, () => draftRef.current, pendingToken)) {
        setPendingToken('')
        setOpen(false)
      }
      return
    }
    const span = inputActions.captureInsertion()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError(undefined)
    const input = { value, persist, sessionId }
    setValue('')
    try {
      const staged = await stageSecret(input, controller.signal)
      if (controller.signal.aborted) return
      const token = `{{vault-input:${staged.secretId}}}`
      if (insertVaultToken(inputActions, () => draftRef.current, token, span)) setOpen(false)
      else setPendingToken(token)
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof VaultRpcError ? failure.code : 'UNKNOWN')
    } finally {
      input.value = ''
      request.current = undefined
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return h('span', { 'data-secret-vault': '', className: 'sv-inline' },
    h('button', {
      ref: anchor, type: 'button', className: 'sv-composer-trigger', 'aria-haspopup': 'dialog', 'aria-expanded': open,
      disabled: blocked || phase === 'adjudicating' || phase === 'submitting',
      onMouseDown: (event: { preventDefault(): void }) => { if (!open) event.preventDefault() },
      onClick: () => { if (open) close(); else { if (!pendingToken) setPersist(true); setOpen(true) } },
    }, h(IconLock, { size: 14 }), t.t('secretInput')),
    h(Popover, { open: open && !blocked, anchorRef: anchor, onClose: close, side: 'top', label: t.t('secretInput'), className: 'sv-composer-popover' },
      h('form', {
        'data-secret-vault': '', className: 'sv-secret-input-form', onSubmit: (event: FormEvent) => { void submit(event) },
        onKeyDown: (event: React.KeyboardEvent<HTMLFormElement>) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.target instanceof HTMLTextAreaElement) void submit(event)
        },
      },
      pendingToken ? h('div', { role: 'status' }, h('p', { className: 'sv-hint' }, t.t('secretInsertRetry')), h('code', { className: 'sv-token-fallback' }, pendingToken))
        : h('div', { className: 'sv-typed-fields' },
          h(SecretField, { value, onChange: setValue, label: t.t('secretInputValue'), placeholder: t.t('secretInputValue'), autoFocus: true, readOnly: busy }),
          h('label', { className: 'sv-check-row' }, h('input', { type: 'checkbox', checked: persist, disabled: busy, onChange: (event: React.ChangeEvent<HTMLInputElement>) => setPersist(event.target.checked) }), t.t('secretSaveToVault')),
          h('p', { className: 'sv-hint' }, t.t('secretInputHint'))),
      error ? h('p', { className: 'sv-error', role: 'alert' }, t.t('error' + error)) : null,
      h('div', { className: 'sv-actions' },
        h(Button, { onClick: close, disabled: busy }, t.t('editorCancel')),
        h(Button, { type: 'submit', tone: 'primary', disabled: busy || (!value && !pendingToken) }, t.t('secretInsert'))))))
}

/** Match one opaque reference over its original UTF-16 offsets. */
export const vaultInputRule = {
  id: 'vault-secret-input',
  order: -1,
  match(text: string, from: number) {
    const token = /\{\{vault-input:(sec_[A-Za-z0-9_-]{1,124})\}\}/g
    token.lastIndex = from
    const match = token.exec(text)
    if (match) return { id: 'vault-secret-input', start: match.index, end: token.lastIndex, data: { secretId: match[1]! } } as const
    return undefined
  },
}

export function VaultInputPill({ node, environment }: { node: { data: { secretId: string } }; environment: VaultEnvironment }): ReactNode {
  return h(VaultProvider, { environment }, h(SecretPill, { secretId: node.data.secretId }))
}

function SecretPill({ secretId }: { secretId: string }): ReactNode {
  const t = useT()
  return h('span', { 'data-secret-vault': '', className: 'sv-inline sv-secret-pill' }, h(IconLock, { size: 13 }), t.t('secretInputToken', { id: secretId }))
}
