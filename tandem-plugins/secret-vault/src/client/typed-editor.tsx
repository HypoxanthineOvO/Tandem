import { createElement as h, useState, type ReactNode } from 'react'
import { AliasSchema, BaseUrlSchema, type ApiKeySummary, type TypedCreate, type TypedUpdate } from '../contract/entries.ts'
import { uniqueDerivedAlias, normalizeSiteInput } from '../contract/site.ts'
import { PolicyTargetSchema } from '../contract/config-schema.ts'
import type { UserEntryMetadata } from '../contract/public.ts'
import { useSnapshot, useT, useVault } from './react.ts'
import { Button, EditableSavedSecretField, Modal, Segmented } from './primitives.tsx'
import { newRequestId, VaultRpcError } from './rpc.ts'

interface DraftKey { id: string; persisted: boolean; fieldId?: string; savedLabel?: string; label: string; value: string }
const freshKey = (): DraftKey => ({ id: newRequestId(), persisted: false, label: '', value: '' })

/** Field ids that hold public identity rather than a secret (same set the daemon treats as public). */
export function isPublicField(fieldId: string): boolean {
  return /^(username|user|site|url|base[_-]?url)$/i.test(fieldId)
}

/**
 * Policy field holding one saved API key: the daemon-reported `fieldId`, then the
 * `slot-<keyId>_key` convention, then the only secret field of a single-key entry.
 * @param key - saved key slot.
 * @param entry - entry metadata the editor opened.
 * @returns the field id, or undefined when no field can be attributed to the key.
 */
export function apiKeyFieldId(key: Pick<ApiKeySummary, 'keyId' | 'fieldId'>, entry: UserEntryMetadata | undefined): string | undefined {
  if (key.fieldId !== undefined) return key.fieldId
  const slot = entry?.fields.find(field => field.fieldId === `slot-${key.keyId}_key`)
  if (slot) return slot.fieldId
  const keys = entry?.typed?.kind === 'api' ? entry.typed.keys : []
  return keys.length === 1 ? entry?.fields.find(field => !isPublicField(field.fieldId))?.fieldId : undefined
}

/**
 * Secret field of an untyped entry: `password`, then `api_key`, then the first non-public field.
 * @param entry - entry metadata.
 * @returns the field id, or undefined when the entry has no secret field.
 */
export function untypedSecretFieldId(entry: UserEntryMetadata): string | undefined {
  return entry.fields.find(field => field.fieldId === 'password')?.fieldId
    ?? entry.fields.find(field => field.fieldId === 'api_key')?.fieldId
    ?? entry.fields.find(field => !isPublicField(field.fieldId))?.fieldId
}

/** Use the same canonical Base URL as the Host's typed mutation validator. */
function apiScope(baseUrl: string) {
  const base = BaseUrlSchema.safeParse(baseUrl)
  if (!base.success) return undefined
  const url = new URL(base.data)
  const scheme = url.protocol === 'https:' ? 'https' : 'http'
  // URL.hostname keeps IPv6 brackets for both PolicyTarget validation and origin reconstruction.
  const target = PolicyTargetSchema.safeParse({ kind: 'network', scheme, host: url.hostname, port: Number(url.port || (scheme === 'https' ? 443 : 80)) })
  return target.success ? { baseUrl: base.data, target: target.data } : undefined
}

/**
 * Render the single entry form for new, typed and untyped entries, keeping new
 * secrets in the mounted editor until submission. Untyped entries keep their
 * category and save through one metadata update without `kind`.
 * @param props - the saved metadata (for edits), collection revision and new entry defaults.
 * @returns the private entry form.
 */
