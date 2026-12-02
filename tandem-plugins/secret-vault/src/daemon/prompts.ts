/** Own pending credential prompts and accept responses through the authenticated Host RPC. */
import { randomUUID } from 'node:crypto'
import { VaultError } from '../contract/common.ts'
import type { TypedUpdate } from '../contract/entries.ts'
import type { PromptSubmitInput, StageSecretInput } from '../contract/private.ts'
import type { PendingSecretPrompt, SecretPromptResult, SecretPromptState } from '../contract/user.ts'
import { toVaultError, type DaemonListEntry, type VaultClientLike } from './rpc.ts'

interface Pending {
  readonly prompt: PendingSecretPrompt
  readonly signal: AbortSignal
  readonly finish: (result: SecretPromptResult) => void
  readonly createOnly: boolean
  readonly boundByAlias: boolean
  submitting: boolean
}

type CredentialMetadata = Omit<StageSecretInput, 'value' | 'persist' | 'sessionId'> & {
  name: string
  category: PendingSecretPrompt['category']
}

const cancelled = { status: 'cancelled' } as const
const isPublicField = (id: string): boolean => /^(username|user|site|url|base[_-]?url)$/i.test(id)

function matchingEntry(entries: DaemonListEntry[], metadata: Pick<CredentialMetadata, 'name' | 'alias' | 'category' | 'site' | 'username'>): DaemonListEntry | undefined {
  if (metadata.alias) {
    const byAlias = entries.filter(item => item.alias.toLowerCase() === metadata.alias!.toLowerCase())
    if (byAlias.length > 1) throw new VaultError('ENTRY_SELECTION_REQUIRED')
    return byAlias[0]
  }
  const byName = entries.filter(item => item.name.toLowerCase() === metadata.name.toLowerCase())
  if (byName.length > 1) throw new VaultError('ENTRY_SELECTION_REQUIRED')
  const candidate = byName[0]
  if (!candidate) return undefined
  const normCat = (cat: string) => cat === 'key' ? 'api' : cat
  if (normCat(candidate.category) !== normCat(metadata.category)) return undefined
  if (metadata.site && candidate.site && candidate.site.toLowerCase() !== metadata.site.toLowerCase()) return undefined
  if (metadata.username && candidate.username && candidate.username !== metadata.username) return undefined
  return candidate
}

function savedResult(entryId: string, alias: string, name: string, category: string, metadata: CredentialMetadata): SecretPromptResult {
  const { site, username, baseUrl } = metadata
  return { status: 'saved', savedToVault: true, entryId, alias, name, category, macro: `{{vault:${alias}}}`,
    ...(site ? { site } : {}), ...(username ? { username } : {}), ...(baseUrl ? { baseUrl } : {}) }
}

