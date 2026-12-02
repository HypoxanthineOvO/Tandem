import { relayField, relayQueryPaths, relayUsageFields } from '../relay-usage.js';
import type { AmountUnit, QuotaConnector, QuotaParser } from '../quota-types.js';
import { base, bindings, configuredQuery, fail, failure, finish, instant, numeric, object, ParserError, requested, result, unbounded, validateIdentity } from './common.js';

function validate(c: QuotaConnector) {
  const errors = validateIdentity(c, 'newapi-balance', ['account', 'token']);
  try {
    const paths = relayQueryPaths(c.parser.apiProfile === 'account' ? 'account' : 'token', c.parserOptions);
    if (c.query.length && (c.query.length !== paths.length || paths.some((path, i) => !configuredQuery(c, i, path, 'GET')))) errors.push('Query positions must match the explicit relay quota profile');
  } catch { errors.push('Invalid relay quota configuration'); }
  const multiplier = c.parserOptions?.billingMultiplier;
  if (multiplier !== undefined && (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0)) errors.push('Invalid configured multiplier');
  return { errors };
}
function envelope(value: unknown, dataPath = 'data', requireSuccess = true): Record<string, unknown> {
  const e = object(value);
  const data = relayField(e, dataPath);
  if ((requireSuccess ? e.success !== true : e.success === false) || e.code === false || !data || typeof data !== 'object' || Array.isArray(data)) throw new ParserError('schema-mismatch');
  return object(data);
}
export const newapiParser: QuotaParser = {
  id: 'newapi-balance', version: 1, supportedProfiles: ['account', 'token'], validate,
  async read(ctx) {
    const r = result(ctx), selected = bindings(ctx), profile = ctx.connector.parser.apiProfile;
    if (validate(ctx.connector).errors.length) { fail(r, 'schema-mismatch'); return finish(r); }
    if (!ctx.connector.query.length) { fail(r, 'not-configured'); return finish(r); }
    // One credential-bearing query is exactly one account/token scope; never copy across keys.
    if (selected.length !== 1 || selected[0]!.scope.kind !== profile) { fail(r, 'account-unmatched'); return finish(r); }
    const b = selected[0]!;
    try {
      const options = ctx.connector.parserOptions;
      const custom = options?.format === 'custom' || options?.format === 'sub2api';
      const usageIndex = ctx.connector.query.length - 1;
      const unitInfo = usageIndex ? envelope((await requested(ctx, 0)).body, 'data', !custom) : {};
      const perUnit = numeric(options?.unitsPerCurrency ?? unitInfo.quota_per_unit);
      if (perUnit === undefined || perUnit <= 0) throw new ParserError('schema-mismatch');
      const display = options?.currency ?? unitInfo.quota_display_type;
      if (typeof display !== 'string' || !display.trim()) throw new ParserError('schema-mismatch');
      const currency = display === 'USD' || display === 'CNY' ? display : undefined;
      const label = typeof options?.pointsLabel === 'string' ? options.pointsLabel : `quota (${display})`;
      const denomination: AmountUnit = currency ? { unit: 'money', currency } : { unit: 'points', label };
      const scale = currency ? perUnit : 1;
      const reply = await requested(ctx, usageIndex);
      const data = envelope(reply.body, typeof options?.dataPath === 'string' ? options.dataPath : 'data', !custom);
      const at = reply.receivedAt;
      const metric = profile === 'account' ? 'account.balance' : 'token.limit';
      const common = base(ctx, b, metric, at);
      const fields = relayUsageFields(profile === 'account' ? 'account' : 'token', options);
      const rawLeft = relayField(data, fields.remaining), usedRaw = relayField(data, fields.used);
      const left = numeric(rawLeft), used = numeric(usedRaw);
      const unlimited = fields.unlimited ? relayField(data, fields.unlimited) : false;
      if (fields.unlimited && typeof unlimited !== 'boolean') throw new ParserError('schema-mismatch');
      if (unlimited === true) {
        const rawExpiry = data.expired_time;
        const expiresAt = rawExpiry === undefined || rawExpiry === -1 ? undefined : instant(rawExpiry, 's');
        if (rawExpiry !== undefined && rawExpiry !== -1 && expiresAt === undefined) fail(r, 'schema-mismatch', b, metric);
        else unbounded(ctx, r, b, metric, at, expiresAt);
      }
      else if (left === undefined) fail(r, rawLeft === undefined ? 'not-reported' : 'schema-mismatch', b, metric);
      else if (!Number.isFinite(left / scale)) fail(r, 'schema-mismatch', b, metric);
      else {
        const group = typeof data.group === 'string' && data.group ? { id: data.group, name: data.group } : undefined;
        const expiryRaw = data.expired_time;
        // New API's -1 means no expiry, not a negative timestamp.
        const expiresAt = expiryRaw === undefined || expiryRaw === -1 ? undefined : instant(expiryRaw, 's');
        if (expiryRaw !== undefined && expiryRaw !== -1 && expiresAt === undefined) fail(r, 'schema-mismatch', b, metric);
        else {
          const configured = ctx.connector.parserOptions?.billingMultiplier, reported = data.group_ratio;
          const reportedValue = numeric(reported), multiplier = typeof configured === 'number' ? configured : reportedValue;
          if (reported !== undefined && (reportedValue === undefined || reportedValue <= 0)) fail(r, 'schema-mismatch', b, metric);
          const applicable = multiplier !== undefined && multiplier > 0 && (group !== undefined || profile === 'token' || typeof configured === 'number') && Number.isFinite(left / scale / multiplier);
          r.snapshots.push({ ...common, kind: 'balance', sourceKind: 'gateway-budget', budgetOwner: 'relay', denomination, remaining: left / scale,
            ...(group ? { group } : {}), ...(expiresAt === undefined ? {} : { expiresAt }),
            ...(applicable ? { multiplier: { value: multiplier, appliesTo: group || profile === 'account' ? 'group' as const : 'token' as const, basis: typeof configured === 'number' ? 'configured billingMultiplier' : 'reported group_ratio', origin: typeof configured === 'number' ? 'configured' as const : 'reported' as const }, equivalent: { value: left / scale / multiplier, basis: 'remaining / multiplier; same denomination' } } : {}) });
        }
      }
      if (used !== undefined && used >= 0 && Number.isFinite(used / scale)) r.snapshots.push({ ...base(ctx, b, `${profile}.used`, at), kind: 'usage', sourceKind: 'spend', budgetOwner: 'relay', denomination, used: used / scale, coverage: 'gateway-only' });
      else if (usedRaw !== undefined) fail(r, 'schema-mismatch', b, `${profile}.used`);
    } catch (error) { fail(r, failure(error), b); }
    return finish(r);
  },
};
