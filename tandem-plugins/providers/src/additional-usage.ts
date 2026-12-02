import { UsageError, type UsageSnapshot, type UsageWindow } from './usage.js';

export type AdditionalUsageKind = 'kimi' | 'glm' | 'deepseek' | 'minimax';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
function percent(value: unknown): number | undefined {
  const parsed = number(value);
  return parsed !== undefined && parsed >= 0 && parsed <= 100 ? parsed : undefined;
}
function instant(value: unknown): number | undefined {
  const numeric = number(value);
  const parsed = numeric !== undefined ? numeric * (numeric < 1e12 ? 1000 : 1) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 8.64e15 ? parsed : undefined;
}
function unavailable(detail = 'usageNotReported'): UsageSnapshot {
  return { state: 'unavailable', checkedAt: Date.now(), windows: [], detail };
}
function ready(windows: UsageWindow[], balance?: UsageSnapshot['balance'], plan?: string, detail?: string): UsageSnapshot {
  if (!windows.length && balance === undefined) return unavailable(detail);
  return { state: 'ready', checkedAt: Date.now(), windows, ...(balance === undefined ? {} : { balance }), ...(plan ? { plan } : {}), ...(detail ? { detail } : {}) };
}
function addWindow(windows: UsageWindow[], label: string, used: number | undefined, reset: unknown): void {
  if (used === undefined) return;
  const resetsAt = instant(reset);
  windows.push({ label, usedPercent: used, ...(resetsAt === undefined ? {} : { resetsAt }) });
}

/** Kimi Code's current /usages schema, also used by VSPi packages/oauth/src/managed-usage.ts. */
function kimiUsage(value: unknown): UsageSnapshot {
  const data = object(value), usages = object(data.usages), windows: UsageWindow[] = [];
  for (const [key, label] of [['limit_5h', 'fiveHour'], ['limit_7d', 'weekly'], ['limit_month_total', 'monthlyTotal'], ['limit_month_code', 'monthlyCoding']]) {
    const quota = object(usages[key!]), ratio = number(quota.used_ratio);
    addWindow(windows, label!, ratio !== undefined && ratio >= 0 && ratio <= 1 ? ratio * 100 : undefined, quota.reset_time);
  }
  const wallet = object(data.boosterWallet), rawBalance = object(wallet.balance);
  const amount = number(rawBalance.amountLeft);
  const currency = object(wallet.monthlyChargeLimit).currency ?? object(wallet.monthlyUsed).currency;
  // Kimi stores one currency unit as 100 cents × 1,000,000 fixed-point units.
  // No currency is assumed when the response omits it.
  const balance = rawBalance.type === 'BOOSTER' && amount !== undefined && amount >= 0 && (currency === 'CNY' || currency === 'USD')
    ? { value: amount / 100_000_000, currency } : undefined;
  return ready(windows, balance);
}

/** Official Z.ai plugin endpoint; CREDIT_LIMIT is also returned by current domestic plans. */
function glmUsage(value: unknown): UsageSnapshot {
  const response = object(value);
  if (response.success === false || (response.code !== undefined && number(response.code) !== 200)) return unavailable('usageRejected');
  const data = object(response.data), windows: UsageWindow[] = [];
  for (const raw of Array.isArray(data.limits) ? data.limits : []) {
    const limit = object(raw);
    if (!['TOKENS_LIMIT', 'CREDIT_LIMIT', 'TIME_LIMIT'].includes(String(limit.type))) continue;
    const unit = number(limit.unit), count = number(limit.number);
    const label = unit === 3 && count === 5 ? 'fiveHour' : unit === 6 && count === 1 ? 'weekly'
      : limit.type === 'TIME_LIMIT' ? 'monthlyTools'
        : limit.type === 'TOKENS_LIMIT' && unit === undefined ? 'fiveHour' : 'creditWindow';
    addWindow(windows, label, percent(limit.percentage), limit.nextResetTime);
  }
  return ready(windows, undefined, typeof data.level === 'string' ? data.level : undefined);
}

