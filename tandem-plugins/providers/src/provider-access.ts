import { isCpaAccount, isCpaClaudePool } from './cpa-account.js';
import type { AccountBinding } from './accounts.js';
import { relayQuotaQueries, type RelayUsageConfig } from './relay-usage.js';
import {
  DEFAULT_REFRESH, type ProviderAccessInput as AccessInput, type ProviderAccessModel as AccessModel,
  type ProviderSource, type QuotaBinding, type QuotaConnector, type RefreshPolicy, type Protocol,
} from './quota-types.js';

/** Backend-only reversible migration record. Contains references, never credential contents. */
export interface LegacyProviderAccess {
  accounts: AccessInput['accounts'];
  relayDirectoryAccounts: AccessInput['relayDirectoryAccounts'];
  quotaCards: unknown;
}
export type ProviderAccessInput = AccessInput & { usageCacheSeconds?: number; refresh?: Partial<RefreshPolicy> };
export type ProviderAccessModel = AccessModel & { legacy?: LegacyProviderAccess };
export type { ProviderSource, QuotaBinding, QuotaConnector } from './quota-types.js';

/** Resolve a provider's quota bindings and the inference connections through which it uses them.
 * @param model - configured provider access.
 * @param provider - native provider ID.
 * @param normalize - maps historical provider IDs to registered IDs.
 * @returns binding/connector pairs with only the connections for this provider.
 */
export function providerQuotaBindings(model: ProviderAccessModel | undefined, provider: string, normalize = (id: string) => id) {
  if (!model) return [];
  return model.bindings.flatMap(binding => {
    const source = model.sources.find(source => source.id === binding.sourceId);
    const connector = model.connectors.find(connector => connector.id === binding.connectorId);
    if (!source || !connector) return [];
    const connections = source.inference.filter(connection => binding.connectionIds.includes(connection.connectionId) && normalize(connection.provider) === provider);
    if (!connections.length && !(normalize(source.id) === provider && !binding.connectionIds.length)) return [];
    return [{ binding, connector, connections }];
  });
}

function isCpaConnector(connector: QuotaConnector): boolean {
  return connector.parser.id === 'cpa' || connector.parser.id === 'legacy-cpa-file';
}

/** Find CPA declarations owned by a provider, or by the shared pool if it participates and has none of its own.
 * @param accounts - legacy account declarations.
 * @param access - configured typed quota bindings, when enabled.
 * @param provider - native provider ID.
 * @param poolProviders - explicit pool membership, or null/undefined for legacy alias defaults.
 * @param normalize - maps historical provider IDs to registered IDs.
 * @returns owned rows for editing and effective route accounts for dispatch.
 */
