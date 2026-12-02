export interface UsageWindow { label: string; usedPercent: number; resetsAt?: number; modelIds?: string[] }
export interface RelayBillingSnapshot { multiplier?: number; initialBalanceUSD?: number; scope: 'account' | 'token'; equivalentBalanceUSD?: number; usedUSD?: number; estimatedBalanceUSD?: number; estimatedEquivalentUSD?: number }
export interface UsageSnapshot { billing?: RelayBillingSnapshot; stale?: boolean; state: 'ready' | 'unavailable'; checkedAt: number; plan?: string; windows: UsageWindow[]; balance?: { value: number; currency: string }; detail?: string }

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
function instant(value: unknown): number | undefined {
  const time = typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value) ? Date.parse(value) : Number(value) * 1000;
  return Number.isFinite(time) && time > 0 ? time : undefined;
}
function window(label: string, percent: unknown, reset?: unknown): UsageWindow | undefined {
  if (!finite(percent) || percent < 0) return undefined;
  return { label, usedPercent: percent, resetsAt: instant(reset) };
}
function snapshot(windows: (UsageWindow | undefined)[], plan?: unknown, balance?: UsageSnapshot['balance']): UsageSnapshot {
  const present = windows.filter((entry): entry is UsageWindow => entry !== undefined);
  return { state: present.length || balance ? 'ready' : 'unavailable', checkedAt: Date.now(), plan: typeof plan === 'string' ? plan : undefined, windows: present, balance, detail: present.length || balance ? undefined : 'usageNotReported' };
}
export function parseCodexUsage(value: unknown): UsageSnapshot {
  const data = record(value), limits = record(data.rate_limit);
  const windows = ['primary_window', 'secondary_window'].map((key, index) => {
    const item = record(limits[key]);
    const duration = item.limit_window_seconds;
    const label = finite(duration) ? duration >= 6 * 86400 && duration <= 8 * 86400 ? 'weekly' : duration >= 4 * 3600 && duration <= 6 * 3600 ? 'fiveHour' : `${Math.round(duration / 3600)}h` : index === 0 ? 'primaryWindow' : 'secondaryWindow';
    const reset = item.reset_at ?? (finite(item.reset_after_seconds) ? Date.now() / 1000 + item.reset_after_seconds : undefined);
    return window(label, item.used_percent, reset);
  });
  return snapshot(windows, data.plan_type);
}
export function parseClaudeUsage(value: unknown): UsageSnapshot {
  const data = record(value);
  if (Array.isArray(data.limits)) {
    const windows = data.limits.map(raw => {
      const item = record(raw), model = record(record(item.scope).model).display_name;
      const label = item.kind === 'session' ? 'fiveHour' : item.kind === 'weekly_all' ? 'weekly' : typeof model === 'string' ? model : 'otherWindow';
      return window(label, item.percent, item.resets_at);
    });
    if (windows.some(Boolean)) return snapshot(windows);
  }
  return snapshot([['five_hour', 'fiveHour'], ['seven_day', 'weekly'], ['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']].map(([key, label]) => {
    const item = record(data[key]); return window(label, item.utilization, item.resets_at);
  }));
}
export function parseDevinUsage(value: unknown): UsageSnapshot {
  const status = record(record(value).userStatus ?? record(value).user_status);
  const plan = record(status.planStatus ?? status.plan_status);
  const daily = plan.dailyQuotaRemainingPercent ?? plan.daily_quota_remaining_percent;
  const weekly = plan.weeklyQuotaRemainingPercent ?? plan.weekly_quota_remaining_percent;
  const micros = plan.overageBalanceMicros ?? plan.overage_balance_micros;
  const amount = typeof micros === 'number' || typeof micros === 'string' ? Number(micros) : NaN;
  return snapshot([
    window('daily', finite(daily) && daily >= 0 && daily <= 100 ? 100 - daily : undefined, plan.dailyQuotaResetAtUnix ?? plan.daily_quota_reset_at_unix),
    window('weekly', finite(weekly) && weekly >= 0 && weekly <= 100 ? 100 - weekly : undefined, plan.weeklyQuotaResetAtUnix ?? plan.weekly_quota_reset_at_unix),
  ], record(plan.planInfo ?? plan.plan_info).planName ?? record(plan.planInfo ?? plan.plan_info).plan_name,
  Number.isFinite(amount) && amount >= 0 ? { value: amount / 1_000_000, currency: 'USD' } : undefined);
}

/** Read-only account endpoints; model tokens are never used to infer subscription quota. */
export async function readUsage(provider: string, token: string, request: typeof fetch, signal?: AbortSignal): Promise<UsageSnapshot> {
  const deadline = AbortSignal.timeout(15000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let url: string, init: RequestInit;
  if (provider === 'openai-codex') {
    let claims: Record<string, unknown> = {};
    try { claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()); } catch { /* opaque tokens have no account header */ }
    const accountId = record(claims['https://api.openai.com/auth']).chatgpt_account_id;
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json', originator: 'codex_cli_rs' };
    if (typeof accountId === 'string') headers['chatgpt-account-id'] = accountId;
    url = 'https://chatgpt.com/backend-api/wham/usage'; init = { headers };
  } else if (provider === 'anthropic') {
    url = 'https://api.anthropic.com/api/oauth/usage';
    init = { headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' } };
  } else if (provider === 'devin') {
    const key = token.startsWith('devin-session-token$') ? token : `devin-session-token$${token}`;
    url = 'https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus';
    init = { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify({ metadata: { ide_name: 'devin-cli', ide_version: '3000.11.3', extension_name: 'devin', extension_version: '3000.11.3', api_key: key, locale: 'en-US', os: process.platform, auth_source: 'API_KEY' } }) };
  } else throw new Error('Unsupported subscription provider.');
  const response = await request(url, { ...init, signal: combined });
  if (!response.ok) throw new UsageError(response.status);
  const value: unknown = await response.json();
  return provider === 'devin' ? parseDevinUsage(value) : provider === 'anthropic' ? parseClaudeUsage(value) : parseCodexUsage(value);
}
export class UsageError extends Error { constructor(readonly status: number) { super(`Usage request failed (${status}).`); } }
