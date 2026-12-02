/** Read and edit the quota binding associated with one native provider. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { SettingsConflictError, type SettingsPathOp } from '@deepseek-ai/dsh-settings';
import { isAccountId } from './account-id.js';
import { API_ENV, displayAccounts, type AccountBinding } from './accounts.js';
import type { ProviderBindingPatch, ProviderBindingView } from './console-v3-contract.js';
import { isCpaAccount, isCpaClaudePool } from './cpa-account.js';
import { compileProviderAccess, configuredProviderAccess, providerCpaAccounts, providerQuotaBindings, validateProviderAccess, type ProviderAccessModel } from './provider-access.js';
import type { QuotaBinding, QuotaConnector } from './quota-types.js';
import { relayQuotaQueries, relayQueryPaths, relayQueryURL } from './relay-usage.js';

type BindingCode = 'PROVIDER_BINDING_INVALID' | 'PROVIDER_BINDING_UNAVAILABLE' | 'PROVIDER_BINDING_CONFLICT'
  | 'PROVIDER_BINDING_LOCKED' | 'PROVIDER_BINDING_WRITE_FAILED' | 'PROVIDER_BINDING_INCONSISTENT';

export class ProviderBindingError extends HarnessError {
  constructor(code: BindingCode) { super(code, code); }
}

interface BindingSettings {
  value: unknown;
  revision: number;
  user?: unknown;
  writable: boolean;
  blockedPaths: readonly (readonly string[])[];
}

interface BindingOptions {
  read(): BindingSettings;
  mutate(ops: readonly SettingsPathOp[], revision: number): Promise<void>;
  credentials: Pick<CredentialProvider, 'describe' | 'set' | 'unset'>;
  providerIds(): readonly string[];
  inferenceRef(provider: string): string | undefined;
  useProviderAccess(): boolean;
  usageCacheSeconds: number;
  changed(accountIds: readonly string[], connectorIds: readonly string[]): void;
}

const RECORD_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;
const controls = /[\x00-\x1f\x7f]/u;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length ? value : undefined;
const invalid = (): never => { throw new ProviderBindingError('PROVIDER_BINDING_INVALID'); };
const hasOnly = (row: Record<string, unknown>, keys: readonly string[]) => Object.keys(row).every(key => keys.includes(key));
const accountProvider = (account: AccountBinding) => account.provider ?? account.id;
const hash = (provider: string) => createHash('sha256').update(provider).digest('hex').slice(0, 20);
const ownedRef = (provider: string) => 'PROVIDER_MGMT_' + provider.toUpperCase().replace(/[^A-Z0-9]/g, '_').slice(0, 60) + '_' + hash(provider).toUpperCase() + '_KEY';
const accountIdOf = (binding: QuotaBinding) => 'accountId' in binding.scope ? binding.scope.accountId : undefined;
const relayId = (provider: string) => 'provider-binding-' + hash(provider);
type TypedBinding = ReturnType<typeof providerQuotaBindings>[number];

function requestProvider(input: Record<string, unknown>): string {
  const id = input.providerId;
  return isAccountId(id) && !['constructor', 'prototype'].includes(id) ? id : invalid();
}

function parsePatch(value: unknown): ProviderBindingPatch {
  const input = record(value), providerId = requestProvider(input), { expectedRevision, kind } = input;
  if (!hasOnly(input, ['providerId', 'expectedRevision', 'kind', 'newapi', 'cpaPool'])
    || expectedRevision !== undefined && (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) return invalid();
  const common = { providerId, expectedRevision };
  if (kind === 'none' && input.newapi === undefined && input.cpaPool === undefined) return { ...common, kind };
  if (kind === 'newapi' && input.cpaPool === undefined) {
    const row = record(input.newapi), baseUrl = text(row.baseUrl)?.trim();
    const { billingMultiplier, clearManagementApiKey } = row;
    const managementUserId = text(row.managementUserId)?.trim(), managementApiKey = text(row.managementApiKey)?.trim();
    if (!hasOnly(row, ['baseUrl', 'billingMultiplier', 'managementUserId', 'managementApiKey', 'clearManagementApiKey'])
      || !baseUrl || controls.test(baseUrl)
      || billingMultiplier !== undefined && (typeof billingMultiplier !== 'number' || !Number.isFinite(billingMultiplier) || billingMultiplier <= 0 || billingMultiplier > 100)
      || row.managementUserId !== undefined && (!managementUserId || controls.test(managementUserId))
      || row.managementApiKey !== undefined && (!managementApiKey || controls.test(managementApiKey))
      || clearManagementApiKey !== undefined && typeof clearManagementApiKey !== 'boolean'
      || clearManagementApiKey && managementApiKey) return invalid();
    let normalized: string;
    try {
      normalized = new URL(baseUrl).href.replace(/\/+$/u, '');
      relayQueryURL(normalized, '/');
    } catch (_invalidUrl) { return invalid(); }
    return { ...common, kind, newapi: { baseUrl: normalized, billingMultiplier, managementUserId, managementApiKey, clearManagementApiKey } };
  }
  if (kind === 'cpa-pool' && input.newapi === undefined) {
    const row = record(input.cpaPool), routeAccounts = row.routeAccounts, snapshotPath = text(row.snapshotPath)?.trim();
    if (!hasOnly(row, ['routeAccounts', 'snapshotPath']) || !Array.isArray(routeAccounts) || !routeAccounts.length
      || !routeAccounts.every(isCpaAccount) || new Set(routeAccounts).size !== routeAccounts.length
      || row.snapshotPath !== undefined && (!snapshotPath || controls.test(String(row.snapshotPath)))) return invalid();
    return { ...common, kind, cpaPool: { routeAccounts, snapshotPath } };
  }
  return invalid();
}

function typedNewApi(provider: string, match: TypedBinding): AccountBinding | undefined {
  const { binding, connector, connections } = match;
  const options = connector.parserOptions;
  const profile = connector.parser.apiProfile === 'account' ? 'account' : 'token';
  const lastQuery = connector.query.at(-1);
  let baseUrl = text(options?.baseUrl);
  if (!baseUrl && lastQuery) {
    try {
      const url = new URL(lastQuery.url), path = relayQueryPaths(profile, options).at(-1)!;
      baseUrl = url.origin + (url.pathname.endsWith(path) ? url.pathname.slice(0, -path.length) : '');
    } catch (_invalidQuery) { baseUrl = undefined; }
  }
  baseUrl ??= text(connections[0]?.endpoint);
  if (!baseUrl) return undefined;
  const userHeader = text(options?.managementUserIdHeader) ?? 'New-Api-User';
  const headerName = Object.keys(lastQuery?.headers ?? {}).find(name => name.toLowerCase() === userHeader.toLowerCase());
  const header = headerName && lastQuery?.headers[headerName];
  const managementUserId = text(options?.managementUserId) ?? (header && 'literal' in header ? header.literal : undefined);
  const auth = Object.entries(lastQuery?.headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  const management = profile === 'account' ? connector.managementCredentialRef ?? (auth && 'credentialRef' in auth ? auth.credentialRef : undefined) : undefined;
  return {
    id: accountIdOf(binding) ?? provider, provider,
    relayUsage: { baseUrl, ...(managementUserId ? { managementUserId, managementUserIdHeader: userHeader } : {}) },
    ...(typeof options?.billingMultiplier === 'number' ? { billingMultiplier: options.billingMultiplier } : {}),
    ...(management ? { managementCredentialRef: management } : {}),
  };
}

function selection(settings: BindingSettings, provider: string, useProviderAccess: boolean) {
  const value = record(settings.value);
  const accounts = (Array.isArray(value.accounts) ? value.accounts : []) as AccountBinding[];
  const poolProviders = Array.isArray(value.cpaPoolProviders) ? value.cpaPoolProviders as string[] : undefined;
  const access = useProviderAccess ? configuredProviderAccess(value.providerAccess) : undefined;
  const { direct: cpa, routeAccounts, hasBindings } = providerCpaAccounts(accounts, access, provider, poolProviders);
  const relays = accounts.filter(account => accountProvider(account) === provider && account.relayUsage);
  const typedRelays = providerQuotaBindings(access, provider).filter(match => match.connector.parser.id === 'newapi-balance');
  const id = relayId(provider);
  const typedRelay = typedRelays.find(match => accountIdOf(match.binding) === id) ?? typedRelays[0];
  const legacyRelay = relays.find(account => account.id === id) ?? relays[0];
  const relay = (typedRelay && typedNewApi(provider, typedRelay)) ?? legacyRelay;
  const isPool = hasBindings || (poolProviders?.includes(provider) ?? false);
  return { accounts, poolProviders, access, cpa, typedRelay, legacyRelay, relay, routeAccounts, isPool, snapshotPath: text(record(value.cpaCapacity).snapshotPath) };
}

function updateTypedRelay(match: TypedBinding, account: AccountBinding): boolean {
  const { binding, connector, connections } = match;
  const accountId = accountIdOf(binding);
  if (!accountId || connector.bindingIds.length !== 1 || binding.connectionIds.length !== connections.length) return false;
  const { relayUsage, managementCredentialRef, credentialRef: inference } = account;
  const profile = managementCredentialRef ? 'account' : 'token';
  const previous = connector.parserOptions ?? {};
  const { baseUrl, managementUserId, managementUserIdHeader = 'New-Api-User' } = relayUsage!;
  let nextQueries: QuotaConnector['query'];
  try {
    nextQueries = relayQuotaQueries({ ...previous, ...relayUsage, baseUrl, managementUserIdHeader }, profile, managementCredentialRef ?? inference!);
  } catch (_invalidQuery) { return invalid(); }
  const endpoints = new Map(connector.query.map(query => [new URL(query.url).pathname, query]));
  const previousUsage = connector.query.at(-1);
  for (const [index, query] of nextQueries.entries()) {
    const usage = index === nextQueries.length - 1;
    const prior = usage ? previousUsage : endpoints.get(new URL(query.url).pathname) ?? connector.query[0];
    if (!prior) continue;
    if (prior.networkProfileRef) query.networkProfileRef = prior.networkProfileRef;
    if (new URL(prior.url).origin !== new URL(query.url).origin) continue;
    const replaced = ['authorization', managementUserIdHeader.toLowerCase(), String(previous.managementUserIdHeader ?? 'New-Api-User').toLowerCase()];
    query.headers = { ...Object.fromEntries(Object.entries(prior.headers).filter(([name]) => !replaced.includes(name.toLowerCase()))), ...query.headers };
  }
  const { billingMultiplier: _billing, managementUserId: _user, ...parserOptions } = previous;
  connector.parserOptions = { ...parserOptions, baseUrl,
    ...(managementUserId ? { managementUserId, managementUserIdHeader } : {}),
    ...(account.billingMultiplier !== undefined ? { billingMultiplier: account.billingMultiplier } : {}) };
  connector.query = nextQueries;
  connector.parser.apiProfile = profile;
  connector.managementCredentialRef = managementCredentialRef ?? inference;
  binding.scope = profile === 'account' ? { kind: 'account', accountId }
    : { kind: 'token', accountId, tokenId: binding.scope.kind === 'token' ? binding.scope.tokenId : binding.id + ':token' };
  return true;
}

function removeTyped(model: ProviderAccessModel, match: TypedBinding): void {
  const binding = model.bindings.find(binding => binding.id === match.binding.id)!;
  const source = model.sources.find(source => source.id === binding.sourceId)!;
  const connector = model.connectors.find(connector => connector.id === binding.connectorId)!;
  const selected = new Set(match.connections.map(connection => connection.connectionId));
  for (const connection of source.inference) if (selected.has(connection.connectionId)) {
    connection.quotaBindingIds = connection.quotaBindingIds.filter(id => id !== binding.id);
  }
  binding.connectionIds = binding.connectionIds.filter(id => !selected.has(id));
  if (binding.connectionIds.length) return;
  model.bindings = model.bindings.filter(row => row.id !== binding.id);
  model.preferences = model.preferences.filter(row => row.bindingId !== binding.id);
  model.pending = model.pending.filter(row => row.ref !== binding.id);
  connector.bindingIds = connector.bindingIds.filter(id => id !== binding.id);
  if (!connector.bindingIds.length) {
    model.connectors = model.connectors.filter(row => row.id !== connector.id);
    source.quotaConnectorIds = source.quotaConnectorIds.filter(id => id !== connector.id);
  }
  const accounts = binding.scope.kind === 'group' ? binding.scope.accountIds ?? [] : [binding.scope.accountId];
  source.accounts = source.accounts.filter(account => !accounts.includes(account.id) || model.bindings.some(row => row.sourceId === source.id
    && (row.scope.kind === 'group' ? row.scope.accountIds?.includes(account.id) : row.scope.accountId === account.id)));
  if (source.id.startsWith('legacy:source:provider-binding-') && !source.quotaConnectorIds.length
    && source.inference.every(connection => selected.has(connection.connectionId))) {
    model.sources = model.sources.filter(row => row.id !== source.id);
  }
}

function blocked(settings: BindingSettings, path: readonly string[]) {
  return !settings.writable || settings.blockedPaths.some(block => block.slice(0, path.length).every((part, index) => part === path[index]));
}

function field(value: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((row, key) => record(row)[key], value);
}

function equalField(path: readonly string[], left: unknown, right: unknown): boolean {
  // Schemastery supplies these account defaults in effective form values.
  const normalized = (value: unknown) => Array.isArray(value)
    ? value.map(row => ({ region: 'cn', relayUsage: null, ...record(row) }))
    : value;
  return path[0] === 'accounts' ? isDeepStrictEqual(normalized(left), normalized(right)) : isDeepStrictEqual(left, right);
}

function fallbackInferenceRef(provider: string): string {
  const standard = provider.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_API_KEY';
  return (Object.hasOwn(API_ENV, provider) ? API_ENV[provider] : undefined) ?? (/^[0-9]/u.test(standard) ? '_' + standard : standard);
}

/** Save through the owning settings namespace and verify effective values before applying a credential edit. */
export function createProviderBindingController(options: BindingOptions) {
  let tail: Promise<unknown> = Promise.resolve();

  async function view(providerId: string, settings: BindingSettings): Promise<ProviderBindingView> {
    const current = selection(settings, providerId, options.useProviderAccess());
    const writable = options.providerIds().includes(providerId) && !blocked(settings, [current.access ? 'providerAccess' : 'accounts']);
    const common = { providerId, revision: settings.revision, writable,
      cpaPoolWritable: writable && !blocked(settings, ['cpaPoolProviders']),
      snapshotWritable: !blocked(settings, ['cpaCapacity', 'snapshotPath']) };
    const relay = current.relay;
    if (!current.isPool && relay?.relayUsage) {
      const reference = relay.managementCredentialRef;
      const configured = reference && RECORD_REF.test(reference) ? (await options.credentials.describe(credentialRef(reference))).configured : false;
      return { ...common, kind: 'newapi', newapi: { baseUrl: relay.relayUsage.baseUrl,
        billingMultiplier: relay.billingMultiplier, managementUserId: relay.relayUsage.managementUserId, managementKeyConfigured: configured } };
    }
    if (current.isPool) return { ...common, kind: 'cpa-pool', cpaPool: { routeAccounts: current.routeAccounts, snapshotPath: current.snapshotPath } };
    return { ...common, kind: 'none' };
  }

  async function write(patch: ProviderBindingPatch, signal?: AbortSignal): Promise<ProviderBindingView> {
    signal?.throwIfAborted();
    const { providerId, kind } = patch, before = options.read();
    if (!options.providerIds().includes(providerId)) return invalid();
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== before.revision) throw new ProviderBindingError('PROVIDER_BINDING_CONFLICT');
    if (!before.writable) throw new ProviderBindingError('PROVIDER_BINDING_LOCKED');

    const current = selection(before, providerId, options.useProviderAccess());
    const nextAccess = current.access;
    const newApi = patch.newapi;
    const ref = ownedRef(providerId);
    const oldRef = current.relay?.managementCredentialRef;
    const setKey = newApi?.managementApiKey;
    const unsetKey = newApi?.clearManagementApiKey === true && oldRef === ref;
    const needsCredentialWrite = Boolean(setKey || unsetKey);
    const { typedRelay, cpa } = current;
    const legacyRelay = typedRelay ? undefined : current.legacyRelay;
    const editCpa = kind === 'cpa-pool' || current.isPool && (kind === 'none' || kind === 'newapi');
    const nextAccounts: AccountBinding[] = [];
    const removedAccounts = new Set<AccountBinding>();
    const removedBindings: TypedBinding[] = [];
    let updatedRelay: AccountBinding | undefined;
    let relayConnectorId: string | undefined;
    const routes = patch.cpaPool?.routeAccounts ?? [];
    if (newApi) {
      const inference = options.inferenceRef(providerId) ?? fallbackInferenceRef(providerId);
      const management = setKey ? ref : newApi.clearManagementApiKey ? undefined : oldRef;
      const { managementCredentialRef: _oldRef, billingMultiplier: _oldMultiplier, ...prior } = legacyRelay ?? { id: relayId(providerId) };
      const relayUsage = { ...current.relay?.relayUsage, format: 'newapi' as const, baseUrl: newApi.baseUrl };
      if (newApi.managementUserId === undefined) delete relayUsage.managementUserId;
      else relayUsage.managementUserId = newApi.managementUserId;
      const account = { ...prior, provider: providerId,
        credentialRef: inference, relayUsage,
        ...(management ? { managementCredentialRef: management } : {}),
        ...(newApi.billingMultiplier !== undefined ? { billingMultiplier: newApi.billingMultiplier } : {}) };
      if (typedRelay && updateTypedRelay(typedRelay, account)) relayConnectorId = typedRelay.connector.id;
      else {
        if (typedRelay) removedBindings.push(typedRelay);
        if (legacyRelay && nextAccess) removedAccounts.add(legacyRelay);
        if (legacyRelay && !nextAccess) updatedRelay = account;
        else nextAccounts.push(account);
      }
    } else if (kind === 'cpa-pool' || !current.isPool) {
      if (typedRelay) removedBindings.push(typedRelay);
      if (legacyRelay) removedAccounts.add(legacyRelay);
    }
    if (editCpa) {
      const shared = routes.length > 0 && providerId !== 'claude-cpa'
        ? providerCpaAccounts(current.accounts, current.access, 'claude-cpa').routeAccounts : [];
      const ownRoutes = routes.length === shared.length && shared.every(account => routes.includes(account)) ? [] : routes;
      removedBindings.push(...cpa.typed.filter(match => !ownRoutes.includes(match.binding.routeAccount ?? '')));
      for (const account of cpa.legacy) if (!ownRoutes.includes(account.routeAccount ?? '')) removedAccounts.add(account);
      for (const routeAccount of ownRoutes) {
        if (cpa.typed.some(match => match.binding.routeAccount === routeAccount)) continue;
        const existing = cpa.legacy.find(account => account.routeAccount === routeAccount);
        if (existing && !nextAccess) continue;
        if (existing) removedAccounts.add(existing);
        const id = nextAccess ? 'provider-binding-' + hash(providerId + ':' + routeAccount) : routeAccount;
        nextAccounts.push({ ...existing, id, provider: providerId, routeAccount });
      }
    }
    if (nextAccess) for (const match of removedBindings) removeTyped(nextAccess, match);

    const nextPool = current.poolProviders ?? options.providerIds().filter(id => isCpaClaudePool(id)
      && selection(before, id, options.useProviderAccess()).isPool);
    const leavePool = current.isPool && (kind === 'none' || kind === 'newapi');
    const pool = kind === 'cpa-pool' ? [...new Set([...nextPool, providerId])] : leavePool ? nextPool.filter(id => id !== providerId) : nextPool;
    const accounts = current.accounts.flatMap(account => removedAccounts.has(account) ? [] : [updatedRelay && account === legacyRelay ? updatedRelay : account]);
    if (!nextAccess) accounts.push(...nextAccounts);
    try { displayAccounts(accounts, options.providerIds(), pool); }
    catch (_invalidAccounts) { return invalid(); }

    let generatedConnectors: string[] = [];
    if (nextAccess && nextAccounts.length) {
      let generated: ProviderAccessModel;
      const generatedRelay = newApi && nextAccounts[0];
      if (generatedRelay) {
        const id = generatedRelay.id;
        for (let suffix = 2; nextAccess.sources.some(source => source.id === 'legacy:source:' + generatedRelay.id); suffix++) {
          generatedRelay.id = id + '-' + suffix;
        }
      }
      try {
        generated = compileProviderAccess({ accounts: nextAccounts.map(account => ({ ...account })),
          relayDirectoryAccounts: [], quotaCards: {}, providerIds: [providerId], usageCacheSeconds: options.usageCacheSeconds });
      } catch (_invalidAccess) { return invalid(); }
      for (const connector of generated.connectors) if (newApi) {
        connector.parserOptions = { ...connector.parserOptions, baseUrl: newApi.baseUrl, ...(newApi.managementUserId ? { managementUserId: newApi.managementUserId } : {}) };
      }
      nextAccess.sources.push(...generated.sources);
      nextAccess.bindings.unshift(...generated.bindings);
      nextAccess.connectors.push(...generated.connectors);
      generatedConnectors = generated.connectors.map(connector => connector.id);
    }
    if (nextAccess && validateProviderAccess(nextAccess).length) return invalid();

    const ops: Extract<SettingsPathOp, { op: 'set' }>[] = [];
    const set = (path: string[], value: unknown) => {
      if (!equalField(path, field(before.value, path), value)) ops.push({ op: 'set', path, value });
    };
    const bindingPath = nextAccess ? 'providerAccess' : 'accounts';
    if (removedAccounts.size || updatedRelay || !nextAccess && nextAccounts.length) set(['accounts'], accounts);
    if (nextAccess && (removedBindings.length || relayConnectorId || nextAccounts.length)) set(['providerAccess'], nextAccess);
    if (kind === 'cpa-pool' || leavePool) set(['cpaPoolProviders'], pool);
    if (patch.cpaPool?.snapshotPath !== undefined) set(['cpaCapacity', 'snapshotPath'], patch.cpaPool.snapshotPath);
    if (needsCredentialWrite) {
      const path = ['providerBindingRevisions', providerId];
      const revision = field(before.value, path);
      set(path, (typeof revision === 'number' ? revision : 0) + 1);
    }
    const locked = (settings: BindingSettings) => ops.some(op => blocked(settings, op.path))
      || needsCredentialWrite && blocked(settings, [bindingPath]);
    if (locked(before)) {
      throw new ProviderBindingError('PROVIDER_BINDING_LOCKED');
    }
    const credential = credentialRef(ref);
    if (needsCredentialWrite && !(await options.credentials.describe(credential)).writable) throw new ProviderBindingError('PROVIDER_BINDING_LOCKED');
    signal?.throwIfAborted();
    const checked = options.read();
    if (checked.revision !== before.revision) throw new ProviderBindingError('PROVIDER_BINDING_CONFLICT');
    if (locked(checked)) throw new ProviderBindingError('PROVIDER_BINDING_LOCKED');

    if (ops.length) {
      try { await options.mutate(ops, before.revision); }
      catch (error) {
        if (error instanceof SettingsConflictError) throw new ProviderBindingError('PROVIDER_BINDING_CONFLICT');
        try {
          const rejected = options.read();
          if (!ops.every(op => equalField(op.path, field(rejected.value, op.path), field(before.value, op.path)))) {
            throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT');
          }
        } catch (_unverifiedRejection) { throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT'); }
        throw new ProviderBindingError('PROVIDER_BINDING_WRITE_FAILED');
      }
    }
    let after: BindingSettings;
    try { after = options.read(); }
    catch (_readbackFailed) { throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT'); }
    if (!ops.every(op => equalField(op.path, field(after.value, op.path), op.value))) throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT');
    if (needsCredentialWrite) {
      try {
        if (setKey) await options.credentials.set(credential, setKey);
        else await options.credentials.unset(credential);
      } catch (_credentialWriteFailed) {
        // A compare-and-swap rollback avoids overwriting an intervening profile edit.
        if (ops.length) {
          const rollback: SettingsPathOp[] = ops.map(({ path }) => {
            const previous = field(before.user, path);
            return previous === undefined ? { op: 'unset', path } : { op: 'set', path, value: previous };
          });
          try {
            await options.mutate(rollback, after.revision);
            const reverted = options.read();
            if (!ops.every(op => equalField(op.path, field(reverted.value, op.path), field(before.value, op.path)))) throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT');
          } catch (_rollbackFailed) { throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT'); }
        }
        throw new ProviderBindingError('PROVIDER_BINDING_WRITE_FAILED');
      }
    }
    options.changed([providerId, ...(updatedRelay ? [updatedRelay.id] : []), ...[...removedAccounts, ...nextAccounts].map(account => account.id)],
      [...(relayConnectorId ? [relayConnectorId] : []), ...removedBindings.map(match => match.connector.id), ...generatedConnectors]);
    try {
      const committed = options.read();
      if (!ops.every(op => equalField(op.path, field(committed.value, op.path), op.value))) throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT');
      return await view(providerId, committed);
    } catch (_readbackFailed) { throw new ProviderBindingError('PROVIDER_BINDING_INCONSISTENT'); }
  }

  return {
    async read(input: unknown) {
      const row = record(input);
      if (!hasOnly(row, ['providerId'])) return invalid();
      return view(requestProvider(row), options.read());
    },
    save(input: unknown, signal?: AbortSignal) {
      const patch = parsePatch(input);
      const result = tail.then(() => write(patch, signal));
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
