/**
 * Non-secret presentation vocabulary: category labels, entry names, error-code
 * words and audit row text. Everything here is derived from non-secret metadata.
 */
import type { AuditEvent, UserEntryMetadata } from '../contract/index.ts'
import type { VaultTranslator } from './text.ts'
import { shortTimeLabel } from './time.ts'

/** Icon keys rendered by the client icon set. */
export type VaultIcon = 'eye' | 'key' | 'hand' | 'person'

/** Entry kinds shown as separate groups; `generic` covers CLI-created and other untyped categories. */
export type EntryKind = 'account' | 'api' | 'generic'

/**
 * Display kind of one entry: typed descriptor first, then category.
 * @param entry - user metadata.
 * @returns `account` for accounts and login state, `api` for keys, otherwise `generic`.
 */
export function entryKind(entry: UserEntryMetadata): EntryKind {
  if (entry.typed?.kind === 'account' || entry.typed?.kind === 'api') return entry.typed.kind
  if (entry.category === 'account' || entry.category === 'login') return 'account'
  if (entry.category === 'api' || entry.category === 'key') return 'api'
  return 'generic'
}

/**
 * Public site, username and Base URL of one entry; typed values override top-level metadata.
 * @param entry - user metadata.
 * @returns the non-secret identity columns.
 */
export function entryIdentity(entry: UserEntryMetadata): { site?: string; username?: string; baseUrl?: string } {
  const typed = entry.typed
  const site = typed?.site || entry.site || undefined
  const username = typed?.username || entry.username || undefined
  const baseUrl = (typed?.kind === 'api' ? typed.baseUrl : undefined) || entry.baseUrl || undefined
  return { ...(site ? { site } : {}), ...(username ? { username } : {}), ...(baseUrl ? { baseUrl } : {}) }
}

/**
 * Case-insensitive search over name, alias, description and public identity.
 * @param entry - user metadata.
 * @param needle - lower-case search text; empty matches everything.
 * @returns whether the entry matches.
 */
export function entryMatches(entry: UserEntryMetadata, needle: string): boolean {
  if (needle === '') return true
  const { site, username, baseUrl } = entryIdentity(entry)
  return [entry.publicName, entry.alias, entry.publicPurpose, site, username, baseUrl]
    .some(value => value?.toLowerCase().includes(needle))
}

/**
 * Category title.
 * @param t - translator.
 * @param kind - display kind.
 * @returns localized category name.
 */
export function categoryTitle(t: VaultTranslator, kind: EntryKind): string {
  if (kind === 'account') return t.t('categoryAccount')
  if (kind === 'api') return t.t('categoryApi')
  return t.t('categoryGeneric')
}

/**
 * Public display name of one entry.
 * @param entry - user metadata.
 * @returns public name when present, else the alias.
 */
export function entryDisplayName(entry: UserEntryMetadata): string {
  return entry.publicName !== '' ? entry.publicName : entry.alias
}

/**
 * Localized error code text.
 * @param t - translator.
 * @param code - host error code or transport failure.
 * @returns the localized message.
 */
export function errorText(t: VaultTranslator, code: string): string {
  const value = t.t(`error${code}`)
  return value === `error${code}` ? t.t('errorUNKNOWN') : value
}

/**
 * Audit kind filter label.
 * @param t - translator.
 * @param kind - audit event kind.
 * @returns localized kind word.
 */
export function auditKindText(t: VaultTranslator, kind: AuditEvent['kind']): string {
  if (kind === 'denial') return t.t('recordsKindDenial')
  if (kind === 'policy.changed') return t.t('recordsKindPolicy')
  if (kind === 'vault.state') return t.t('recordsKindVault')
  return t.t('recordsKindUse')
}

/**
 * One audit row summary without secrets.
 * @param t - translator.
 * @param event - audit event.
 * @param entries - known metadata for names.
 * @param now - current instant.
 * @returns localized single-line text.
 */
export function auditRowText(
  t: VaultTranslator,
  event: AuditEvent,
  entries: readonly UserEntryMetadata[],
  now: Date,
): string {
  const entry = event.entryId === undefined ? undefined : entries.find(candidate => candidate.entryId === event.entryId)
  const name = entry === undefined ? (event.entryId ?? '') : entryDisplayName(entry)
  const fields = event.fieldIds.length > 0 ? ` / ${event.fieldIds.join(', ')}` : ''
  const actor = event.actorKind === 'program'
    ? (event.programId ?? 'program')
    : event.actorKind === 'user' ? t.t('grantSession') : (event.sessionId ?? 'session')
  return `${shortTimeLabel(event.time, now)} · ${auditKindText(t, event.kind)} · ${name}${fields} · ${actor} · ${event.resultCode}`
}
