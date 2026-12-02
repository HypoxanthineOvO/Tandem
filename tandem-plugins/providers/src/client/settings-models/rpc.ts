/**
 * Data access of Settings › Models (spec 04-modules §4.2). Routing and source
 * edits use the single VSP Settings writer (`settings.models.read/patch`,
 * VSP-026, string revision CAS); credentials and login use the existing VSP
 * account RPCs; the per-provider network uses the native Settings namespace
 * `hypo-network-transport` (X-NT-001, numeric revision CAS). Every write runs
 * through `createReadbackWrite` (H-9): a failed write reads back, and a resend
 * repeats the original request.
 */
import type { QuotaCardView } from '../../quota-types.js';
import type { ConsoleV3Patch, ConsoleV3Result, ConsoleV3View, ModelRouting, ProviderBindingPatch, ProviderBindingView } from '../../console-v3-contract.js';

/** Connection RPC face (envelope `{ ok, value, error }`). */
export interface ModelsRpc {
  call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }>;
}

/** Native Settings remote face used for the network namespace. */
export interface SettingsRemote {
  describe(): Promise<{ ok: true; value: { namespaces: Array<{ ns: string; revision: number; value: unknown }> } } | { ok: false; error: { code?: string; message: string } }>;
  mutate(ns: string, ops: Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }>, expectedRevision: number | undefined):
    Promise<{ ok: true; value: { ns: string; revision: number; value: unknown } } | { ok: false; error: { code?: string; message: string } }>;
}

/** Structured failure carrying a stable code (never shown verbatim; details only). */
export class ModelsError extends Error {
  constructor(readonly code: string, readonly detail = code) { super(code); this.name = 'ModelsError'; }
}

/** Account row of `vsp-providers.status` (login and key state of a source). */
export interface AccountStatus {
  id?: string; provider: string; label?: string; method: 'oauth' | 'api-key' | 'external';
  connected: boolean; connectionState?: 'configured' | 'unconfigured' | 'unknown'; configured?: boolean; baseURL?: string;
  /** A local CLI sign-in can be reused for this account. */
  localAvailable?: boolean;
  login?: { id: string; state: string; notice?: { message: string; url?: string; code?: string }; prompt?: { kind: string; message: string; options?: { id: string; label: string }[] } };
}

/** `status.sources.accounts.read` (VSP-032). */
export interface SourceAccounts {
  coverage: 'complete' | 'partial' | 'unavailable' | 'unknown';
  pinCapability: 'none' | 'strict';
  accounts: Array<{ accountId: string; label: string; inventoryState?: string; membership?: string }>;
}

async function call<T>(rpc: ModelsRpc, method: string, payload: unknown): Promise<T> {
  let response: Awaited<ReturnType<ModelsRpc['call']>>;
  try { response = await rpc.call('/api', method, payload); } catch (error) { throw new ModelsError('TRANSPORT', error instanceof Error ? error.message : String(error)); }
  if (!response.ok) throw new ModelsError(response.error?.code ?? 'operationFailed', response.error?.message ?? response.error?.code ?? method);
  return response.value as T;
}

/** Read the routing view (sources, models, roles) with its revision. */
export async function readModels(rpc: ModelsRpc): Promise<ConsoleV3View> {
  const result = await call<ConsoleV3Result<ConsoleV3View>>(rpc, 'settings.models.read', {});
  if (!result.ok) throw new ModelsError(result.code, [result.code, ...(result.issues ?? [])].join('\n'));
  return result.value;
}

/** Write the routing section with the revision it was read at. */
export function patchRouting(rpc: ModelsRpc, expectedRevision: string, modelRouting: ModelRouting): Promise<ConsoleV3View> {
  return patchModels(rpc, expectedRevision, { modelRouting });
}

/**
 * Write whole sections (routing, expert routing) through the single VSP writer.
 * @param rpc - connection RPC face.
 * @param expectedRevision - revision the edit was based on.
 * @param patch - full replacement of the supplied sections.
 * @returns the view after the write.
 */
