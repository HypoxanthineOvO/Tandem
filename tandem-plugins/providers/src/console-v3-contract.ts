/** Shared console v3 RPC data. Configuration is staged client-side and saved with one revision.
 * No credentials or raw account authentication fields are included. Times are Unix milliseconds.
 */
import type { SourceCatalogState } from './catalog-ops.js';
import type { CatalogMetadata, ModelCatalogMetadataView, ModelDescription, ModelRelease } from './series-catalog.js';
import type { QuotaCardView, QuotaPreferenceV1 } from './quota-types.js';

export type SourceTrigger = 'auth' | 'quota' | 'failures' | 'unavailable';
/** Conditions apply when entering this step; the first step has no conditions. */
export interface SourceStep { source: string; when: SourceTrigger[]; failures?: number }
export interface SourcePolicy { steps: SourceStep[]; returnAfterMinutes: number | null }
export interface ModelImplementation {
  provider: string; model: string;
  execution?: 'native' | 'external';
  readonlyRoles?: 'reject' | 'trust-instructions';
  efforts?: string[];
  toolSchema?: 'explicit-non-strict' | 'provider-default';
  /** Exact historical wire aliases; no heuristic model equivalence. */
  aliases?: string[];
}
export interface RoutingModel {
  id: string; name: string; vendor: string; family: string;
  implementations: Record<string, ModelImplementation>;
  release?: ModelRelease;
  description?: ModelDescription;
}
export interface RoutingAccount {
  id: string; label: string; enabled: boolean; priority: number;
  weight?: number; quotaBindingIds?: string[]; host?: string;
}
export type PoolStrategy = { kind: 'builtin'; preset: string } | { kind: 'script'; path: string };
export interface RoutingSource {
  id: string; name: string; kind: 'official' | 'relay' | 'pool' | 'custom';
  enabled: boolean; accounts: RoutingAccount[];
  /** Reserved for future native multi-account dispatch; only the existing pool owner runs today. */
  pool?: { strategy: PoolStrategy };
  quotaSourceIds?: string[];
}
export interface ModelRouting {
  version: 1;
  catalog?: CatalogMetadata;
  sourceCatalogs?: Record<string, SourceCatalogState>;
  /** Explicit removals suppress bundled defaults and runtime rediscovery on later reads. */
  removed?: Partial<Record<'models' | 'sources' | 'families', string[]>>;
  models: Record<string, RoutingModel>;
  sources: Record<string, RoutingSource>;
  families: Record<string, { name: string; vendor: string; policy: SourcePolicy }>;
  overrides: Record<string, SourcePolicy>;
  subagentPool: { models: string[] };
  display: { hiddenCards: string[]; windows?: Record<string, string[]>; accountOrder?: Record<string, string[]> };
}
export type OnAllSourcesDown = { mode: 'stop' } | { mode: 'fallback'; models: string[]; returnAfterMinutes: number | null };
export interface RoleRouteV3 { model: string; effort: string | null; onAllSourcesDown: OnAllSourcesDown }
export interface RoleDefinition { label: string; access: 'read' | 'write'; description: string }
export interface ExpertRoutingV3 {
  version: 3;
  /** Explicit deletions suppress bundled roles during upgrades. */
  removedRoles?: string[];
  /** User role registry, supplemented with non-deleted bundled roles when read. */
  roles: Record<string, RoleRouteV3 & RoleDefinition>;
}
export const ROLE_TIERS = ['fast', 'standard', 'hard'] as const;
export type RoleTier = typeof ROLE_TIERS[number];
export interface TierRoute { model: string; effort: string | null }
export interface TierRoutes { defaultTier: RoleTier; tiers: Record<RoleTier, TierRoute> }
/** Omitted mode selects tiers for compatibility with existing v4 documents. */
export interface TieredRole extends RoleDefinition {
  mode?: 'inheritParent' | 'tiers';
  defaultTier?: RoleTier;
  tiers?: Record<RoleTier, TierRoute>;
  onAllSourcesDown: OnAllSourcesDown;
}
export type ManagerDefaults = { mode: 'inheritParent' } | ({ mode: 'tiers' } & TierRoutes);
/** Persisted on the first successful Settings save; reads also accept v3. */
export interface ExpertRoutingV4<Role extends TieredRole = TieredRole & TierRoutes> {
  version: 4;
  removedRoles?: string[];
  roles: Record<string, Role>;
  positionDefaults: { manager: ManagerDefaults };
}
export type ExpertRoutingConfig = ExpertRoutingV3 | ExpertRoutingV4<TieredRole>;
export interface MigrationNotice {
  code: 'source-order-conflict' | 'pool-source-expanded' | 'isolated-model' | 'readonly-external-replaced' | 'legacy-policy';
  message: string; role?: string; model?: string;
}
export interface RuntimeSourceView {
  sessionId: string; role?: string; source: string; provider: string; model: string; modelId: string;
  kind: 'primary' | 'source-fallback' | 'model-fallback'; at: number; returnAt: number | null;
}
export interface QuotaDisplay {
  /** The existing typed providerAccess preference owner, not a second threshold store. */
  preferences: QuotaPreferenceV1[];
  /** Omitted card keys show every window. Empty arrays hide all windows. */
  windows: Record<string, string[]>;
  /** Presentation order and names only; changing these does not change account scheduling. */
  accounts: Record<string, { order: string[]; names: Record<string, string> }>;
}
export interface ConsoleModelView extends Omit<RoutingModel, 'description'>, Partial<ModelCatalogMetadataView> {
  recommendedForDelegation?: boolean;
  eligibleForExplicitUse?: boolean;
  blockedReason?: 'route-unavailable';
  currentSources: RuntimeSourceView[];
  policy: SourcePolicy; inherited: boolean; available: boolean;
  /** Configured preference, not an actual request receipt. */
  preferredSource?: string;
  /** All implementations, including disabled sources and sources outside the priority list. */
  sources: Array<{ id: string; available: boolean; enabled: boolean; inPolicy: boolean; reason?: string }>;
  /** Enabled, currently available sources in effective preference order. */
  effectiveSources: string[];
  efforts: string[]; usedBy: string[];
}
export interface ConsoleSourceView extends RoutingSource {
  sourceKind?: 'official' | 'gateway' | 'relay';
  sourceId?: string;
  displayName?: string;
  hidden: boolean; modelIds: string[]; cards: QuotaCardView[];
  /** Unavailable quota does not imply inference is unavailable. */
  status: 'ready' | 'disabled' | 'unknown';
}
export interface ConsoleTierView extends TierRoute {
  recommendedModelId?: string; sourceIds: string[]; issues: string[];
}
export interface ConsoleRoleView extends RoleDefinition, RoleRouteV3, TierRoutes {
  mode: 'inheritParent' | 'tiers';
  id: string; recommendedModelId?: string; roleInheritedFromModelId?: string; preset: 'subagent' | 'subagent-readonly';
  sourceIds: string[]; issues: string[]; currentSources: RuntimeSourceView[];
  tierViews: Record<RoleTier, ConsoleTierView>;
}
export interface ConsoleV3View {
  version: 3; revision: string;
  config: { modelRouting: ModelRouting; expertRouting: ExpertRoutingV4 };
  quotaDisplay: QuotaDisplay;
  models: ConsoleModelView[]; sources: ConsoleSourceView[]; roles: ConsoleRoleView[];
  managerViews?: Record<RoleTier, ConsoleTierView>;
  /** False when the Host cannot enumerate running Agents; currentSources then contains no rows. */
  runningAgentsAvailable?: boolean;
  pool: { models: string[]; expanded: Array<{ provider: string; model: string }> };
  migration: MigrationNotice[];
  capabilities: { triggers: SourceTrigger[]; nativeMultiAccount: false; scriptScheduling: false; readonlyExternal: 'trust-instructions' };
}
/** Full replacement of supplied sections; omitted sections are unchanged. No per-section save. */
export interface ConsoleV3Patch {
  revision: string;
  modelRouting?: ModelRouting;
  expertRouting?: ExpertRoutingConfig;
  quotaDisplay?: QuotaDisplay;
}
export type ConsoleV3ErrorCode =
  | 'consoleInvalidInput' | 'consoleConflict' | 'consoleUnavailable' | 'consoleLocked'
  | 'consoleApplyFailed' | 'consoleInconsistent' | 'consoleModelMissing'
  | 'consoleRoleAccess' | 'consoleEffortUnsupported' | 'consolePoolMissing';
