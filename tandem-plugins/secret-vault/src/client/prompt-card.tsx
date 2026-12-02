/** Present Host-owned credential requests in the session composer. */
import { createElement as h, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import {
  PendingSecretPromptSchema, VAULT_PROMPT_KIND, type PendingSecretPrompt, type SecretPromptState,
} from '../contract/user.ts'
import { normalizeSiteInput } from '../contract/site.ts'
import { IconLock } from './icons.tsx'
import { Button, SecretField } from './primitives.tsx'
import { useT, VaultProvider, type VaultEnvironment } from './react.ts'
import { VaultRpcError, type VaultClient } from './rpc.ts'

/** The UI session store retains metadata and an opaque key, while the form owns any plaintext. */
export class PendingVaultPrompt {
  readonly kind = VAULT_PROMPT_KIND
  readonly key: string
  readonly sessionId: string

  constructor(readonly prompt: PendingSecretPrompt) {
    this.key = prompt.promptId
    this.sessionId = prompt.sessionId
  }
}

type Publish = (prompt: PendingVaultPrompt, delegate: () => Promise<void>) => () => void
interface PromptObserver {
  getSnapshot(): { state: string; value?: SecretPromptState }
  subscribe(listener: () => void): () => void
}
export interface PromptStateStore {
  observe(key: { kind: string; scope: string }): PromptObserver
  retry?(key: { kind: string; scope: string }): void
}

interface Lease { count: number; stop: () => void }

/** Share one addressed Host-state subscription across multiple views of the same session. */
export function observeVaultPrompts(publish: Publish, read: VaultClient['readPrompt'], store: () => PromptStateStore | undefined) {
  const leases = new Map<string, Lease>()
  return (sessionId: string): (() => void) => {
    let lease = leases.get(sessionId)
    if (!lease) {
      const observer = store()?.observe({ kind: VAULT_PROMPT_KIND, scope: sessionId })
      let promptId: string | undefined
      let withdraw: (() => void) | undefined
      let request: AbortController | undefined
      const apply = (value?: SecretPromptState) => {
        const parsed = PendingSecretPromptSchema.safeParse(value?.prompt)
        const prompt = parsed.success && parsed.data.sessionId === sessionId ? parsed.data : undefined
        if (prompt?.promptId === promptId) return
        withdraw?.()
        promptId = prompt?.promptId
        // An unmounted view only relinquishes presentation. The Host owns the request until the user answers or the tool stops.
        withdraw = prompt ? publish(new PendingVaultPrompt(prompt), async () => {}) : undefined
      }
      const receive = () => {
        const frame = observer?.getSnapshot()
        if (frame?.state === 'ready' || frame?.state === 'forbidden') {
          request?.abort()
          apply(frame.state === 'ready' ? frame.value : undefined)
        }
      }
      const poll = () => {
        const state = observer?.getSnapshot().state
        if (request || state === 'ready') return
        const controller = new AbortController()
        request = controller
        void read(sessionId, controller.signal).then(value => {
          if (controller.signal.aborted) return
          if (value.prompt !== null && observer?.getSnapshot().state !== 'ready') {
            store()?.retry?.({ kind: VAULT_PROMPT_KIND, scope: sessionId })
          }
          apply(value)
        }, (_unavailable) => { /* Host state or the next fallback read can recover. */ })
          .finally(() => { request = undefined })
      }
      const unsubscribe = observer?.subscribe(receive)
      receive()
      poll()
      const timer = setInterval(poll, 2000)
      lease = { count: 0, stop: () => { clearInterval(timer); request?.abort(); unsubscribe?.(); withdraw?.() } }
      leases.set(sessionId, lease)
    }
    const owned = lease
    owned.count++
    return () => {
      if (--owned.count > 0) return
      leases.delete(sessionId)
      owned.stop()
    }
  }
}

/** Keep the Host lease on the resident composer, which stays mounted during a takeover. */
export function VaultPromptObserver({ sessionId, observe }: { sessionId: string; observe(id: string): () => void }): null {
  useEffect(() => observe(sessionId), [sessionId, observe])
  return null
}

type PromptActions = Pick<VaultClient, 'submitPrompt' | 'cancelPrompt'>

export function VaultPromptComposer({ matched, environment, actions }: { matched: PendingVaultPrompt; environment: VaultEnvironment; actions: PromptActions }): ReactNode {
  return h(VaultProvider, { environment }, h(PromptForm, { key: matched.key, prompt: matched.prompt, actions }))
}

function PromptForm({ prompt, actions }: { prompt: PendingSecretPrompt; actions: PromptActions }): ReactNode {
  const t = useT()
  const [name, setName] = useState(prompt.name)
  const [site, setSite] = useState(prompt.site ?? '')
  const [username, setUsername] = useState(prompt.username ?? '')
  const [description, setDescription] = useState(prompt.description ?? '')
  const [secretValue, setSecretValue] = useState('')
  const [saveToVault, setSaveToVault] = useState(prompt.saveByDefault !== false)
  const [busy, setBusy] = useState(false)
  const [answered, setAnswered] = useState(false)
  const [error, setError] = useState<string>()
  const submitting = useRef(false)

  const answer = async (cancel: boolean) => {
    if (submitting.current || (!cancel && !secretValue)) return
    setError(undefined)
    setBusy(true)
    submitting.current = true
    const cleanSite = normalizeSiteInput(site)
    const cleanUser = username.trim()
    const input = {
      promptId: prompt.promptId, name,
      ...(cleanSite ? { site: cleanSite } : {}),
      ...(cleanUser ? { username: cleanUser } : {}),
      ...(description ? { description } : {}),
      secretValue, saveToVault,
    }
    setSecretValue('')
    try {
      if (cancel) await actions.cancelPrompt(prompt.promptId)
      else await actions.submitPrompt(input)
      setAnswered(true)
    } catch (failure) {
      setError(failure instanceof VaultRpcError ? failure.code : 'UNKNOWN')
    } finally {
      input.secretValue = ''
      submitting.current = false
      setBusy(false)
    }
  }

  if (answered) return null
  const field = (label: string, value: string, change: (next: string) => void, onBlur?: () => void) =>
    h('label', { className: 'sv-field' }, label, h('input', {
      className: 'sv-input', value, onChange: (event: ChangeEvent<HTMLInputElement>) => change(event.target.value), onBlur, autoComplete: 'off', spellCheck: false,
    }))
  const secretLabel = prompt.secretLabel || t.t(prompt.category === 'account' ? 'typedPassword' : 'typedSecret')
  const hasIdentity = prompt.askUsername || Boolean(prompt.site || prompt.username)
  return h('form', {
    className: 'sv-prompt-card', 'data-secret-vault': '', onSubmit: (event: FormEvent) => {
      event.preventDefault()
      event.stopPropagation()
      void answer(false)
    },
  },
  h('div', { className: 'sv-prompt-heading' }, h(IconLock, { size: 16 }), h('strong', null, t.t('secretPromptTitle', { name: prompt.name }))),
  prompt.description || prompt.site ? h('p', { className: 'sv-hint' }, prompt.description || prompt.site) : null,
  hasIdentity ? h('div', { className: 'sv-prompt-meta' },
    field(t.t('typedSite'), site, setSite, () => setSite(normalizeSiteInput(site))),
    field(prompt.usernameLabel || t.t('typedUsername'), username, setUsername)) : null,
  h('details', { className: 'sv-prompt-details' }, h('summary', null, t.t('secretPromptMeta')),
    field(t.t('editorName'), name, setName),
    hasIdentity ? null : field(t.t('typedSite'), site, setSite, () => setSite(normalizeSiteInput(site))),
    field(t.t('typedDescription'), description, setDescription)),
  h('div', { className: 'sv-field' }, secretLabel, h(SecretField, { label: secretLabel, value: secretValue, onChange: setSecretValue, autoFocus: true, readOnly: busy })),
  h('label', { className: 'sv-check-row' }, h('input', { type: 'checkbox', checked: saveToVault, disabled: busy, onChange: (event: ChangeEvent<HTMLInputElement>) => setSaveToVault(event.target.checked) }), t.t('secretSaveToVault')),
  error ? h('p', { className: 'sv-error', role: 'alert' }, t.t('error' + error)) : null,
  h('div', { className: 'sv-actions' },
    h(Button, { onClick: () => { void answer(true) }, disabled: busy }, t.t('editorCancel')),
    h(Button, { type: 'submit', tone: 'primary', disabled: busy || !secretValue }, t.t('secretPromptSubmit'))))
}