export async function patchModels(rpc: ModelsRpc, expectedRevision: string, patch: Omit<ConsoleV3Patch, 'revision'>): Promise<ConsoleV3View> {
  const result = await call<ConsoleV3Result<ConsoleV3View>>(rpc, 'settings.models.patch', { expectedRevision, patch });
  if (!result.ok) throw new ModelsError(result.code, [result.code, ...(result.issues ?? [])].join('\n'));
  return result.value;
}

/** Quota cards of every source (VSP-018 readings); read-only here. */
export function readQuota(rpc: ModelsRpc): Promise<{ cards: QuotaCardView[] }> {
  return call<{ cards: QuotaCardView[] }>(rpc, 'vsp-providers.quotaCards', {});
}

/** Login and key state of every configured account. */
export function readAccounts(rpc: ModelsRpc): Promise<AccountStatus[]> {
  return call<AccountStatus[]>(rpc, 'vsp-providers.status', {});
}

/** Pool inventory of one source (pin stays hidden while `pinCapability` is `none`). */
export async function readSourceAccounts(rpc: ModelsRpc, sourceId: string): Promise<SourceAccounts | undefined> {
  const value = await call<SourceAccounts & { ok?: boolean }>(rpc, 'status.sources.accounts.read', { sourceId });
  return value.ok === false ? undefined : value;
}

/** One VSP account action (`login`, `answer`, `cancel`, `setKey`, `logout`, `reuse`, `catalog`). */
export function accountAction(rpc: ModelsRpc, operation: 'login' | 'answer' | 'cancel' | 'setKey' | 'logout' | 'reuse' | 'catalog', account: AccountStatus, value?: string): Promise<unknown> {
  return call(rpc, `vsp-providers.${operation}`, { provider: account.provider, accountId: account.id, attempt: account.login?.id, value });
}

/** Read one provider's quota binding with the profile revision for a later save. */
export function readBinding(rpc: ModelsRpc, providerId: string): Promise<ProviderBindingView> {
  return call<ProviderBindingView>(rpc, 'vsp-providers.providerBindingRead', { providerId });
}

/**
 * Replace one provider's quota binding.
 * @param rpc - connection RPC face.
 * @param patch - the full binding with the revision it was read at.
 * @returns the binding read back after the write; failures carry a `PROVIDER_BINDING_*` code.
 */
export function saveBinding(rpc: ModelsRpc, patch: ProviderBindingPatch): Promise<ProviderBindingView> {
  return call<ProviderBindingView>(rpc, 'vsp-providers.providerBindingSave', patch);
}

// ---- network (X-NT-001) -----------------------------------------------------

/** Namespace of the provider network settings. */
export const NETWORK_NS = 'hypo-network-transport';

/** Configured or effective network of one provider. */
export interface NetworkBinding { mode: 'inherit' | 'direct' | 'group' | 'unverified'; groupId?: string; proxyPort?: number; inheritedFrom?: string }

