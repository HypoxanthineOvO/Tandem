/**
 * Non-secret panel state and the actions the Settings page, sidebar panel and
 * composer share. The snapshot holds metadata, audit rows and UI flags only;
 * plaintext lives in the component that displays it and is never stored here.
 */
import type { TypedCreate, TypedEntry, TypedUpdate } from '../contract/entries.ts'
import type { AuditEvent, Page, UserEntryMetadata } from '../contract/index.ts'
import type { FieldPatch } from '../contract/private.ts'
import type { ConnectionLike, VaultHostStatus } from './rpc.ts'
import { VaultClient, VaultRpcError, newRequestId, vaultState } from './rpc.ts'

/** Dialog currently open over the panel (none, unlock, first setup, attach, rebind or editor). */
export type VaultDialog = 'none' | 'unlock' | 'setup' | 'attach' | 'rebind' | 'editor'

/** Panel sub-view. */
export type VaultView = 'list' | 'records'

/** Record filter in the audit view. */
export type RecordFilter = 'all' | 'use' | 'denial' | 'policy'

/** One non-secret use summary derived from audit rows. */
export interface LastUse {
  readonly time: string
  readonly sessionId: string
  readonly actorKind: AuditEvent['actorKind']
}

/** Notice shown by the panel; only dictionary keys travel here. */
export interface VaultNotice {
  readonly key: string
  readonly params?: Record<string, string | number>
  readonly kind: 'info' | 'error'
}

/** The complete non-secret UI snapshot. */
export interface VaultSnapshot {
  readonly phase: 'idle' | 'loading' | 'ready' | 'error'
  readonly mode: 'rpc' | 'demo'
  readonly status: VaultHostStatus | undefined
  readonly vaultRevision: string
  readonly entriesRevision: string
  readonly auditRevision: string
  readonly collectionErrors: Readonly<Record<string, string>>
  readonly entries: readonly UserEntryMetadata[]
  readonly denials: readonly AuditEvent[]
  readonly audit: readonly AuditEvent[]
  readonly lastUse: Readonly<Record<string, LastUse>>
  readonly errorCode: string | undefined
  readonly dialog: VaultDialog
  /** Surface that renders the open dialog: the sidebar panel or the settings page. */
  readonly dialogOwner: 'panel' | 'settings'
  readonly editorEntryId: string | undefined
  readonly editorEntry: UserEntryMetadata | undefined
  readonly editorAlias: string
  readonly view: VaultView
  readonly recordFilter: RecordFilter
  readonly notice: VaultNotice | undefined
}

const INITIAL: VaultSnapshot = {
  phase: 'idle', mode: 'rpc', status: undefined, vaultRevision: '', entriesRevision: '', auditRevision: '', collectionErrors: {}, entries: [],
  denials: [], audit: [], lastUse: {}, errorCode: undefined, dialog: 'none', dialogOwner: 'panel',
  editorEntryId: undefined, editorEntry: undefined, editorAlias: '', view: 'list', recordFilter: 'all',
  notice: undefined,
}

/** One page of audit rows split into denials and the rest. */
function splitAudit(items: readonly AuditEvent[]): { denials: AuditEvent[]; audit: AuditEvent[] } {
  const denials = items.filter(event => event.kind === 'denial')
  return { denials, audit: items.filter(event => event.kind !== 'denial') }
}

/**
 * Shared controller for the Settings page, sidebar tab and composer.
 */