export function providerCpaAccounts(accounts: readonly AccountBinding[], access: ProviderAccessModel | undefined,
  provider: string, poolProviders?: readonly string[] | null, normalize = (id: string) => id) {
  const owned = (id: string) => ({
    legacy: accounts.filter(account => normalize(account.provider ?? account.id) === id && isCpaAccount(account.routeAccount)),
    typed: providerQuotaBindings(access, id, normalize).filter(({ binding, connector }) => isCpaConnector(connector)
      && (binding.routeAccount || binding.pairing)),
  });
  const direct = owned(provider);
  const member = poolProviders?.some(id => normalize(id) === provider) ?? isCpaClaudePool(provider);
  const sharedProvider = normalize('claude-cpa');
  const effective = member && provider !== sharedProvider && !direct.legacy.length && !direct.typed.length ? owned(sharedProvider) : direct;
  const routeAccounts = [...new Set((effective.typed.length
    ? effective.typed.filter(({ binding }) => binding.pairing !== 'pending').map(({ binding }) => binding.routeAccount)
    : effective.legacy.map(account => account.routeAccount)).filter(isCpaAccount))];
  return { direct, routeAccounts, hasBindings: effective.typed.length > 0 || effective.legacy.length > 0 };
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const strings = (value: unknown): string[] => list(value).filter((item): item is string => typeof item === 'string');
const stableId = (kind: string, id: string): string => `legacy:${kind}:${encodeURIComponent(id)}`;
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_FIELD = /^(?:api[-_]?key|key|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|auth|bearer|authorization|proxy[-_]?authorization|management[-_]?key|management[-_]?token|credential|credentials|cookie|set-cookie|x[-_].*(?:key|token|secret|auth|cookie))$/i;
const OFFICIAL_PARSERS: Record<string, string> = {
  'openai-codex': 'official-openai-codex', anthropic: 'official-anthropic',
  deepseek: 'official-deepseek', 'deepseek-official': 'official-deepseek', 'kimi-coding': 'official-kimi',
  'zai-coding-cn': 'official-glm', 'minimax-cn': 'official-minimax', devin: 'official-devin',
  antigravity: 'official-google-antigravity', 'xiaomi-token-plan-cn': 'official-xiaomi',
};
const RATIO = new Set(['openai-codex', 'codex', 'anthropic', 'claude-cpa', 'devin', 'kimi-coding', 'zai-coding-cn', 'minimax-cn', 'antigravity']);
const PROTOCOLS = new Set<Protocol>(['native', 'openai-responses', 'openai-chat-completions', 'anthropic-messages', 'google-gemini']);

/** Shared by configured and legacy readers. Errors never include offending values. */
function validateSecrets(value: unknown, errors: string[], path = 'providerAccess', seen = new Set<object>()): void {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) { errors.push(`${path}: cyclic configuration`); return; }
  seen.add(value);
  if (Array.isArray(value)) value.forEach((item, index) => validateSecrets(item, errors, `${path}[${index}]`, seen));
  else for (const [key, item] of Object.entries(value)) {
    const at = `${path}.${key}`;
    // Secret headers are allowed only as a structured credential reference, never a literal.
    if (SECRET_FIELD.test(key) && !(path.endsWith('.headers') && record(item) && typeof item.credentialRef === 'string' && !Object.hasOwn(item, 'literal'))) errors.push(`${at}: plaintext secret field is forbidden; use credentialRef`);
    if (/credentialRef$/i.test(key) && (typeof item !== 'string' || !REF_PATTERN.test(item))) errors.push(`${at}: invalid credential reference`);
    if (key === 'credentialFile' && (typeof item !== 'string' || !(path.endsWith('.parserOptions') || /(?:^|\.)legacy\.accounts\[\d+\]$/.test(path)))) errors.push(`${at}: credentialFile is only a backend compatibility path reference`);
    if (['url', 'endpoint', 'baseURL', 'baseUrl'].includes(key) && typeof item === 'string' && item) {
      try {
        const url = new URL(item);
        if (!['http:', 'https:'].includes(url.protocol)) errors.push(`${at}: URL must use http or https`);
        if (url.username || url.password || [...url.searchParams.keys()].some(name => SECRET_FIELD.test(name))) errors.push(`${at}: URL credentials are forbidden`);
      } catch { errors.push(`${at}: invalid URL`); }
    }
    validateSecrets(item, errors, at, seen);
  }
  seen.delete(value);
}

