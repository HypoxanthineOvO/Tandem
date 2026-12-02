/**
 * Provider access P1 contract (plan §3.1–3.3, §4.1). Shared by the data model/migration,
 * parser/refresh service and UI tracks; change only through the Manager.
 * Times are UTC Unix milliseconds. No field may hold a secret value: credentials are opaque refs.
 */
export type CredentialRef = string;
export type Protocol = 'openai-responses' | 'openai-chat-completions' | 'anthropic-messages' | 'google-gemini' | 'native';
export type QuotaKind = 'balance' | 'ratio' | 'usage';
export type QuotaSourceKind = 'upstream-subscription' | 'gateway-budget' | 'spend';

export type Scope =
  | { kind: 'account'; accountId: string }
  | { kind: 'token'; accountId?: string; tokenId: string }
  | { kind: 'group'; groupId: string; accountIds?: string[] };

export interface SourceConnection {
  connectionId: string;
  provider: string; // exact native route id
  endpoint: string; // full base URL ('' when owned by a native adapter and not exposed)
  protocol: Protocol;
  adapterOwner: string;
  credentialRef?: CredentialRef;
  authOwner: 'native' | 'credentials' | 'external-gateway';
  nativeAuthRef?: string;
  networkProfileRef?: string;
  modelIds: string[];
  quotaBindingIds: string[];
}
export interface SourceAccount {
  id: string; name: string;
  externalAccountRef?: string; // CPA auth_index etc.; backend only, never projected to the browser
  upstream?: string; organizationRef?: string; seatRef?: string;
  expiresAt?: number;
}
export interface ProviderSource {
  id: string;
  kind: 'official' | 'gateway' | 'relay' | 'custom';
  name: string;
  enabled: boolean;
  deployment: 'external' | 'native' | 'managed-sidecar';
  inference: SourceConnection[];
  accounts: SourceAccount[];
  quotaConnectorIds: string[];
  legacyRefs?: { accountIds: string[]; relayEntryIds: string[] };
}
export interface QuotaBinding {
  id: string;
  sourceId: string;
  connectionIds: string[];
  connectorId: string;
  scope: Scope;
  modelIds?: string[];
  externalAccountRef?: string;
  /** Configured CPA inference prefix. */
  routeAccount?: string;
  /** Pairing state: 'paired' needs explicit evidence (config pin/prefix); never inferred from order/email/name. */
  pairing?: 'paired' | 'pending';
}

export type HeaderValue = { literal: string } | { credentialRef: CredentialRef; prefix?: string };
export interface QuerySpec {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, HeaderValue>;
  body?: unknown;
  networkProfileRef?: string;
  allowedOrigins: string[];
}
export interface RefreshPolicy {
  intervalMs: number; timeoutMs: number;
  minManualIntervalMs: number;
  freshForMs: number; maxStaleMs: number;
  retry: { attempts: number; baseDelayMs: number };
}
/** Plan §3.2 defaults for newly created connectors; imported legacy connectors keep their own cache/timeout. */
export const DEFAULT_REFRESH: RefreshPolicy = { intervalMs: 300_000, timeoutMs: 15_000, minManualIntervalMs: 10_000, freshForMs: 300_000, maxStaleMs: 3_600_000, retry: { attempts: 3, baseDelayMs: 1_000 } };

/** Parser ids implemented in P1. custom-json and magpie are phase 2/3. */
export type ParserId = 'cpa' | 'codex-pool-snapshot' | 'newapi-balance' | 'official-openai-codex' | 'official-anthropic' | 'official-deepseek' | 'official-devin' | 'official-kimi' | 'official-glm' | 'official-minimax' | 'official-google-antigravity' | 'official-xiaomi' | 'legacy-cpa-file';
export interface QuotaConnector {
  id: string;
  sourceId: string;
  parser: { id: ParserId | string; version: number; apiProfile?: string }; // cpa: 'v8' | 'v0-compat'; newapi-balance: 'account' | 'token'
  enabled: boolean;
  query: QuerySpec[];
  managementCredentialRef?: CredentialRef;
  bindingIds: string[];
  refresh: RefreshPolicy;
  parserOptions?: Record<string, string | number | boolean>;
}

export type AmountUnit =
  | { unit: 'money'; currency: string }
  | { unit: 'points'; label: string }
  | { unit: 'tokens' | 'requests'; label?: string };