async function updateExisting(
  client: VaultClientLike, existing: DaemonListEntry, metadata: CredentialMetadata, input: PromptSubmitInput, signal: AbortSignal,
): Promise<SecretPromptResult> {
  const entry = await client.entriesGet({ entryId: existing.entryId }, signal)
  const normCat = (cat: string) => cat === 'key' ? 'api' : cat
  if (normCat(entry.category) !== normCat(metadata.category)) throw new VaultError('ENTRY_SELECTION_REQUIRED')
  const { category, name, alias, description, site, username, baseUrl } = metadata
  const mutation = {
    entryId: entry.entryId, expectedRevision: entry.revision, requestId: randomUUID(),
    name, alias, description, site, username,
  }
  if (entry.typed) {
    let update: TypedUpdate
    if (entry.typed.kind === 'account') update = { ...mutation, kind: 'account', password: input.secretValue }
    else {
      const { keys, defaultKeyId } = entry.typed
      const defaults = keys.filter(item => item.label === 'default')
      const key = keys.find(item => item.keyId === defaultKeyId)
        ?? (defaults.length === 1 ? defaults[0] : undefined) ?? (keys.length === 1 ? keys[0] : undefined)
      if (!key) throw new VaultError('ENTRY_SELECTION_REQUIRED')
      update = { ...mutation, kind: 'api', baseUrl, ops: [{ op: 'edit', keyId: key.keyId, value: input.secretValue }] }
    }
    try {
      const saved = await client.entriesUpdate(update, signal)
      return savedResult(saved.entryId, saved.alias, saved.publicName, saved.category, {
        ...metadata, site: saved.typed?.site, username: saved.typed?.username,
        baseUrl: saved.typed?.kind === 'api' ? saved.typed.baseUrl : undefined,
      })
    } finally {
      if (update.kind === 'account') update.password = undefined
      else update.ops.length = 0
    }
  }

  const preferred = category === 'account' ? 'password' : 'api_key'
  const secretFields = entry.fields.filter(item => !isPublicField(item.fieldId))
  const targetFieldId = secretFields.find(item => item.fieldId === preferred)?.fieldId
    ?? (secretFields.length === 1 ? secretFields[0]!.fieldId : secretFields.length === 0 ? preferred : undefined)
  if (!targetFieldId) throw new VaultError('ENTRY_SELECTION_REQUIRED')
  const saved = await client.entriesUpsertMeta({ target: entry.entryId, ...metadata, expectedRevision: entry.revision }, signal)
  const revision = saved.revision ?? (await client.entriesGet({ entryId: entry.entryId }, signal)).revision
  const patch = [{ op: 'set', fieldId: targetFieldId, value: input.secretValue }]
  try {
    await client.entriesUpdate({ entryId: entry.entryId, requestId: mutation.requestId, expectedRevision: revision, patch }, signal)
  } catch (_metadataMayBeCommitted) {
    throw new VaultError('EXECUTION_RESULT_UNKNOWN')
  } finally {
    patch.length = 0
  }
  return savedResult(saved.entryId, saved.alias, saved.name, saved.category, {
    ...metadata, site: saved.site ?? undefined, username: saved.username ?? undefined, baseUrl: saved.baseUrl ?? undefined,
  })
}

/** One prompt is visible per Session. Parallel tool calls wait in arrival order. */
export class SecretPrompts {
  private readonly queues = new Map<string, Pending[]>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly lifetime = new AbortController()

  constructor(private readonly client: VaultClientLike) {}

  read(sessionId: string): SecretPromptState {
    return { prompt: this.queues.get(sessionId)?.[0]?.prompt ?? null }
  }