/** Validate identities and reciprocal references, without resolving credentials or touching files. */
export function validateProviderAccess(value: unknown): string[] {
  const errors: string[] = [];
  validateSecrets(value, errors);
  if (!record(value) || value.version !== 1) return [...errors, 'providerAccess.version must be 1'];
  for (const field of ['sources', 'bindings', 'connectors']) if (!Array.isArray(value[field])) errors.push(`${field} must be an array`);
  if (errors.length && !['sources', 'bindings', 'connectors'].every(field => Array.isArray(value[field]))) return errors;
  const entityIds = new Set<string>();
  const index = (items: unknown[], key: string, name: string): Map<string, RecordValue> => {
    const result = new Map<string, RecordValue>();
    for (const item of items) {
      if (!record(item) || !text(item[key])) { errors.push(`${name}: missing ${key}`); continue; }
      const id = item[key] as string;
      if (entityIds.has(id)) errors.push(`${name}: duplicate id ${id}`);
      entityIds.add(id);
      result.set(id, item);
    }
    return result;
  };
  const sources = index(list(value.sources), 'id', 'sources');
  const bindings = index(list(value.bindings), 'id', 'bindings');
  const connectors = index(list(value.connectors), 'id', 'connectors');
  const connections = new Map<string, { sourceId: string; item: RecordValue }>();
  const accounts = new Set<string>();
  const requireArray = (item: RecordValue, field: string, at: string): void => { if (!Array.isArray(item[field])) errors.push(`${at}.${field} must be an array`); };
  const refs = (item: RecordValue, field: string, at: string): string[] => {
    requireArray(item, field, at);
    const ids = strings(item[field]);
    if (ids.length !== list(item[field]).length || new Set(ids).size !== ids.length) errors.push(`${at}.${field}: invalid or duplicate references`);
    return ids;
  };
  for (const [id, source] of sources) {
    requireArray(source, 'inference', id); requireArray(source, 'accounts', id);
    if (!['official', 'gateway', 'relay', 'custom'].includes(String(source.kind))) errors.push(`${id}: invalid source kind`);
    if (typeof source.enabled !== 'boolean') errors.push(`${id}: enabled must be boolean`);
    for (const account of list(source.accounts)) {
      if (!record(account) || !text(account.id)) { errors.push(`${id}: invalid account`); continue; }
      if (accounts.has(account.id as string)) errors.push(`${id}: duplicate account id`);
      accounts.add(account.id as string);
    }
    for (const connection of list(source.inference)) {
      if (!record(connection) || !text(connection.connectionId)) { errors.push(`${id}: invalid connection`); continue; }
      const connectionId = connection.connectionId as string;
      if (entityIds.has(connectionId)) errors.push(`${id}: duplicate connection id ${connectionId}`);
      entityIds.add(connectionId);
      connections.set(connectionId, { sourceId: id, item: connection });
      if (!text(connection.provider) || !text(connection.adapterOwner) || typeof connection.endpoint !== 'string' || !PROTOCOLS.has(connection.protocol as Protocol)) errors.push(`${connectionId}: invalid connection metadata`);
      requireArray(connection, 'modelIds', connectionId);
      for (const bindingId of refs(connection, 'quotaBindingIds', connectionId)) {
        const binding = bindings.get(bindingId);
        if (!binding || binding.sourceId !== id || !strings(binding.connectionIds).includes(connectionId)) errors.push(`${connectionId}: invalid binding reference ${bindingId}`);
      }
    }
    for (const connectorId of refs(source, 'quotaConnectorIds', id)) if (connectors.get(connectorId)?.sourceId !== id) errors.push(`${id}: invalid connector reference ${connectorId}`);
  }
  const routeAccounts = new Set<string>(), uniqueBindings = new Set<string>();
  for (const [id, binding] of bindings) {
    const source = sources.get(String(binding.sourceId)), connector = connectors.get(String(binding.connectorId));
    if (!source || !connector || connector.sourceId !== binding.sourceId || !strings(connector.bindingIds).includes(id)) errors.push(`${id}: invalid source/connector reference`);
    for (const connectionId of refs(binding, 'connectionIds', id)) {
      const connection = connections.get(connectionId);
      if (!connection || connection.sourceId !== binding.sourceId || !strings(connection.item.quotaBindingIds).includes(id)) errors.push(`${id}: invalid connection reference ${connectionId}`);
    }
    const scope = binding.scope;
    if (!record(scope) || !['account', 'token', 'group'].includes(String(scope.kind)) || scope.kind === 'account' && !text(scope.accountId) || scope.kind === 'token' && !text(scope.tokenId) || scope.kind === 'group' && !text(scope.groupId)) errors.push(`${id}: invalid scope`);
    else {
      const sourceAccountIds = new Set(list(source?.accounts).filter(record).map(account => account.id));
      for (const accountId of [scope.accountId, ...strings(scope.accountIds)].filter(item => item !== undefined)) if (!sourceAccountIds.has(accountId)) errors.push(`${id}: scope account reference not in source`);
      const scopeIdentity = scope.kind === 'account' ? ['account', scope.accountId] : scope.kind === 'token' ? ['token', scope.accountId ?? null, scope.tokenId] : ['group', scope.groupId, [...strings(scope.accountIds)].sort()];
      const key = JSON.stringify([binding.connectorId, scopeIdentity, binding.routeAccount ?? null]);
      if (uniqueBindings.has(key)) errors.push(`${id}: duplicate connector/scope/routeAccount binding`);
      uniqueBindings.add(key);
    }
    if (binding.routeAccount !== undefined) {
      if (!text(binding.routeAccount)) errors.push(`${id}: invalid routeAccount`);
      else if (routeAccounts.has(binding.routeAccount as string)) errors.push(`${id}: duplicate routeAccount`);
      routeAccounts.add(binding.routeAccount as string);
      if (binding.pairing === 'pending') errors.push(`${id}: pending binding cannot declare routeAccount`);
    }
    if (binding.pairing === 'paired' && !text(binding.routeAccount)) errors.push(`${id}: paired binding requires explicit routeAccount`);
  }
  for (const [id, connector] of connectors) {
    if (!sources.has(String(connector.sourceId)) || !strings(sources.get(String(connector.sourceId))?.quotaConnectorIds).includes(id)) errors.push(`${id}: invalid source reference`);
    if (!record(connector.parser) || !text(connector.parser.id) || !Number.isInteger(connector.parser.version) || (connector.parser.version as number) < 1) errors.push(`${id}: invalid parser`);
    if (typeof connector.enabled !== 'boolean') errors.push(`${id}: enabled must be boolean`);
    for (const bindingId of refs(connector, 'bindingIds', id)) if (bindings.get(bindingId)?.connectorId !== id || bindings.get(bindingId)?.sourceId !== connector.sourceId) errors.push(`${id}: invalid binding reference ${bindingId}`);
    requireArray(connector, 'query', id);
    for (const query of list(connector.query)) {
      if (!record(query) || !text(query.url) || !['GET', 'POST'].includes(String(query.method)) || !record(query.headers) || !Array.isArray(query.allowedOrigins)) { errors.push(`${id}: invalid query`); continue; }
      for (const header of Object.values(query.headers)) if (!record(header) || (typeof header.literal === 'string') === (typeof header.credentialRef === 'string')) errors.push(`${id}: invalid header value`);
    }
    const refresh = connector.refresh;
    if (!record(refresh) || ['intervalMs', 'timeoutMs', 'minManualIntervalMs', 'freshForMs', 'maxStaleMs'].some(key => typeof refresh[key] !== 'number' || !Number.isFinite(refresh[key]) || (refresh[key] as number) < 0) || !record(refresh.retry) || !Number.isInteger(refresh.retry.attempts) || (refresh.retry.attempts as number) < 1 || typeof refresh.retry.baseDelayMs !== 'number' || refresh.retry.baseDelayMs < 0) errors.push(`${id}: invalid refresh policy`);
  }
  if (value.preferences !== undefined && !Array.isArray(value.preferences)) errors.push('preferences must be an array');
  for (const preference of list(value.preferences)) if (!record(preference) || !bindings.has(String(preference.bindingId))) errors.push('preference: invalid binding reference');
  if (value.pending !== undefined && !Array.isArray(value.pending)) errors.push('pending must be an array');
  return errors;
}