export class VaultController {
  private snapshotValue: VaultSnapshot = INITIAL
  private readonly listeners = new Set<() => void>()
  private clientPromise: Promise<VaultClient> | undefined
  private refreshGeneration = 0
  private loading: Promise<void> | undefined
  private noticeTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly connection: ConnectionLike | undefined,
    private readonly focusPanel: (intent: 'unlock' | 'editor' | 'list' | 'records') => void = () => {},
  ) {}

  /** Current immutable snapshot. */
  getSnapshot = (): VaultSnapshot => this.snapshotValue

  /**
   * Subscribe to snapshot changes.
   * @param listener - change callback.
   * @returns unsubscribe.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<VaultSnapshot>): void {
    this.snapshotValue = { ...this.snapshotValue, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  private client(observedHealth?: VaultHostStatus): Promise<VaultClient> {
    this.clientPromise ??= VaultClient.connect(this.connection, observedHealth === undefined ? {} : { observedHealth }).catch(error => { this.clientPromise = undefined; throw error })
    return this.clientPromise
  }

  /** Load once; repeated calls share the in-flight request. */
  load(): Promise<void> {
    this.loading ??= this.refresh().finally(() => { this.loading = undefined })
    return this.loading
  }

  /** Re-read health first; collection failures do not hide unlock/repair controls. */
  async refresh(observedHealth?: VaultHostStatus): Promise<void> {
    const generation = ++this.refreshGeneration
    const publish = (patch: Partial<VaultSnapshot>) => {
      if (generation === this.refreshGeneration) this.set(patch)
    }
    if (this.snapshotValue.phase !== 'ready') publish({ phase: 'loading', errorCode: undefined })
    try {
      const client = await this.client(observedHealth)
      if (observedHealth !== undefined) client.clearInitialHealth()
      const status = observedHealth ?? await client.readInitialHealth()
      if (generation !== this.refreshGeneration) return
      publish({ phase: 'ready', mode: client.mode, status, vaultRevision: status.revision, collectionErrors: {}, errorCode: undefined })
      const read = async (name: string, work: () => Promise<Partial<VaultSnapshot>>, clear: Partial<VaultSnapshot> = {}): Promise<void> => {
        try { publish(await work()) } catch (error) {
          publish({ ...clear, collectionErrors: { ...this.snapshotValue.collectionErrors, [name]: errorKey(error) } })
        }
      }
      const canList = status.available && (vaultState(status) === 'ready' || status.reason === 'PRELOAD_PENDING' || status.reason === 'PRELOAD_FAILED')
      if (!canList) publish({ entries: [], entriesRevision: '' })
      await Promise.all([
        canList ? read('entries', async () => { const page = await client.entries(); return { entries: page.items, entriesRevision: page.revision } }) : undefined,
        read('denials', async () => { const page = await client.audit({ denialsOnly: true, limit: 20 }); return { denials: page.items } }, { denials: [] }),
        read('audit', async () => {
          const page = await client.audit({ limit: 60 })
          const lastUse: Record<string, LastUse> = {}
          for (const event of page.items) {
            if (event.kind !== 'use' || event.entryId === undefined) continue
            const current = lastUse[event.entryId]
            if (current !== undefined && Date.parse(current.time) >= Date.parse(event.time)) continue
            lastUse[event.entryId] = { time: event.time, sessionId: event.sessionId ?? '', actorKind: event.actorKind }
          }
          return { audit: splitAudit(page.items).audit, auditRevision: page.revision, lastUse }
        }, { audit: [], auditRevision: '', lastUse: {} }),
      ])
    } catch (error) { publish({ phase: 'error', errorCode: errorKey(error) }) }
  }

  private acceptSavedEntry(saved: UserEntryMetadata): void {
    const entries = [...this.snapshotValue.entries]
    const index = entries.findIndex(entry => entry.entryId === saved.entryId)
    if (index === -1) entries.push(saved)
    else entries[index] = saved
    this.set({ entries })
  }

  /** Update a visible panel from the scoped health lease; refresh collections only for changed health/revision. */
  acceptHealth(status: VaultHostStatus): void {
    const previous = this.snapshotValue.status
    if (previous && previous.revision === status.revision && previous.state === status.state
      && previous.status === status.status && previous.configured === status.configured
      && previous.reason === status.reason && previous.redaction?.ready === status.redaction?.ready) return
    if (this.loading !== undefined) {
      void this.loading.then(() => this.acceptHealth(status))
      return
    }
    this.loading = this.refresh(status).finally(() => { this.loading = undefined })
  }

  /**
   * Probe status/revision lightly and refresh collections only if daemon state or revision changed.
   */
  async checkExternalChange(): Promise<void> {
    if (this.loading !== undefined || this.snapshotValue.phase === 'idle') return
    try {
      const status = await (await this.client()).status()
      this.acceptHealth(status)
    } catch {
      // Transient probe errors do not disturb an open view; explicit refresh surfaces errors.
    }
  }

  /**
   * Read the full status (including the configured backend, which live health
   * frames omit) before a setup or rebind form opens.
   */
  async readStatus(): Promise<void> {
    try {
      const status = await (await this.client()).status()
      this.set({ status, vaultRevision: status.revision })
    } catch (error) { this.notify(errorKey(error), 'error') }
  }

  /** Refresh on explicit user action. */
  async pollChanges(): Promise<void> { if (this.loading === undefined) await this.load() }

  /**
   * Show a transient notice; the next notice replaces it.
   * @param key - dictionary key.
   * @param kind - visual tone.
   * @param params - template values.
   */
  notify(key: string, kind: VaultNotice['kind'] = 'info', params?: Record<string, string | number>): void {
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer)
    this.set({ notice: { key, kind, ...(params === undefined ? {} : { params }) } })
    this.noticeTimer = setTimeout(() => { this.set({ notice: undefined }) }, 5000)
  }

  /** Clear the current notice. */
  dismissNotice(): void {
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer)
    this.set({ notice: undefined })
  }

  /** Open one dialog, optionally for one entry or with an alias prefill. */
  openDialog(dialog: Exclude<VaultDialog, 'none'>, options: { entryId?: string; alias?: string; owner?: 'panel' | 'settings' } = {}): void {
    const existing = dialog === 'editor' && options.entryId !== undefined ? this.entry(options.entryId) : undefined
    this.set({
      dialog,
      editorEntryId: options.entryId,
      editorEntry: existing === undefined ? undefined : structuredClone(existing),
      editorAlias: options.alias ?? '',
      dialogOwner: options.owner ?? 'panel',
    })
    if (this.snapshotValue.phase === 'idle') void this.load()
  }

  /** Close the open dialog and drop its editor target. */
  closeDialog(): void {
    this.set({ dialog: 'none', editorEntryId: undefined, editorEntry: undefined, editorAlias: '' })
  }

  /** Switch the panel sub-view. */
  setView(view: VaultView, filter: RecordFilter = this.snapshotValue.recordFilter): void {
    this.set({ view, recordFilter: filter })
  }

  /** Set the audit filter. */
  setRecordFilter(filter: RecordFilter): void {
    this.set({ recordFilter: filter })
  }

  /** Lock the vault, then refresh. */
  async lock(): Promise<void> {
    try {
      const client = await this.client()
      const status = await client.lock({ requestId: newRequestId(), expectedRevision: this.token('vault') })
      this.set({ status })
      await this.refresh()
    } catch (error) {
      this.notify(errorKey(error), 'error')
    }
  }

  /**
   * Submit the unlock form. The master password is posted once and dropped here.
   * @param masterPassword - raw value; never trimmed.
   * @returns whether the unlock call succeeded.
   */
  async unlock(masterPassword: string): Promise<boolean> {
    try {
      const client = await this.client()
      const status = await client.unlock({ requestId: newRequestId(), expectedRevision: this.token('vault'), masterPassword })
      this.set({ status, vaultRevision: status.revision })
      if (status.status !== 'READY') throw new VaultRpcError(status.status ?? 'NOT_READY')
      await this.refresh()
      if (this.snapshotValue.status?.status !== 'READY') throw new VaultRpcError(this.snapshotValue.status?.status ?? 'NOT_READY')
      this.closeDialog()
      return true
    } catch (error) {
      this.notify(errorKey(error), 'error')
      return false
    }
  }

  /**
   * Submit the first-time setup or attach-existing-database form.
   * @returns whether setup succeeded.
   */
  async setup(input: {
    path?: string
    database?: string
    masterPassword: string
    keyFile?: string | null
    vaultId?: string
    create?: boolean
  }): Promise<boolean> {
    try {
      const client = await this.client()
      const create = input.create ?? false
      const targetPath = input.path ?? input.database ?? ''
      const isDaemon = this.snapshotValue.status?.mode === 'daemon'
        || this.snapshotValue.status?.capabilities?.customDatabasePath === true
        || input.vaultId === undefined
      const payload = isDaemon
        ? {
            requestId: newRequestId(),
            ...(this.snapshotValue.vaultRevision !== '' && (create || this.snapshotValue.status?.configured === true)
              ? { expectedRevision: this.snapshotValue.vaultRevision }
              : {}),
            path: targetPath,
            ...(input.vaultId ? { vaultId: input.vaultId } : {}),
            masterPassword: input.masterPassword,
            ...(input.keyFile !== undefined ? { keyFile: input.keyFile } : {}),
            create,
          }
        : {
            requestId: newRequestId(),
            expectedRevision: this.token('vault'),
            database: targetPath,
            vaultId: input.vaultId!,
            masterPassword: input.masterPassword,
            keyFile: input.keyFile ?? null,
            create,
          }
      const status = await client.setup(payload)
      this.set({ status, vaultRevision: status.revision })
      if (vaultState(status) === 'unbound') this.openDialog('rebind', { owner: this.snapshotValue.dialogOwner })
      else if (vaultState(status) === 'locked') this.openDialog('unlock', { owner: this.snapshotValue.dialogOwner })
      if (status.status !== 'READY') throw new VaultRpcError(status.status ?? 'NOT_READY')
      await this.refresh()
      if (this.snapshotValue.status?.status !== 'READY') throw new VaultRpcError(this.snapshotValue.status?.status ?? 'NOT_READY')
      this.closeDialog()
      return true
    } catch (error) {
      this.notify(errorKey(error), 'error')
      return false
    }
  }

  /** Bind the new master password after an external edit. */
  async rebindMaster(masterPassword: string): Promise<boolean> {
    try {
      const status = await (await this.client()).rebindMaster({ masterPassword, requestId: newRequestId(), expectedRevision: this.token('vault') })
      this.set({ status, vaultRevision: status.revision })
      if (status.status !== 'READY') throw new VaultRpcError(status.status ?? 'NOT_READY')
      await this.refresh()
      if (this.snapshotValue.status?.status !== 'READY') throw new VaultRpcError(this.snapshotValue.status?.status ?? 'NOT_READY')
      this.closeDialog()
      return true
    } catch (error) { this.notify(errorKey(error), 'error'); return false }
  }

  /**
   * Delete one entry (typed or not) under its revision. A failed write reads back
   * (H-9): an entry already gone counts as deleted; nothing is resent.
   * @param entryId - entry to delete.
   * @param revision - entry revision the user saw.
   * @returns `deleted`, `conflict` (re-read; shows current state), or the failure code.
   */
  async deleteTypedEntry(entryId: string, revision: string): Promise<'deleted' | 'conflict' | string> {
    try {
      await (await this.client()).deleteEntry({ entryId, requestId: newRequestId(), expectedRevision: revision })
      await this.refresh()
      return 'deleted'
    } catch (error) {
      await this.refresh()
      if (!this.snapshotValue.entries.some(entry => entry.entryId === entryId)) return 'deleted'
      const code = errorKey(error)
      return code === 'REVISION_CONFLICT' ? 'conflict' : code
    }
  }

  /**
   * Switch an AI key entry's local/private address permission (VLT-108). No
   * master password; a failure reads back and is reported by code.
   * @param entry - the typed AI key entry as read.
   * @param allow - requested value.
   * @returns `ok` or the failure code.
   */
  async setPrivateOrigin(entry: Extract<TypedEntry, { kind: 'api' }>, allow: boolean): Promise<string> {
    try {
      await (await this.client()).updatePrivateOrigin({ kind: 'api', entryId: entry.entryId, requestId: newRequestId(), expectedRevision: entry.revision, ops: [], allowPrivateOrigin: allow })
      await this.refresh()
      return 'ok'
    } catch (error) {
      await this.refresh()
      const current = this.snapshotValue.entries.find(row => row.entryId === entry.entryId)?.typed
      if (current?.kind === 'api' && current.allowPrivateOrigin === allow) return 'ok'
      return errorKey(error)
    }
  }

  /** Submit only through the authenticated private form transport. */
  async submitTypedEntry(input: TypedCreate | TypedUpdate): Promise<TypedEntry> {
    const client = await this.client()
    const saved = this.snapshotValue.status?.mode === 'daemon'
      ? await client.saveTypedEntryWithMetadata(input)
      : 'entryId' in input ? await client.updateTypedEntry(input) : await client.createTypedEntry(input)
    if ('fields' in saved && saved.typed) {
      this.acceptSavedEntry(saved)
      void this.refresh()
      return saved.typed
    }
    if ('kind' in saved) {
      const previous = this.entry(saved.entryId)
      this.acceptSavedEntry({
        ...previous, entryId: saved.entryId, alias: input.alias ?? previous?.alias ?? saved.entryId,
        category: saved.kind, audience: previous?.audience ?? 'ai-and-program', revision: saved.revision,
        publicName: saved.name, publicPurpose: saved.description,
        fields: previous?.fields ?? [], typed: saved,
      })
      void this.refresh()
      return saved
    }
    throw new VaultRpcError('INVALID_REQUEST')
  }

  /**
   * Save an untyped entry from the unified editor in one `entries.update` without `kind`,
   * so the daemon keeps it on its generic update path; an empty secret keeps the stored value.
   * @param input - entry identity, the revision the editor opened, public metadata and an optional new secret.
   * @returns the saved metadata; failures throw `VaultRpcError` with the host code.
   */
  async saveUntypedEntry(input: {
    entryId: string; expectedRevision: string; name: string; alias?: string; description: string
    site?: string | null; username?: string | null; baseUrl?: string | null
    secret?: { fieldId: string; value: string }
    patches?: ReadonlyArray<{ fieldId: string; value: string }>
  }): Promise<UserEntryMetadata> {
    const client = await this.client()
    const rawPatches = input.patches ?? (input.secret && input.secret.value !== '' ? [input.secret] : [])
    const patch: FieldPatch | undefined = rawPatches.some(item => item.value !== '')
      ? rawPatches.filter(item => item.value !== '').map(item => ({ op: 'set' as const, fieldId: item.fieldId, value: item.value }))
      : undefined
    const saved = await client.updateEntry({
      requestId: newRequestId(), expectedRevision: input.expectedRevision, entryId: input.entryId,
      name: input.name, description: input.description,
      ...(input.site === undefined ? {} : { site: input.site }),
      ...(input.username === undefined ? {} : { username: input.username }),
      ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
      ...(input.alias === undefined ? {} : { alias: input.alias }),
      ...(patch === undefined ? {} : { patch }),
    })
    if (typeof saved === 'object' && saved !== null && 'fields' in saved) this.acceptSavedEntry(saved)
    void this.refresh()
    return saved
  }

  /**
   * Read one plaintext value for immediate display or copy.
   *
   * The value is returned to the caller only; it is never placed in the
   * snapshot store, so no other component or log can observe it.
   * @param ref - canonical field reference.
   * @param mode - reveal for display, copy for the clipboard path.
   * @returns the plaintext, or undefined after notifying the failure.
   */
  async fetchPlaintext(ref: string, mode: 'reveal' | 'copy'): Promise<string | undefined> {
    try {
      const client = await this.client()
      const result = mode === 'reveal' ? await client.reveal(ref) : await client.copy(ref)
      return result.value
    } catch (error) {
      this.notify(errorKey(error), 'error')
      return undefined
    }
  }

  /**
   * Mark denial rows as seen.
   * @param eventIds - rows to acknowledge; defaults to every unacknowledged denial.
   */
  async acknowledgeDenials(eventIds: readonly string[]): Promise<void> {
    const ids = eventIds.length > 0 ? eventIds : this.snapshotValue.denials.filter(event => event.acknowledged !== true).map(event => event.eventId)
    if (ids.length === 0) return
    try {
      const client = await this.client()
      await client.acknowledgeEvents({ eventIds: [...ids], requestId: newRequestId(), expectedRevision: this.token('audit') })
      await this.refresh()
    } catch (error) {
      this.notify(errorKey(error), 'error')
    }
  }

  /** Load if the first consumer mounts before anything else read the vault. */
  ensureLoaded(): void {
    if (this.snapshotValue.phase === 'idle') void this.load()
  }

  /** Latest known user entry metadata for one id. */
  entry(entryId: string | undefined): UserEntryMetadata | undefined {
    return entryId === undefined ? undefined : this.snapshotValue.entries.find(entry => entry.entryId === entryId)
  }

  /** Select only a token issued by the service owning this mutation. */
  private token(service: 'vault' | 'audit'): string {
    const token = service === 'vault' ? this.snapshotValue.vaultRevision : this.snapshotValue.auditRevision
    if (token === '') throw new VaultRpcError('NOT_READY')
    return token
  }

  /** Release timers and listeners. */
  dispose(): void {
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer)
    this.listeners.clear()
  }
}

/**
 * Dictionary key for one failure.
 * @param error - thrown failure.
 * @returns the error-code key suffix used by `errorText`.
 */
export function errorKey(error: unknown): string {
  return error instanceof VaultRpcError ? error.code : 'UNKNOWN'
}

/**
 * One page safe default used by tests and empty states.
 * @returns an empty page with a zero revision.
 */
export function emptyPage<T>(): Page<T> {
  return { items: [], revision: '0' }
}
