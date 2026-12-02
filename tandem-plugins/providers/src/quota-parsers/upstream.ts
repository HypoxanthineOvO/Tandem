import type { ParserContext, QuotaBinding, QuotaReadResult } from '../quota-types.js';
import { base, fail, instant, numeric, object, percent, ratio, unbounded } from './common.js';

function modelScope(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, metric: string, family?: string, exact?: string, reportMissing = true): string[] | undefined | false {
  if (!family && !exact) return undefined;
  if (exact) {
    if (b.modelIds?.length && !b.modelIds.includes(exact)) return false;
    return [exact];
  }
  const ids = b.modelIds?.filter(id => id.toLowerCase().includes(family!.toLowerCase()));
  if (!ids?.length) { if (reportMissing) fail(r, 'not-reported', b, metric); return false; }
  return ids;
}
export function codex(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const data = object(value), limit = object(data.rate_limit);
  for (const key of ['primary_window', 'secondary_window']) {
    if (!(key in limit) || limit[key] === null) continue;
    const w = object(limit[key]), duration = numeric(w.limit_window_seconds), metric = `codex.${key}`;
    if (w.limit_window_seconds !== undefined && (duration === undefined || duration <= 0)) { fail(r, 'schema-mismatch', b, metric); continue; }
    const after = numeric(w.reset_after_seconds);
    if (w.reset_at === undefined && w.reset_after_seconds !== undefined && (after === undefined || after < 0)) { fail(r, 'schema-mismatch', b, metric); continue; }
    const reset = w.reset_at ?? (after === undefined ? undefined : (at / 1000 + after));
    const label = duration === 18000 ? 'fiveHour' : duration === 604800 ? 'weekly' : duration === undefined ? key : `${duration}s`;
    ratio(ctx, r, b, metric, label, w.used_percent, reset, at);
  }
}
export function claude(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const data = object(value), before = r.snapshots.length;
  let skippedMetric: string | undefined;
  if (Array.isArray(data.limits)) {
    const seen = new Set<string>();
    for (const raw of data.limits) {
      const w = object(raw), model = object(object(w.scope).model), exact = typeof model.id === 'string' ? model.id : undefined;
      const display = typeof model.display_name === 'string' ? model.display_name : undefined;
      const kind = typeof w.kind === 'string' ? w.kind : undefined;
      if (!kind) { fail(r, 'schema-mismatch', b); continue; }
      const metric = `claude.${kind}${exact || display ? `.${exact ?? display}` : ''}`;
      if (seen.has(metric)) { fail(r, 'schema-mismatch', b, metric); continue; } seen.add(metric);
      const family = /opus/i.test(display ?? kind) ? 'opus' : /sonnet/i.test(display ?? kind) ? 'sonnet' : /fable/i.test(display ?? kind) ? 'fable' : /haiku/i.test(display ?? kind) ? 'haiku' : undefined;
      if ((!['session', 'weekly_all'].includes(kind) || display) && !family && !exact) { skippedMetric ??= metric; continue; }
      const ids = modelScope(ctx, r, b, metric, family, exact, false);
      if (ids === false) { if (family) skippedMetric ??= metric; continue; }
      ratio(ctx, r, b, metric, kind === 'session' ? 'fiveHour' : kind === 'weekly_all' ? 'weekly' : display ?? kind, w.percent, w.resets_at, at, ids);
    }
    if (r.snapshots.length === before && skippedMetric && !r.failures.some(f => f.bindingId === b.id)) fail(r, 'not-reported', b, skippedMetric);
    return;
  }
  for (const [key, label, family] of [['five_hour', 'fiveHour'], ['seven_day', 'weekly'], ['seven_day_opus', 'Opus', 'opus'], ['seven_day_sonnet', 'Sonnet', 'sonnet'], ['seven_day_fable', 'Fable', 'fable'], ['seven_day_haiku', 'Haiku', 'haiku']]) {
    if (data[key!] === undefined || data[key!] === null) continue;
    const w = object(data[key!]), metric = `claude.${key}`;
    const ids = modelScope(ctx, r, b, metric, family, undefined, false);
    if (ids === false) { if (family) skippedMetric ??= metric; continue; }
    ratio(ctx, r, b, metric, label!, w.utilization, w.resets_at, at, ids);
  }
  if (r.snapshots.length === before && skippedMetric && !r.failures.some(f => f.bindingId === b.id)) fail(r, 'not-reported', b, skippedMetric);
}
export function deepseek(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const data = object(value);
  if (!Array.isArray(data.balance_infos)) { fail(r, 'not-reported', b); return; }
  const currencies = new Set<string>();
  for (const raw of data.balance_infos) {
    const w = object(raw), n = numeric(w.total_balance), currency = w.currency;
    if (n === undefined || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || currencies.has(currency)) { fail(r, 'schema-mismatch', b); continue; }
    currencies.add(currency);
    r.snapshots.push({ ...base(ctx, b, `balance.${currency}`, at), kind: 'balance', sourceKind: 'gateway-budget', budgetOwner: 'official', denomination: { unit: 'money', currency }, remaining: n });
  }
}
export function devin(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const d = object(value), status = object(d.userStatus ?? d.user_status), p = object(status.planStatus ?? status.plan_status);
  for (const k of ['daily', 'weekly']) {
    const value = p[`${k}QuotaRemainingPercent`] ?? p[`${k}_quota_remaining_percent`];
    if (value !== undefined) { const n = percent(value); ratio(ctx, r, b, `devin.${k}`, k, n === undefined ? null : 100 - n, p[`${k}QuotaResetAtUnix`] ?? p[`${k}_quota_reset_at_unix`], at); }
  }
  const micros = p.overageBalanceMicros ?? p.overage_balance_micros;
  if (micros !== undefined) {
    const n = numeric(micros);
    if (n === undefined) fail(r, 'schema-mismatch', b, 'balance.USD');
    else r.snapshots.push({ ...base(ctx, b, 'balance.USD', at), kind: 'balance', sourceKind: 'gateway-budget', budgetOwner: 'official', denomination: { unit: 'money', currency: 'USD' }, remaining: n / 1_000_000 });
  }
}
export function kimi(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const d = object(value), u = object(d.usages);
  for (const [key, label] of [['limit_5h', 'fiveHour'], ['limit_7d', 'weekly'], ['limit_month_total', 'monthlyTotal'], ['limit_month_code', 'monthlyCoding']]) {
    if (u[key!] === undefined || u[key!] === null) continue;
    const w = object(u[key!]), n = numeric(w.used_ratio);
    ratio(ctx, r, b, `kimi.${key}`, label!, n !== undefined && n >= 0 && n <= 1 ? n * 100 : null, w.reset_time, at);
  }
  const wallet = object(d.boosterWallet), balance = object(wallet.balance), currency = object(wallet.monthlyChargeLimit).currency ?? object(wallet.monthlyUsed).currency;
  if (balance.type === 'BOOSTER') {
    const amount = numeric(balance.amountLeft);
    if (amount === undefined || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) fail(r, 'schema-mismatch', b, 'kimi.booster');
    else r.snapshots.push({ ...base(ctx, b, 'kimi.booster', at), kind: 'balance', sourceKind: 'gateway-budget', budgetOwner: 'official', denomination: { unit: 'money', currency }, remaining: amount / 100_000_000 });
  }
}
export function glm(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const d = object(value);
  if (d.success === false || d.code !== undefined && numeric(d.code) !== 200) { fail(r, 'schema-mismatch', b); return; }
  const limits = object(d.data).limits, seen = new Set<string>();
  for (const raw of Array.isArray(limits) ? limits : []) {
    const w = object(raw); if (!['TOKENS_LIMIT', 'CREDIT_LIMIT', 'TIME_LIMIT'].includes(String(w.type))) continue;
    const metric = `glm.${w.type}.${w.unit ?? ''}.${w.number ?? ''}`;
    if (seen.has(metric)) { fail(r, 'schema-mismatch', b, metric); continue; } seen.add(metric);
    const unit = numeric(w.unit), count = numeric(w.number), label = unit === 3 && count === 5 ? 'fiveHour' : unit === 6 && count === 1 ? 'weekly' : w.type === 'TIME_LIMIT' ? 'monthlyTools' : 'creditWindow';
    ratio(ctx, r, b, metric, label, w.percentage, w.nextResetTime, at);
  }
}
export function minimax(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  const d = object(value), status = object(d.base_resp).status_code;
  if (status !== undefined && numeric(status) !== 0) { fail(r, numeric(status) === 2057 || numeric(status) === 2062 ? 'unsupported' : 'schema-mismatch', b); return; }
  const seen = new Set<string>();
  for (const raw of Array.isArray(d.model_remains) ? d.model_remains : []) {
    const w = object(raw), model = typeof w.model_name === 'string' ? w.model_name : undefined;
    if (!model || seen.has(model)) { fail(r, 'schema-mismatch', b); continue; } seen.add(model);
    const ids = model === 'general' ? undefined : modelScope(ctx, r, b, 'minimax', undefined, model); if (ids === false) continue;
    for (const weekly of [false, true]) {
      const prefix = weekly ? 'current_weekly_' : 'current_interval_', metric = `minimax.${model}.${weekly ? 'weekly' : 'interval'}`;
      if (numeric(w[`${prefix}status`]) === 3) {
        const rawEnd = weekly ? w.weekly_end_time : w.end_time;
        const end = instant(rawEnd);
        if (rawEnd != null && end === undefined) fail(r, 'schema-mismatch', b, metric);
        else unbounded(ctx, r, b, metric, at, end);
        continue;
      }
      if (weekly && w.weekly_boost_permille !== undefined && numeric(w.weekly_boost_permille) !== 1000) { fail(r, 'unsupported', b, metric); continue; }
      if (w[`${prefix}remaining_percent`] === undefined) continue;
      const remaining = percent(w[`${prefix}remaining_percent`]), start = weekly ? w.weekly_start_time : w.start_time, end = weekly ? w.weekly_end_time : w.end_time;
      const startAt = instant(start), endAt = instant(end), duration = startAt !== undefined && endAt !== undefined ? endAt - startAt : undefined;
      const label = weekly ? 'weekly' : duration === 18000000 ? 'fiveHour' : duration === 86400000 ? 'daily' : 'currentWindow';
      ratio(ctx, r, b, metric, label, remaining === undefined ? null : 100 - remaining, end, at, ids, start);
    }
  }
}
export function antigravity(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number): void {
  // Preserve exact model ids: one model's quota never stands for the whole Google account.
  for (const [id, raw] of Object.entries(object(object(value).models))) {
    if (b.modelIds?.length && !b.modelIds.includes(id)) continue;
    const q = object(object(raw).quotaInfo); if (!Object.keys(q).length) continue;
    const n = numeric(q.remainingFraction);
    ratio(ctx, r, b, `antigravity.${id}`, id, n !== undefined && n >= 0 && n <= 1 ? (1 - n) * 100 : null, q.resetTime, at, [id]);
  }
}