function protocol(value: unknown): Protocol {
  if (PROTOCOLS.has(value as Protocol)) return value as Protocol;
  return 'native';
}
function kind(provider: string, cpa: boolean): ProviderSource['kind'] {
  return OFFICIAL_PARSERS[provider] ? 'official' : cpa ? 'gateway' : 'relay';
}
function connection(account: RecordValue, connectionId: string, provider: string): ProviderSource['inference'][number] {
  return {
    connectionId, provider, endpoint: text(account.baseURL) ?? text(account.endpoint) ?? '',
    protocol: protocol(account.protocol), adapterOwner: text(account.adapterOwner) ?? provider,
    ...(text(account.credentialRef) ? { credentialRef: account.credentialRef as string } : {}),
    authOwner: account.credentialRef ? 'credentials' : provider === 'claude-cpa' ? 'external-gateway' : 'native',
    modelIds: list(account.models).flatMap(item => record(item) && text(item.id) ? [item.id as string] : typeof item === 'string' ? [item] : []),
    quotaBindingIds: [],
  };
}

/**
 * New config wins only when valid. Projection is pure and deterministic; no auth file is opened.
 * Imports preserve the caller's usageCacheSeconds as interval AND freshness. Without that legacy
 * setting, DEFAULT_REFRESH applies; refresh overrides allow the caller to retain legacy timeouts.
 */