/** https://api-docs.deepseek.com/api/get-user-balance/; currencies are never combined. */
function deepseekUsage(value: unknown): UsageSnapshot {
  const data = object(value);
  for (const raw of Array.isArray(data.balance_infos) ? data.balance_infos : []) {
    const item = object(raw), amount = number(item.total_balance);
    if (amount !== undefined && (item.currency === 'CNY' || item.currency === 'USD')) return ready([], { value: amount, currency: item.currency });
  }
  return unavailable();
}

/**
 * MiniMax-AI/cli src/types/api.ts and src/output/quota-table.ts define explicit
 * remaining percentages. Historical usage_count fields changed direction;
 * without an explicit percentage this adapter does not guess their meaning.
 */
function minimaxUsage(value: unknown): UsageSnapshot {
  const data = object(value), status = number(object(data.base_resp).status_code);
  if (status !== undefined && status !== 0) return unavailable(status === 2057 ? 'unsupportedKeyType' : status === 2062 ? 'subscriptionRequired' : 'usageRejected');
  const windows: UsageWindow[] = [];
  let unrepresentable = false;
  for (const raw of Array.isArray(data.model_remains) ? data.model_remains : []) {
    const row = object(raw), model = typeof row.model_name === 'string' && row.model_name ? row.model_name : undefined;
    if (!model) continue;
    for (const weekly of [false, true]) {
      const prefix = weekly ? 'current_weekly_' : 'current_interval_';
      const remaining = percent(row[`${prefix}remaining_percent`]);
      const boost = number(row.weekly_boost_permille);
      // Unlimited and boosted quota cannot be represented faithfully as usedPercent.
      if (number(row[`${prefix}status`]) === 3 || (weekly && boost !== undefined && boost !== 1000)) {
        unrepresentable = true; continue;
      }
      const start = instant(weekly ? row.weekly_start_time : row.start_time);
      const end = instant(weekly ? row.weekly_end_time : row.end_time);
      const duration = start !== undefined && end !== undefined ? end - start : undefined;
      const label = weekly ? 'weekly' : duration === 18_000_000 ? 'fiveHour' : duration === 86_400_000 ? 'daily' : 'currentWindow';
      addWindow(windows, model === 'general' ? label : `${model} · ${label}`, remaining === undefined ? undefined : 100 - remaining, weekly ? row.weekly_end_time : row.end_time);
    }
  }
  return ready(windows, undefined, undefined, unrepresentable ? 'quotaWindowNotRepresentable' : undefined);
}

/**
 * Query only the selected official account endpoint, using a token resolved by
 * the caller's native credential service. No model request, credential storage,
 * cross-region retry, or credential-bearing redirect is performed.
 * region is cn/global; MiniMax requires an explicit region because its accounts
 * are separate. Kimi and GLM default to the domestic deployment.
 */
export async function readAdditionalUsage(kind: AdditionalUsageKind, token: string, request: typeof fetch, signal?: AbortSignal, region?: string): Promise<UsageSnapshot> {
  if (!token.trim() || /[\r\n]/.test(token)) return unavailable('notConnected');
  if (region !== undefined && region !== 'cn' && region !== 'global') return unavailable('unsupportedRegion');
  if (kind === 'minimax' && region === undefined) return unavailable('regionRequired');
  // Ordinary MiniMax API keys represent a different billing account. The
  // balance API does not supply a currency in its documented response schema.
  if (kind === 'minimax' && token.startsWith('sk-api-')) return unavailable('unsupportedKeyType');
  const global = region === 'global';
  const url = kind === 'kimi' ? `https://${global ? 'api.kimi.ai' : 'api.kimi.com'}/coding/v1/usages`
    : kind === 'glm' ? `https://${global ? 'api.z.ai' : 'open.bigmodel.cn'}/api/monitor/usage/quota/limit`
      : kind === 'deepseek' ? 'https://api.deepseek.com/user/balance'
        : `https://${global ? 'api.minimax.io' : 'api.minimax.cn'}/v1/token_plan/remains`;
  const deadline = AbortSignal.timeout(15000);
  const response = await request(url, {
    method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { authorization: kind === 'glm' ? token : `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!response.ok) throw new UsageError(response.status);
  let value: unknown;
  try { value = await response.json(); } catch { return unavailable('usageNotReported'); }
  return kind === 'kimi' ? kimiUsage(value) : kind === 'glm' ? glmUsage(value) : kind === 'deepseek' ? deepseekUsage(value) : minimaxUsage(value);
}