export interface QuotaBase {
  id: string; // stable: connector + binding + metric + window
  connectorId: string; bindingId: string;
  metricId: string;
  scope: Scope;
  sourceKind: QuotaSourceKind;
  budgetOwner?: 'official' | 'gateway' | 'relay';
  updatedAt: number | null;
  fetchedAt: number;
  stale: boolean;
  staleReason?: 'age' | 'refresh-failed' | 'upstream-cached' | 'window-ended';
  window?: { id: string; label: string; startAt?: number; endAt?: number };
  resetAt?: number;
  modelIds?: string[];
  provenance: 'reported' | 'estimated';
  evidenceRef?: string;
}
export type QuotaSnapshot = QuotaBase & (
  | { kind: 'balance'; denomination: AmountUnit; remaining: number; limit?: number; expiresAt?: number;
      group?: { id: string; name?: string };
      multiplier?: { value: number; appliesTo: 'group' | 'model' | 'token'; modelId?: string; basis: string; origin: 'reported' | 'configured' };
      equivalent?: { value: number; basis: string } }
  | { kind: 'ratio'; denomination: { unit: 'percent' }; remainingPercent: number; usedPercent?: number }
  | { kind: 'usage'; denomination: AmountUnit; used: number; coverage: 'upstream-total' | 'gateway-only' | 'local-only' }
);
export type QuotaDenial = 'auth-required' | 'forbidden' | 'account-unmatched';
export type QueryFailure = 'not-configured' | 'unsupported' | QuotaDenial | 'rate-limited' | 'network' | 'timeout' | 'schema-mismatch' | 'not-reported';
export interface QuotaReadResult {
  state: 'ready' | 'partial' | 'unavailable';
  snapshots: QuotaSnapshot[];
  checkedAt: number;
  failures: Array<{ bindingId?: string; metricId?: string; reason: QueryFailure }>;
  unbounded?: Array<{ bindingId: string; metricId: string; scope: Scope; updatedAt: number | null; stale: boolean; expiresAt?: number }>;
}

export interface AccountDiscovery {
  accounts: Array<{ externalRef: string; name?: string; upstream?: string; state: 'available' | 'sign-in-required' | 'disabled' | 'unknown' }>;
}
export interface ParserContext {
  connector: Readonly<QuotaConnector>;
  bindings: readonly QuotaBinding[];
  now: number;
  signal: AbortSignal;
  /** Publish a confirmed binding denial before another binding in the same parser awaits I/O. */
  reportDenial?(bindingId: string, reason: QuotaDenial): void;
  /** Host-injected: resolves credential refs into headers, validates destination, bounds body, redacts errors. */
  request(queryId: number, params?: Record<string, string>, body?: unknown): Promise<{ status: number; body: unknown; receivedAt: number }>;
  /** Host-owned local quota data. A connector cannot select a file or pass credentials. */
  codexPoolSnapshot?(): Promise<unknown>;
  /**
   * Official/legacy adapters only (fixed upstream URLs in code): backend-resolved access for the bound
   * account via the existing native/credentials owner (accounts.ts accountAccess). Never projected.
   */
  access?(options?: { refresh?: boolean }): Promise<{ token: string; source: string; expires?: number; projectId?: string; userAgent?: string } | undefined>;
  /** Network fetch for official adapters (proxy-aware); custom/gateway parsers must use request(). */
  fetch?: typeof fetch;
  /** Backend-only legacy binding fields (region, billing baseline) and credential resolver for management refs. */
  legacy?: { binding?: Record<string, unknown>; resolveCredential?(ref: CredentialRef): Promise<string | undefined> };
}
export interface QuotaParser {
  id: string; version: number;
  supportedProfiles: string[];
  validate(connector: QuotaConnector): { errors: string[] };
  discover?(ctx: ParserContext): Promise<AccountDiscovery>;
  read(ctx: ParserContext): Promise<QuotaReadResult>;
}

/**
 * Module ownership / export names (P1):
 *  - src/provider-access.ts: compileProviderAccess(input: ProviderAccessInput): ProviderAccessModel;
 *    validateProviderAccess(value: unknown): string[]; projectLegacy(model): legacy accounts/quotaCards view (round-trip).
 *  - src/quota-parsers/index.ts: QUOTA_PARSERS, getQuotaParser(id, version): QuotaParser | undefined.
 *  - src/quota-service.ts: createQuotaService(...) — refresh, inflight coalescing, freshness, revision.
 *  - src/client/quota-store.ts: shared browser store (poll/visibility/refresh) for all quota panels.
 */