/** A valid authoritative model does not need legacy directory discovery. */
export function configuredProviderAccess(value: unknown): ProviderAccessModel | undefined {
  if (value === undefined || validateProviderAccess(value).length !== 0) return undefined;
  const configured = structuredClone(value) as ProviderAccessModel;
  return { ...configured, version: 1, origin: 'configured', preferences: configured.preferences ?? [], pending: configured.pending ?? [] };
}
export function compileProviderAccess(input: ProviderAccessInput): ProviderAccessModel {
  const configured = configuredProviderAccess(input.providerAccess);
  if (configured) return configured;
  const legacy: LegacyProviderAccess = structuredClone({ accounts: input.accounts, relayDirectoryAccounts: input.relayDirectoryAccounts, quotaCards: input.quotaCards });
  const secretErrors: string[] = [];
  validateSecrets(legacy, secretErrors, 'legacy');
  if (secretErrors.length) throw new Error(secretErrors.join('; '));
  const model: ProviderAccessModel = { version: 1, origin: 'legacy-projection', sources: [], bindings: [], connectors: [], preferences: [], pending: [], legacy };
  if (input.providerAccess !== undefined) model.pending.push({ ref: 'providerAccess', reason: 'invalid', detail: 'Invalid providerAccess; using legacy projection.' });
  const refresh: RefreshPolicy = {
    ...structuredClone(DEFAULT_REFRESH),
    ...(typeof input.usageCacheSeconds === 'number' && Number.isFinite(input.usageCacheSeconds) && input.usageCacheSeconds >= 0 ? { intervalMs: input.usageCacheSeconds * 1000, freshForMs: input.usageCacheSeconds * 1000 } : {}),
    ...input.refresh,
  };
  const byAccount = new Map<string, QuotaBinding>();
  for (const account of input.accounts) {
    const provider = text(account.provider) ?? account.id;
    const sourceId = stableId('source', account.id), connectionId = stableId('connection', account.id);
    const connectorId = stableId('connector', account.id), bindingId = stableId('binding', account.id);
    const relayQuota = record(account.relayUsage) && text(account.relayUsage.baseUrl) ? account.relayUsage as unknown as RelayUsageConfig : undefined;
    const cpa = provider === 'claude-cpa' || Boolean(text(account.routeAccount));
    const sourceKind = relayQuota ? 'relay' : kind(provider, cpa);
    const source: ProviderSource = {
      id: sourceId, kind: sourceKind, name: text(account.label) ?? provider, enabled: true,
      deployment: sourceKind === 'official' ? 'native' : 'external',
      inference: [connection(account, connectionId, provider)],
      accounts: [{ id: account.id, name: text(account.label) ?? account.id, ...(text(account.externalAccountRef) ? { externalAccountRef: account.externalAccountRef as string } : {}) }],
      quotaConnectorIds: [connectorId], legacyRefs: { accountIds: [account.id], relayEntryIds: [] },
    };
    const accountProfile = !!text(account.managementCredentialRef);
    const relayUsage = relayQuota;
    const endpoint = relayUsage?.baseUrl ?? source.inference[0]?.endpoint;
    const relayRef = text(account.managementCredentialRef) ?? text(account.credentialRef);
    const relay = source.kind === 'relay';
    const parser = relay ? 'newapi-balance' : cpa ? 'legacy-cpa-file' : OFFICIAL_PARSERS[provider] ?? 'legacy-cpa-file';
    const supported = relay ? !!relayRef : cpa ? !!text(account.credentialFile) : !!OFFICIAL_PARSERS[provider] || !!text(account.credentialFile);
    const binding: QuotaBinding = {
      id: bindingId, sourceId, connectionIds: [connectionId], connectorId,
      scope: relay && !accountProfile ? { kind: 'token', accountId: account.id, tokenId: stableId('token', account.id) } : { kind: 'account', accountId: account.id },
      ...(text(account.externalAccountRef) ? { externalAccountRef: account.externalAccountRef as string } : {}),
      ...(cpa ? text(account.routeAccount) ? { routeAccount: account.routeAccount, pairing: 'paired' } : { pairing: 'pending' } : {}),
    };
    if (cpa && !binding.routeAccount) model.pending.push({ ref: account.id, reason: 'unpaired-account' });
    if (!supported || parser === 'official-xiaomi') model.pending.push({ ref: account.id, reason: 'unsupported-parser' });
    const parserOptions: Record<string, string | number | boolean> = { legacyAccountId: account.id, provider };
    for (const field of ['region', 'poolPriority', 'billingMultiplier', 'initialBalanceUSD', 'billingBaselineUsedUSD', 'billingKeyFingerprint', 'credentialFile']) {
      const value = account[field];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') parserOptions[field] = value;
    }
    if (relayUsage) for (const [field, value] of Object.entries(relayUsage)) {
      if (!['baseUrl', 'managementUserId', 'managementUserIdHeader'].includes(field) && ['number', 'string', 'boolean'].includes(typeof value)) parserOptions[field] = value;
    }
    let query: QuotaConnector['query'] = [];
    if (relay && endpoint && relayRef) {
      try { query = relayQuotaQueries(relayUsage ?? { baseUrl: endpoint }, accountProfile ? 'account' : 'token', relayRef); }
      catch { model.pending.push({ ref: account.id, reason: 'invalid', detail: 'Invalid relay quota endpoint or options.' }); }
    }
    const connector: QuotaConnector = {
      id: connectorId, sourceId, parser: { id: parser, version: 1, ...(relay ? { apiProfile: accountProfile ? 'account' : 'token' } : {}) },
      enabled: supported && parser !== 'official-xiaomi', query,
      ...(accountProfile ? { managementCredentialRef: account.managementCredentialRef as string } : relay && text(account.credentialRef) ? { managementCredentialRef: account.credentialRef as string } : {}),
      bindingIds: [bindingId], refresh: structuredClone(refresh), parserOptions,
    };
    source.inference[0]!.quotaBindingIds.push(bindingId);
    model.sources.push(source); model.bindings.push(binding); model.connectors.push(connector); byAccount.set(account.id, binding);
  }
  const directoryGroups = new Map<string, ProviderSource>();
  const directoryGroup = (entry: AccessInput['relayDirectoryAccounts'][number]): string => text(entry.relayGroupId) ? `group:${entry.relayGroupId}` : text(entry.baseURL) ? `endpoint:${entry.baseURL}` : `provider:${entry.provider}`;
  for (const entry of input.relayDirectoryAccounts) {
    // Explicit site group wins. URL grouping never merges quota scopes or credentials.
    const group = directoryGroup(entry);
    let source = directoryGroups.get(group);
    if (!source) {
      // Anchor URL-grouped sites to an old entry id, not a mutable endpoint or display label.
      const anchor = text(entry.relayGroupId) ? `group:${entry.relayGroupId}` : `entry:${input.relayDirectoryAccounts.filter(item => directoryGroup(item) === group).map(item => item.id).sort()[0]}`;
      source = { id: stableId('directory-source', anchor), kind: 'relay', name: text(entry.relayName) ?? text(entry.displayName) ?? text(entry.relayGroupId) ?? text(entry.baseURL) ?? entry.provider, enabled: false, deployment: 'external', inference: [], accounts: [], quotaConnectorIds: [], legacyRefs: { accountIds: [], relayEntryIds: [] } };
      directoryGroups.set(group, source); model.sources.push(source);
    }
    source.inference.push(connection(entry, stableId('directory-connection', entry.id), entry.provider));
    source.legacyRefs!.relayEntryIds.push(entry.id);
    if (input.providerIds.includes(entry.provider)) source.enabled = true;
    else model.pending.push({ ref: entry.id, reason: 'directory-only' });
  }
  if (record(input.quotaCards)) for (const [id, value] of Object.entries(input.quotaCards)) {
    const binding = byAccount.get(id), account = input.accounts.find(item => item.id === id);
    if (!binding || !account || !record(value)) { model.pending.push({ ref: id, reason: 'unknown-unit', detail: 'Legacy card has no unambiguous account binding.' }); continue; }
    const provider = text(account.provider) ?? account.id;
    const preference: ProviderAccessModel['preferences'][number] = {
      bindingId: binding.id, legacyCardId: id,
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.hidden === 'boolean' ? { hidden: value.hidden } : {}), notificationsEnabled: true,
    };
    if (typeof value.threshold === 'number' && Number.isFinite(value.threshold) && RATIO.has(provider)) preference.threshold = { kind: 'ratio', belowPercent: value.threshold };
    else if (typeof value.threshold === 'number' && Number.isFinite(value.threshold) && record(account.relayUsage) && account.relayUsage.currency === 'USD') preference.threshold = { kind: 'balance', below: value.threshold, denomination: { unit: 'money', currency: 'USD' } };
    else {
      // DeepSeek is multi-currency; no USD guess. Keep the original threshold in legacy until
      // a denomination is explicitly bound. Generic New API sites have the same uncertainty.
      preference.notificationsEnabled = false;
      model.pending.push({ ref: id, reason: 'unknown-unit', detail: 'Original threshold preserved in legacy.quotaCards; confirm metric and denomination.' });
    }
    model.preferences.push(preference);
  }
  const errors = validateProviderAccess(model);
  if (errors.length) throw new Error(errors.join('; '));
  return model;
}

