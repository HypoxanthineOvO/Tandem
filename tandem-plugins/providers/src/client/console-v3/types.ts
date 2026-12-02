/**
 * Console v3 view model: models, sources and experts in one surface.
 *
 * The console reads one view object. `adapter.ts` maps the back-end contract onto
 * these types, so the panels never learn where a field came from. Names follow
 * design-v3.md §7: a *model* is what a role picks, a *source* is a channel that can
 * serve it (one source may hold many accounts = a pool), and *quota* belongs to a
 * source or one of its accounts.
 */

export type Trigger = 'auth' | 'quota' | 'failures' | 'unavailable';

export interface Vendor { id: string; name: string; icon?: string | null }

export interface SourceStep { source: string; when: Trigger[]; failures?: number }
export interface SourcePolicy { steps: SourceStep[]; returnAfter: number | null }

export interface SourceWindow {
  /** Quota-window/metric id; the display name lives in `label` and may differ. */
  id?: string;
  label: string;
  pct: number;
  reset: string;
  resetAbs?: string;
}

export type AccountState = 'ok' | 'low' | 'exhausted' | 'auth' | 'standby' | 'unknown';

export interface SourceAccount {
  id: string;
  label: string;
  host?: string;
  /** Remaining ratio (0–100) for subscription windows; null when the account is unusable. */
  pct?: number | null;
  windows?: SourceWindow[];
  /** Balance for balance-type accounts. */
  amount?: number | null;
  reset?: string;
  resetAbs?: string;
  resetMin?: number | null;
  /** Priority tier: 0 = primary, −100 / −1000 = standby tiers. */
  level: number;
  state: AccountState;
  threshold?: number;
  /** Read-only placement for future account kinds and custom scheduling. */
  sourceType?: string;
  scheduler?: string;
}

export interface ManagementQuota { used: number; total: number; today?: number; currency: string; readAt?: string }

export interface SourceQuota {
  kind: 'ratio' | 'balance' | 'usage' | 'expired' | 'unknown' | 'none';
  windows?: SourceWindow[];
  currency?: string;
  amount?: number;
  group?: string;
  multiplier?: string;
  expires?: string;
  expiresInDays?: number;
  threshold?: number;
  used?: string;
  period?: string;
  aggregate?: { nextReset?: string; resetAbs?: string; min?: number };
  extra?: { label: string; value: string; note?: string };
  mgmt?: ManagementQuota | null;
}

export type SourceStatus = 'ok' | 'low' | 'expired' | 'disabled';

export interface QuotaCardMeta {
  id: string;
  bindingId: string;
  name?: string;
  hidden?: boolean;
  threshold?: QuotaThresholdPreference['threshold'];
}

export interface ConsoleSource {
  id: string;
  name: string;
  vendor: string;
  /** Grouping on the sources page: 官方 / 中转 / 卡池 / 自定义. */
  group: 'openai' | 'anthropic' | 'google' | 'deepseek' | 'zai' | 'moonshot' | 'relay' | 'pool' | 'custom';
  billing: 'subscription' | 'usage';
  icon?: string | null;
  /** 官方 / 中转 / 卡池 / 自定义 — the same label the model picker footer uses. */
  type: string;
  kind: 'single' | 'pool';
  oauth?: boolean;
  status: SourceStatus;
  disabled?: boolean;
  expiredDays?: number;
  detail?: string;
  lastRead?: string;
  poolKind?: string;
  /** Accounts of a pool; single sources may still grow into a pool (≥2 accounts). */
  accounts: SourceAccount[];
  /** Quota cards behind this source; per-card window display uses these ids. */
  cardIds?: string[];
  cards?: QuotaCardMeta[];
  quota: SourceQuota;
}

/** One session's actual source for a model/role; several sessions may disagree. */
export interface RuntimeSource {
  sessionId: string;
  role?: string;
  source: string;
  provider: string;
  model: string;
  modelId: string;
  kind: 'primary' | 'source-fallback' | 'model-fallback';
  at: number;
  returnAt: number | null;
}

export interface QuotaThresholdPreference {
  bindingId: string;
  metricId?: string;
  legacyCardId?: string;
  name?: string;
  hidden?: boolean;
  notificationsEnabled?: boolean;
  threshold?:
    | { kind: 'balance'; below: number; denomination: { unit: string } }
    | { kind: 'ratio'; belowPercent: number; windowId?: string }
    | { kind: 'usage'; above: number; denomination: { unit: string }; windowId?: string };
}

/** Presentation preferences carried by the console patch; scheduling stays untouched. */
export interface QuotaDisplayView {
  preferences: QuotaThresholdPreference[];
  /** Shown window labels per card id; an omitted card shows every window. */
  windows: Record<string, string[]>;
  accounts: Record<string, { order: string[]; names: Record<string, string> }>;
}

/** One registered route of a model: disabled and policy-unused routes included. */
export interface ConsoleModelRoute {
  id: string;
  enabled: boolean;
  available: boolean;
  inPolicy: boolean;
}

export interface ConsoleModel {
  id: string;
  name: string;
  vendor: string;
  currentSources?: RuntimeSource[];
  /** Card ids of the quota cards behind this source, used for per-card window display. */
  /** Family id from the routing config; the catalog header resolves its rule through this. */
  familyId?: string;
  /** Effective source order: enabled and usable routes the policy resolves to now. */
  sources: string[];
  /** Every registered route of this model, including disabled and unused ones. */
  routes?: ConsoleModelRoute[];
  /** Picker canonical group id used by the model-preference document for stars. */
  starKey?: string;
  efforts: string[];
  external?: boolean;
  /** How a read-only role may use an external route; `reject` hides it from that role. */
  readonlyExternal?: 'reject' | 'trust-instructions';
}

export interface ModelFamily {
  id: string;
  vendor: string;
  prefix?: string;
  label: string;
  title?: string;
  policy: SourcePolicy;
}

export interface RuntimeState { source: string; minutesLeft: number; reason?: string }

export interface RoleRoute {
  model: string | null;
  effort: string | null;
  onAllSourcesDown:
    | { mode: 'stop' }
    | { mode: 'fallback'; models: string[]; returnAfterMinutes: number | null };
  /** Jump budget for this role (Mentor = 1); caps the cross-model fallback list. */
  maxFallbacks?: number;
}

export interface ConsoleRole extends RoleRoute {
  id: string;
  name: string;
  currentSources?: RuntimeSource[];
  kind: '实现角色' | '只读角色';
  readOnly?: boolean;
  external?: boolean;
  purpose: string;
}

export interface ConsoleV3View {
  revision: string;
  vendors: Record<string, Vendor>;
  sources: ConsoleSource[];
  models: ConsoleModel[];
  families: Record<string, ModelFamily>;
  overrides: Record<string, SourcePolicy>;
  runtime: { current: Record<string, RuntimeState> };
  roles: ConsoleRole[];
  /** Sub-agent model pool: model ids only — never "model · provider" pairs. */
  subagentPool: string[];
  starred: string[];
  hiddenCards: string[];
  disabledSources: string[];
  /** Condition chips the runtime can actually act on; others stay hidden (design-v3 §2.2). */
  enabledTriggers?: Trigger[];
  /** Quota card presentation preferences (windows, account order/names, thresholds). */
  quotaDisplay?: QuotaDisplayView;
  /** True when the view is the local skeleton rather than the back-end contract. */
  demo?: boolean;
}

export type TabId = 'models' | 'sources' | 'experts';