  observe(sessionId: string, invalidate: () => void): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set()
    this.listeners.set(sessionId, listeners)
    listeners.add(invalidate)
    return () => {
      listeners.delete(invalidate)
      if (!listeners.size) this.listeners.delete(sessionId)
    }
  }

  async request(prompt: Omit<PendingSecretPrompt, 'promptId'>, signal: AbortSignal): Promise<SecretPromptResult> {
    if (this.lifetime.signal.aborted || signal.aborted) return cancelled
    let existingEntryId = prompt.existingEntryId
    let createOnly = false
    const boundByAlias = Boolean(prompt.existingEntryId || prompt.alias)
    if (!existingEntryId) {
      try {
        const listed = await this.client.list({}, signal)
        existingEntryId = matchingEntry(listed.entries, prompt)?.entryId
        createOnly = existingEntryId === undefined
      } catch (error) {
        if (error instanceof VaultError && error.code === 'ENTRY_SELECTION_REQUIRED') throw error
        // Vault may be locked when prompt opens; target can still be verified at submit time.
      }
    }
    if (this.lifetime.signal.aborted || signal.aborted) return cancelled
    const { promise, resolve } = Promise.withResolvers<SecretPromptResult>()
    const { sessionId } = prompt
    const queue = this.queues.get(sessionId) ?? []
    const abort = () => pending.finish(cancelled)
    const pending: Pending = {
      prompt: { ...prompt, ...(existingEntryId ? { existingEntryId } : {}), promptId: randomUUID() },
      signal, createOnly, boundByAlias, submitting: false,
      finish: result => {
        const index = queue.indexOf(pending)
        if (index < 0) return
        signal.removeEventListener('abort', abort)
        queue.splice(index, 1)
        if (!queue.length) this.queues.delete(sessionId)
        resolve(result)
        if (index === 0) this.publish(sessionId)
      },
    }
    this.queues.set(sessionId, queue)
    queue.push(pending)
    signal.addEventListener('abort', abort, { once: true })
    if (queue.length === 1) this.publish(sessionId)
    return promise
  }

  async cancel(promptId: string, authorized: (scope: string, signal?: AbortSignal) => boolean | Promise<boolean>, signal?: AbortSignal): Promise<typeof cancelled> {
    (await this.active(promptId, authorized, signal)).finish(cancelled)
    return cancelled
  }

  async submit(input: PromptSubmitInput, signal: AbortSignal, authorized: (scope: string, signal?: AbortSignal) => boolean | Promise<boolean>): Promise<SecretPromptResult> {
    let pending: Pending | undefined
    try {
      pending = await this.active(input.promptId, authorized, signal)
      pending.submitting = true
      const prompt = pending.prompt
      const life = AbortSignal.any([signal, pending.signal, this.lifetime.signal])
      const metadata: CredentialMetadata = {
        name: input.name ?? prompt.name, category: input.category ?? prompt.category, alias: input.alias ?? prompt.alias,
        site: input.site ?? prompt.site, username: input.username ?? prompt.username,
        baseUrl: input.baseUrl ?? prompt.baseUrl, description: input.description ?? prompt.description,
      }
      let result: SecretPromptResult
      let existing: DaemonListEntry | undefined
      if (input.saveToVault) {
        const entries = (await this.client.list({}, life)).entries
        if (prompt.existingEntryId) {
          const bound = entries.find(item => item.entryId === prompt.existingEntryId)
          if (!bound) throw new VaultError('ENTRY_NOT_FOUND')
          const switchedAlias = input.alias !== undefined && input.alias.toLowerCase() !== bound.alias.toLowerCase()
          if (switchedAlias) {
            existing = matchingEntry(entries, metadata)
          } else if (!pending.boundByAlias) {
            existing = matchingEntry([bound], { ...metadata, alias: undefined })
          } else {
            existing = bound
          }
        } else if (pending.createOnly) {
          existing = undefined
        } else {
          existing = matchingEntry(entries, metadata)
        }
      }
      if (existing) result = await updateExisting(this.client, existing, metadata, input, life)
      else {
        const { alias, ...temporaryMetadata } = metadata
        const request = {
          ...(input.saveToVault ? { ...temporaryMetadata, alias, createOnly: true } : temporaryMetadata),
          value: input.secretValue, persist: input.saveToVault, sessionId: prompt.sessionId,
        }
        try {
          const staged = await this.client.secretsStage(request, life)
          if (staged.persisted !== input.saveToVault) throw new VaultError('EXECUTION_RESULT_UNKNOWN')
          if (staged.persisted) {
            if (!staged.entryId) throw new VaultError('EXECUTION_RESULT_UNKNOWN')
            result = savedResult(staged.entryId, staged.alias, staged.name, staged.category, metadata)
          } else {
            const { secretId } = staged
            result = { status: 'temporary', savedToVault: false, secretId, alias: secretId, name: staged.name,
              ...(metadata.site ? { site: metadata.site } : {}), ...(metadata.username ? { username: metadata.username } : {}),
              macro: `{{vault:${secretId}}}` }
          }
        } finally { request.value = '' }
      }
      if (pending.signal.aborted || this.lifetime.signal.aborted) throw new VaultError('OPERATION_CANCELLED')
      pending.finish(result)
      return result
    } catch (error) {
      if (pending) pending.submitting = false
      throw toVaultError(error)
    } finally { input.secretValue = '' }
  }

  dispose(): void {
    this.lifetime.abort()
    for (const queue of this.queues.values()) for (const pending of [...queue]) pending.finish(cancelled)
    this.listeners.clear()
  }

  private async active(promptId: string, authorized: (scope: string, signal?: AbortSignal) => boolean | Promise<boolean>, signal?: AbortSignal): Promise<Pending> {
    for (const [scope, queue] of this.queues) {
      const pending = queue[0]
      if (pending?.prompt.promptId !== promptId) continue
      if (!(await authorized(scope, signal))) throw new VaultError('USER_CHANNEL_REQUIRED')
      if (pending.submitting) throw new VaultError('REQUEST_ALREADY_CONSUMED')
      return pending
    }
    throw new VaultError('ENTRY_NOT_FOUND')
  }

  private publish(sessionId: string): void {
    for (const invalidate of this.listeners.get(sessionId) ?? []) invalidate()
  }
}