/** Public read projection of the namespace. */
export interface NetworkView {
  revision: number;
  state: string;
  networkRevision?: number;
  providerNetwork: Record<string, { configuredNetwork: NetworkBinding; effectiveNetwork: NetworkBinding }>;
  proxyGroups: Array<{ groupId: string; memberIds: string[]; connectTimeoutMs: number; origins?: string[] }>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Read the network projection; undefined when the namespace is not mounted. */
export async function readNetwork(remote: SettingsRemote): Promise<NetworkView | undefined> {
  const response = await remote.describe();
  if (!response.ok) throw new ModelsError(response.error.code ?? 'SETTINGS_UNAVAILABLE', response.error.message);
  const row = response.value.namespaces.find(entry => entry.ns === NETWORK_NS);
  const value = record(row?.value);
  if (row === undefined || value === undefined) return undefined;
  return {
    revision: row.revision,
    state: typeof value.state === 'string' ? value.state : 'unknown',
    ...(typeof value.networkRevision === 'number' ? { networkRevision: value.networkRevision } : {}),
    providerNetwork: (record(value.providerNetwork) ?? {}) as NetworkView['providerNetwork'],
    proxyGroups: Array.isArray(value.proxyGroups) ? value.proxyGroups as NetworkView['proxyGroups'] : [],
  };
}

/**
 * Read the inference endpoint a provider profile has saved.
 * @param remote - native Settings remote.
 * @param ns - Settings namespace of the provider's adapter.
 * @param path - path of the provider profile inside that namespace; empty for a namespace-level profile.
 * @returns the saved `baseURL`, or undefined when the profile sets none or the namespace is absent.
 */
export async function readProviderBaseURL(remote: SettingsRemote, ns: string, path: readonly string[]): Promise<string | undefined> {
  const response = await remote.describe();
  if (!response.ok) throw new ModelsError(response.error.code ?? 'SETTINGS_UNAVAILABLE', response.error.message);
  const row = response.value.namespaces.find(entry => entry.ns === ns);
  const profile = record(path.reduce<unknown>((value, key) => record(value)?.[key], row?.value));
  return typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== '' ? profile.baseURL.trim() : undefined;
}

/**
 * The user's choice in the network control. A port choice carries every origin the provider's own proxy group
 * must admit: the saved inference endpoint, plus a separate usage-query endpoint bound to the provider.
 */
export type NetworkChoice = { mode: 'inherit' } | { mode: 'direct' } | { mode: 'port'; port: number; origins: readonly string[] } | { mode: 'group'; groupId: string };

/**
 * Write one provider's network: one CAS mutation that bumps the network
 * revision (validated separately from the Settings revision).
 * @param remote - native Settings remote.
 * @param view - projection the edit was based on.
 * @param providerId - provider whose binding changes.
 * @param choice - selected mode; a port choice needs at least one origin.
 */
export async function writeNetwork(remote: SettingsRemote, view: NetworkView, providerId: string, choice: NetworkChoice): Promise<void> {
  const groupId = `provider:${providerId}`;
  const binding = choice.mode === 'port' ? { mode: 'group', groupId, proxyPort: choice.port } : choice.mode === 'group' ? { mode: 'group', groupId: choice.groupId } : { mode: choice.mode };
  const group = choice.mode === 'port'
    ? { origins: [...new Set(choice.origins)], connectTimeoutMs: 30_000, members: [{ id: 'primary', proxyUrl: `http://127.0.0.1:${choice.port}` }] }
    : undefined;
  const ops: Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }> = [];
  if (view.networkRevision === undefined) {
    ops.push({ op: 'set', path: ['network'], value: {
      revision: 1,
      providerNetwork: { [providerId]: binding },
      proxyGroups: group ? { [groupId]: group } : {},
    } });
  } else {
    ops.push({ op: 'set', path: ['network', 'revision'], value: view.networkRevision + 1 });
    ops.push({ op: 'set', path: ['network', 'providerNetwork', providerId], value: binding });
    if (group) ops.push({ op: 'set', path: ['network', 'proxyGroups', groupId], value: group });
  }
  const response = await remote.mutate(NETWORK_NS, ops, view.revision);
  if (!response.ok) {
    const text = `${response.error.code ?? ''} ${response.error.message}`;
    const known = /NETWORK_[A-Z_]+|SETTINGS_CONFLICT/u.exec(text)?.[0];
    throw new ModelsError(known ?? response.error.code ?? 'NETWORK_CONFIG_INVALID', text.trim());
  }
}

/**
 * Whether a read projection shows the choice as applied (H-9 readback).
 * @param view - projection read after the write; undefined (no projection) is never applied.
 * @param providerId - provider written.
 * @param choice - the written choice.
 * @returns true when the configured binding matches.
 */
export function networkApplied(view: NetworkView | undefined, providerId: string, choice: NetworkChoice): boolean {
  // No projection (namespace absent) confirms nothing; only a read projection without a binding means "inherit".
  if (view === undefined) return false;
  const configured = view.providerNetwork[providerId]?.configuredNetwork;
  if (configured === undefined) return choice.mode === 'inherit';
  if (choice.mode === 'port') {
    // Projections that list group origins must admit every written origin; older ones confirm the port only.
    const origins = view.proxyGroups.find(group => group.groupId === `provider:${providerId}`)?.origins;
    return configured.mode === 'group' && configured.proxyPort === choice.port && (origins === undefined || choice.origins.every(origin => origins.includes(origin)));
  }
  if (choice.mode === 'group') return configured.mode === 'group' && configured.groupId === choice.groupId;
  return configured.mode === choice.mode;
}