export interface ProviderAccessInput {
  providerAccess?: unknown; // persisted providerAccess.version:1, preferred when valid
  accounts: ReadonlyArray<Record<string, unknown> & { id: string; provider?: string; routeAccount?: string }>;
  relayDirectoryAccounts: ReadonlyArray<Record<string, unknown> & { id: string; provider: string }>;
  quotaCards: unknown; // legacy Record<accountId, {name?, threshold, hidden?}>
  providerIds: readonly string[]; // registered native providers
}
/** Compiled provider-access view consumed by the QuotaService and UI projections. */
export interface ProviderAccessModel {
  version: 1;
  origin: 'configured' | 'legacy-projection';
  sources: ProviderSource[];
  bindings: QuotaBinding[];
  connectors: QuotaConnector[];
  /** Typed preferences (plan §3.3 QuotaPreference) keyed by `${bindingId}:${metricId}` or legacy card id. */
  preferences: QuotaPreferenceV1[];
  /** Items the migration could not map with certainty (mixed/unknown units, unpaired CPA cards…). */
  pending: Array<{ ref: string; reason: 'unpaired-account' | 'unknown-unit' | 'directory-only' | 'unsupported-parser' | 'invalid'; detail?: string }>;
}
export interface QuotaPreferenceV1 {
  bindingId: string; metricId?: string; legacyCardId?: string;
  name?: string; hidden?: boolean;
  notificationsEnabled?: boolean;
  threshold?:
    | { kind: 'balance'; below: number; denomination: AmountUnit }
    | { kind: 'ratio'; belowPercent: number; windowId?: string }
    | { kind: 'usage'; above: number; denomination: AmountUnit; windowId?: string };
}

/**
 * Browser projection (plan §6.2). Whitelisted fields only: no externalAccountRef, endpoint,
 * credentialRef, evidenceRef or raw upstream errors. Produced by the backend card projection,
 * consumed by the shared client quota store (console panel, accounts page, expert page).
 */
type BrowserMetric<T extends QuotaSnapshot> = T extends unknown
  ? Omit<T, 'evidenceRef' | 'scope'> & {
      scope: { kind: Scope['kind'] };
      /** Host-computed deadlines; clients may age or hide values, never extend freshness. */
      freshUntil?: number;
      staleUntil?: number;
    }
  : never;
export type QuotaMetricView = BrowserMetric<QuotaSnapshot>;
export interface QuotaWindowView {
  id: string;
  label: string;
  used?: number;
  limit?: number;
  percent?: number;
  resetAt?: number;
  state: 'ready' | 'stale' | 'unavailable';
  durationSeconds?: number;
  unit?: AmountUnit | { unit: 'percent' };
  modelIds?: string[];
}
export interface QuotaAccountReadings {
  accountId?: string;
  scope: Scope['kind'];
  billingKind: 'subscription' | 'metered' | 'unknown';
  windows: QuotaWindowView[];
  balances: Array<{ id: string; remaining: number; unit: AmountUnit; expiresAt?: number; stale: boolean }>;
  failures: Array<{ metricId?: string; reason: QueryFailure }>;
}
export type QuotaConfiguration = { configured: true; configuredReason?: never } | {
  configured: false;
  configuredReason: 'source-disabled' | 'connector-disabled' | 'no-credential' | 'credential-pending' | 'pairing-pending';
};
export interface QuotaCardView {
  id: string; // stable card id: legacy account id for imported cards, otherwise bindingId
  bindingId: string; // local opaque preference target, available even without numeric metrics
  /** Exact Provider Access source identity; absent on source-only placeholders and older Hosts. */
  sourceId?: string;
  /** Account scope or token scope with a declared account; never inferred from a group. */
  accountId?: string;
  configured?: boolean;
  configuredReason?: QuotaConfiguration['configuredReason'];
  provider: string; // native route id used for display name only
  sourceName: string;
  name: string;
  routeAccount?: string;
  pairing?: 'paired' | 'pending';
  hidden: boolean;
  notificationsEnabled: boolean;
  /** Source-only placeholders expose no editable binding, threshold or numerical quota. */
  readOnly?: boolean;
  detail?: 'agyQuotaUnknown';
  threshold?: QuotaPreferenceV1['threshold'];
  /** not-configured: no connector; unavailable: last read failed and no retained value within maxStaleMs. */
  state: 'ready' | 'partial' | 'unavailable' | 'not-configured';
  failure?: QueryFailure;
  checkedAt?: number;
  /** Primary metric id chosen by backend (ratio: minimum remaining among applicable windows). */
  primaryMetricId?: string;
  metrics: QuotaMetricView[];
  /** Additive B-3 fields; absent only on responses from older Hosts. */
  readings?: QuotaAccountReadings;
  unbounded: Array<{ metricId: string; scopeKind: Scope['kind']; updatedAt: number | null; stale: boolean; freshUntil?: number; staleUntil?: number }>;
}
/** RPC vsp-providers.quotaCards / vsp-providers.refreshQuota response. */
export interface QuotaCardsResponse {
  revision: number; // Settings revision for saveQuotaCards CAS
  quotaRevision: number; // increments whenever any snapshot/state changes; clients poll and compare
  preferences: unknown; // persisted quotaCards value (legacy shape stays readable)
  cards: QuotaCardView[];
  now: number; // host clock for client freshness display
  /** Latest successful sample exposed by a visible card; null before the first reading. */
  snapshotUpdatedAt?: number | null;
  /** True when any displayed reading is stale, or no sample is available. */
  snapshotStale?: boolean;
}