export type ConsoleV3Result<T> = { ok: true; value: T } | { ok: false; code: ConsoleV3ErrorCode; issues?: string[] };
/** RPC namespace remains `vsp-providers`. read/save do not issue model requests or refresh login. */
export interface ConsoleV3Rpc {
  consoleV3Read(): Promise<ConsoleV3Result<ConsoleV3View>>;
  consoleV3Save(patch: ConsoleV3Patch): Promise<ConsoleV3Result<ConsoleV3View>>;
}
export const CONSOLE_V3_RPC = { read: 'consoleV3Read', save: 'consoleV3Save' } as const;

/** Per-provider quota setup and the profile revision for a subsequent save. */
export interface ProviderBindingView {
  providerId: string;
  revision: number;
  /** Whether the provider's account settings can be edited. */
  writable: boolean;
  /** Whether the provider can be added to or removed from the CPA pool. */
  cpaPoolWritable?: boolean;
  /** Whether the CPA capacity snapshot path can be edited. */
  snapshotWritable?: boolean;
  kind: 'none' | 'newapi' | 'cpa-pool';
  newapi?: {
    baseUrl: string;
    billingMultiplier?: number;
    managementUserId?: string;
    managementKeyConfigured: boolean;
  };
  cpaPool?: {
    routeAccounts: string[];
    snapshotPath?: string;
  };
}

/** Edit the provider's displayed binding. Shared CPA inventory belongs to its owning provider.
 * Omit both key fields to retain the management credential.
 */
export interface ProviderBindingPatch {
  providerId: string;
  expectedRevision?: number;
  kind: 'none' | 'newapi' | 'cpa-pool';
  newapi?: {
    baseUrl: string;
    billingMultiplier?: number;
    managementUserId?: string;
    managementApiKey?: string;
    clearManagementApiKey?: boolean;
  };
  cpaPool?: {
    routeAccounts: string[];
    snapshotPath?: string;
  };
}