/** Exact original view for legacy imports, not a second writable configuration owner. */
export function projectLegacy(model: ProviderAccessModel): LegacyProviderAccess {
  if (model.legacy) return structuredClone(model.legacy);
  const accounts: Array<RecordValue & { id: string; provider?: string; routeAccount?: string }> = [];
  const quotaCards: RecordValue = {};
  for (const source of model.sources) for (const account of source.accounts) {
    const binding = model.bindings.find(item => item.sourceId === source.id && 'accountId' in item.scope && item.scope.accountId === account.id);
    const connector = model.connectors.find(item => item.id === binding?.connectorId);
    const inference = source.inference.find(item => binding?.connectionIds.includes(item.connectionId));
    accounts.push({ id: account.id, ...(inference ? { provider: inference.provider, ...(inference.credentialRef ? { credentialRef: inference.credentialRef } : {}) } : {}), label: account.name, ...(binding?.routeAccount ? { routeAccount: binding.routeAccount } : {}), ...connector?.parserOptions, ...(connector?.managementCredentialRef ? { managementCredentialRef: connector.managementCredentialRef } : {}) });
  }
  for (const preference of model.preferences) {
    const threshold = preference.threshold;
    quotaCards[preference.legacyCardId ?? preference.bindingId] = { ...(preference.name !== undefined ? { name: preference.name } : {}), ...(preference.hidden !== undefined ? { hidden: preference.hidden } : {}), ...(threshold ? { threshold: threshold.kind === 'ratio' ? threshold.belowPercent : threshold.kind === 'balance' ? threshold.below : threshold.above } : {}) };
  }
  return { accounts, relayDirectoryAccounts: [], quotaCards };
}