export function TypedEntryEditor({ entry, revision, initialName = '', defaultKind = 'api' }: { entry?: UserEntryMetadata; revision: string; initialName?: string; defaultKind?: 'account' | 'api' }): ReactNode {
  const t = useT(), { controller } = useVault()
  const snapshot = useSnapshot()
  // Freeze the opened entry snapshot and revision so background health refreshes
  // cannot rewrite expectedRevision or diff an older draft against newer remote keys.
  const [initialEntry] = useState<UserEntryMetadata | undefined>(() => entry === undefined ? undefined : structuredClone(entry))
  const [capturedRevision] = useState(() => entry?.typed?.revision ?? entry?.revision ?? revision)
  const existing = initialEntry?.typed
  const untyped = initialEntry !== undefined && existing === undefined
  const untypedFields = untyped
    ? (() => {
        const nonPublic = initialEntry.fields.filter(field => !isPublicField(field.fieldId)).map(field => field.fieldId)
        return nonPublic.length > 0 ? nonPublic : [initialEntry.category === 'api' || initialEntry.category === 'key' ? 'api_key' : 'password']
      })()
    : []
  const [kind, setKind] = useState<'account' | 'api'>(existing?.kind
    ?? (initialEntry === undefined ? defaultKind : initialEntry.category === 'api' || initialEntry.category === 'key' ? 'api' : 'account'))
  const [name, setName] = useState(existing?.name ?? (initialEntry ? initialEntry.publicName || initialEntry.alias : initialName))
  const [alias, setAlias] = useState(initialEntry?.alias ?? '')
  const [description, setDescription] = useState(existing?.description ?? initialEntry?.publicPurpose ?? '')
  const level = existing?.level ?? 'self'
  const initialSite = existing?.site ?? initialEntry?.site ?? ''
  const initialUsername = existing?.username ?? initialEntry?.username ?? ''
  const initialBaseUrl = (existing?.kind === 'api' ? existing.baseUrl : undefined) ?? initialEntry?.baseUrl ?? ''
  const [site, setSite] = useState(initialSite)
  const [username, setUsername] = useState(initialUsername)
  const [password, setPassword] = useState('')
  const [untypedSecrets, setUntypedSecrets] = useState<Record<string, string>>({})
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl)
  const [keys, setKeys] = useState<DraftKey[]>(() => existing?.kind === 'api'
    ? existing.keys.map(k => ({ id: k.keyId, persisted: true, fieldId: apiKeyFieldId(k, initialEntry), savedLabel: k.label, label: k.label, value: '' }))
    : [freshKey()])
  const [defaultId, setDefaultId] = useState(existing?.kind === 'api' ? existing.defaultKeyId ?? '' : '')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const dismiss = () => { if (!busy) controller.closeDialog() }
  const save = async () => {
    if (busy || conflict) return
    const aliasInput = alias.trim()
    // Legacy aliases outside the current grammar stay editable; only a changed alias is validated.
    const aliasChanged = aliasInput !== '' && aliasInput !== initialEntry?.alias
    if (aliasChanged && !AliasSchema.safeParse(aliasInput).success) { setError('ALIAS_INVALID'); return }
    const changedAlias = initialEntry !== undefined && aliasChanged ? aliasInput : undefined
    const siteName = normalizeSiteInput(site)
    const urlInput = baseUrl.trim()
    if (untyped) {
      const siteChanged = siteName !== normalizeSiteInput(initialSite)
      const usernameTrimmed = username.trim()
      const usernameChanged = usernameTrimmed !== initialUsername.trim()
      const baseUrlChanged = urlInput !== initialBaseUrl.trim()
      const parsedBaseUrl = baseUrlChanged && urlInput !== '' ? BaseUrlSchema.safeParse(urlInput) : undefined
      if (parsedBaseUrl && !parsedBaseUrl.success) { setError('INVALID_REQUEST'); return }
      const patches = untypedFields
        .map(fieldId => ({ fieldId, value: untypedSecrets[fieldId] ?? '' }))
        .filter(item => item.value !== '')
      setBusy(true)
      try {
        await controller.saveUntypedEntry({
          entryId: initialEntry.entryId, expectedRevision: capturedRevision, name, description,
          ...(siteChanged ? { site: siteName || null } : {}),
          ...(usernameChanged ? { username: usernameTrimmed || null } : {}),
          ...(baseUrlChanged ? { baseUrl: parsedBaseUrl?.success ? parsedBaseUrl.data : null } : {}),
          ...(changedAlias === undefined ? {} : { alias: changedAlias }),
          ...(patches.length > 0 ? { patches } : {}),
        })
        controller.closeDialog()
      } catch (failure) {
        const code = failure instanceof VaultRpcError ? failure.code : 'UNKNOWN'
        setError(code)
        if (code === 'REVISION_CONFLICT' || code === 'ENTRY_NOT_FOUND') { setConflict(true); await controller.refresh() }
      } finally { setBusy(false) }
      return
    }
    const scope = kind === 'api' && urlInput ? apiScope(urlInput) : undefined
    if (kind === 'api' && urlInput && !scope) { setError('INVALID_REQUEST'); return }
    setBusy(true)
    try {
      const expectedRevision = existing ? capturedRevision : (capturedRevision || revision)
      const taken = controller.getSnapshot().entries.flatMap(item => [item.alias, item.publicName, item.entryId])
      const nextAlias = existing ? changedAlias : aliasInput || uniqueDerivedAlias(taken, name, siteName, normalizeSiteInput(baseUrl))
      const common = { name, description, level, site: siteName || null, username: username.trim() || null, requestId: newRequestId(), expectedRevision,
        ...(nextAlias === undefined ? {} : { alias: nextAlias }) }
      let input: TypedCreate | TypedUpdate
      if (kind === 'account') {
        const account = { ...common, kind }
        input = existing ? { ...account, entryId: existing.entryId, ...(password ? { password } : {}) } : { ...account, password }
      } else {
        const targets = scope ? [scope.target] : []
        if (existing?.kind === 'api') {
          const ops: Extract<TypedUpdate, { kind: 'api' }>['ops'] = []
          const baseChanged = scope?.baseUrl !== (existing.baseUrl ? apiScope(existing.baseUrl)?.baseUrl ?? existing.baseUrl : undefined)
          const retained = keys.filter(key => key.persisted)
          for (const prior of existing.keys) if (!retained.some(key => key.id === prior.keyId)) ops.push({ op: 'remove', keyId: prior.keyId })
          for (const key of retained) {
            const prior = existing.keys.find(item => item.keyId === key.id)
            const field = key.fieldId === undefined ? undefined : initialEntry?.fields.find(item => item.fieldId === key.fieldId)
            const needsTarget = baseChanged || Boolean(scope && field?.targets.length === 0)
            const label = key.label.trim() || 'default'
            const renamed = label !== prior?.label
            if (needsTarget || renamed || key.value) ops.push({ op: 'edit', keyId: key.id,
              ...(renamed ? { label } : {}), ...(key.value ? { value: key.value } : {}), ...(needsTarget ? { targets } : {}) })
          }
          if (retained.length) ops.push({ op: 'reorder', keyIds: retained.map(key => key.id) })
          for (const key of keys.filter(key => !key.persisted)) ops.push({ op: 'add', label: key.label.trim() || 'default', value: key.value, targets })
          ops.push({ op: 'default', keyId: defaultId || null })
          input = { ...common, kind, entryId: existing.entryId, baseUrl: scope?.baseUrl ?? null, ops }
        } else input = { ...common, kind, baseUrl: scope?.baseUrl ?? null, keys: keys.map(({ label, value }) => ({ label: label.trim() || 'default', value, targets })) }
      }
      await controller.submitTypedEntry(input)
      controller.closeDialog()
    } catch (failure) {
      const code = failure instanceof VaultRpcError ? failure.code : 'UNKNOWN'
      setError(code)
      if (code === 'REVISION_CONFLICT' || code === 'ENTRY_NOT_FOUND') { setConflict(true); await controller.refresh() }
    } finally { setBusy(false) }
  }
  const text = (label: string, value: string, change: (value: string) => void, placeholder?: string, normalize?: (raw: string) => string) => h('label', { className: 'sv-field' }, label,
    h('input', { className: 'sv-input', value, placeholder, onChange: (event: { target: { value: string } }) => change(event.target.value),
      onBlur: normalize ? (event: { target: { value: string } }) => change(normalize(event.target.value)) : undefined, autoComplete: 'off', spellCheck: false }))
  const liveEntry = initialEntry === undefined ? undefined
    : snapshot.phase === 'idle' ? entry
    : snapshot.entries.find(item => item.entryId === initialEntry.entryId)
  const savedFieldRef = (fieldId: string | undefined): string | undefined => {
    if (fieldId === undefined || !initialEntry || !liveEntry || liveEntry.revision !== initialEntry.revision) return undefined
    return liveEntry.fields.find(item => item.fieldId === fieldId)?.ref
  }
  const untypedFieldLabel = (fieldId: string) =>
    fieldId === 'password' ? t.t('typedPassword') : fieldId === 'api_key' ? t.t('typedSecret') : fieldId
  const patchKey = (id: string, patch: Partial<DraftKey>) => setKeys(current => current.map(key => key.id === id ? { ...key, ...patch } : key))
  const moveUp = (i: number) => setKeys(current => current.map((key, j) => j === i - 1 ? current[i]! : j === i ? current[i - 1]! : key))
  const footer = h('span', { className: 'sv-actions' }, h(Button, { onClick: dismiss, disabled: busy }, t.t('editorCancel')), h(Button, { tone: 'primary', disabled: busy || conflict, onClick: () => void save() }, t.t(busy ? 'editorSaving' : 'editorSave')))
  const errorKey = error === 'ALIAS_INVALID' ? 'typedAliasInvalid' : error === undefined ? undefined : 'error' + error
  const aliasField = h('label', { className: 'sv-field' }, t.t('typedAlias'),
    h('input', { className: 'sv-input sv-mono', name: 'alias', value: alias, placeholder: initialEntry?.alias, autoComplete: 'off', spellCheck: false,
      onChange: (event: { target: { value: string } }) => { setAlias(event.target.value); if (error === 'ALIAS_INVALID') setError(undefined) } }),
    h('span', { className: 'sv-hint' }, t.t('typedAliasHint')))
  const secretBody = untyped
    ? h('div', { className: 'sv-typed-fields' },
      text(t.t(kind === 'api' ? 'typedUserId' : 'typedUsername'), username, setUsername, kind === 'api' ? t.t('typedUserIdHint') : undefined),
      untypedFields.map(fieldId => {
        const fieldRef = savedFieldRef(fieldId)
        const fieldLabel = untypedFieldLabel(fieldId)
        return h('div', { key: fieldId, className: 'sv-field', 'data-untyped-secret': fieldId }, fieldLabel,
          h(EditableSavedSecretField, {
            label: fieldLabel,
            value: untypedSecrets[fieldId] ?? '',
            onChange: value => setUntypedSecrets(current => ({ ...current, [fieldId]: value })),
            placeholder: fieldRef ? t.t('typedKeep') : undefined,
            fieldRef,
          }))
      }),
      text(t.t('typedBaseUrl'), baseUrl, setBaseUrl))
    : kind === 'account' ? h('div', { className: 'sv-typed-fields' },
      text(t.t('typedUsername'), username, setUsername),
      h('div', { className: 'sv-field' }, t.t('typedPassword'),
        h(EditableSavedSecretField, {
          label: t.t('typedPassword'),
          value: password,
          onChange: setPassword,
          placeholder: existing ? t.t('typedKeep') : undefined,
          fieldRef: savedFieldRef('password'),
        })))
      : h('div', { className: 'sv-typed-fields' },
        keys.map((key, index) => h('fieldset', { key: key.id, className: 'sv-typed-key', 'data-key-field': key.fieldId ?? '' },
          h('legend', null, t.t('typedSecret')),
          keys.length > 1 || (key.savedLabel && key.savedLabel !== 'default')
            ? text(t.t('typedKeyLabel'), key.label, value => patchKey(key.id, { label: value }), 'default') : null,
          h(EditableSavedSecretField, {
            label: t.t('typedSecret'),
            value: key.value,
            onChange: value => patchKey(key.id, { value }),
            placeholder: key.persisted ? t.t('typedKeep') : undefined,
            fieldRef: key.persisted ? savedFieldRef(key.fieldId) : undefined,
          }),
          keys.length > 1 ? h('div', { className: 'sv-actions' },
            h(Button, { small: true, disabled: index === 0 || (existing !== undefined && !key.persisted), onClick: () => moveUp(index) }, t.t('typedMoveUp')),
            h(Button, { small: true, onClick: () => { setKeys(keys.filter(k => k.id !== key.id)); if (defaultId === key.id) setDefaultId('') } }, t.t('typedRemove'))) : null)),
        h('div', null, h(Button, { onClick: () => setKeys([...keys, freshKey()]), disabled: keys.length >= 32 }, t.t('typedAddKey'))),
        existing && (keys.length > 1 || defaultId) ? h('label', { className: 'sv-field' }, t.t('typedDefault'), h('select', { className: 'sv-select', value: defaultId, onChange: (event: { target: { value: string } }) => setDefaultId(event.target.value) }, h('option', { value: '' }, t.t('typedNoDefault')), keys.filter(k => k.persisted).map(k => h('option', { key: k.id, value: k.id }, k.label || 'default')))) : null,
        text(t.t('typedUserId'), username, setUsername, t.t('typedUserIdHint')),
        text(t.t('typedBaseUrl'), baseUrl, setBaseUrl))
  return h(Modal, { title: t.t(initialEntry ? 'editorEdit' : 'editorCreate'), wide: true, onClose: dismiss, footer },
    errorKey ? h('div', { className: 'sv-error', role: 'alert' }, t.t(errorKey)) : null,
    h('p', { className: 'sv-hint' }, t.t('typedPrivateHint')),
    initialEntry ? null : h(Segmented<'account' | 'api'>, { value: kind, onChange: setKind, options: [{ value: 'account', label: t.t('categoryAccount') }, { value: 'api', label: t.t('categoryApi') }] }),
    text(t.t('editorName'), name, setName, kind === 'api' ? t.t('typedNameHint') : undefined),
    aliasField,
    text(t.t(kind === 'api' ? 'typedKeySite' : 'typedSite'), site, setSite, t.t(kind === 'api' ? 'typedKeySiteHint' : 'typedSiteHint'), normalizeSiteInput),
    secretBody,
    text(t.t('typedDescription'), description, setDescription))
}
