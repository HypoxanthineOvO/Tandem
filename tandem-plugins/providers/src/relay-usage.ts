import { createHash } from 'node:crypto';
import type { QuerySpec, QuotaConnector } from './quota-types.js';
import { UsageError, type UsageSnapshot } from './usage.js';

export interface RelayBilling { billingMultiplier?: number; initialBalanceUSD?: number; billingBaselineUsedUSD?: number; billingKeyFingerprint?: string }
export interface RelayUsageConfig {
  baseUrl: string;
  format?: 'newapi' | 'oneapi' | 'sub2api' | 'custom';
  statusPath?: string;
  accountPath?: string;
  tokenPath?: string;
  dataPath?: string;
  remainingField?: string;
  usedField?: string;
  unlimitedField?: string;
  currency?: 'USD' | 'CNY';
  unitsPerCurrency?: number;
  managementUserId?: string;
  managementUserIdHeader?: string;
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
type Profile = 'account' | 'token';
type Options = QuotaConnector['parserOptions'];

export function relayQueryPaths(profile: Profile, options?: Options): string[] {
  const path = (key: string, fallback: string): string => {
    const value = options?.[key] ?? fallback;
    if (typeof value !== 'string' || (!/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\/?$/.test(value) || value.split('/').some(segment => segment === '.' || segment === '..'))) throw new Error('Invalid relay quota path');
    return value;
  };
  const usage = profile === 'account' ? path('accountPath', '/api/user/self') : path('tokenPath', '/api/usage/token/');
  if (options?.unitsPerCurrency !== undefined) {
    if (!amount(options.unitsPerCurrency) || options.unitsPerCurrency === 0 || !['USD', 'CNY'].includes(String(options.currency))) throw new Error('Invalid relay quota unit');
    return [usage];
  }
  return [path('statusPath', '/api/status'), usage];
}

export function relayQueryURL(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (!(base.protocol === 'https:' || base.protocol === 'http:' && loopback) || base.username || base.password || base.search || base.hash) throw new Error('Invalid relay quota origin');
  return new URL(base.origin + base.pathname.replace(/\/$/, '').replace(/\/v1$/, '') + path);
}

export function relayQuotaQueries(config: RelayUsageConfig, profile: Profile, credentialRef: string): QuerySpec[] {
  return relayQueryPaths(profile, { ...config }).map((path, index, paths) => {
    const url = relayQueryURL(config.baseUrl, path);
    const headers: QuerySpec['headers'] = {};
    if (index === paths.length - 1) {
      headers.Authorization = { credentialRef, prefix: 'Bearer ' };
      if (profile === 'account' && config.managementUserId) {
        const header = config.managementUserIdHeader ?? 'New-Api-User';
        if (!/^[A-Za-z0-9-]+$/.test(header) || /^(authorization|proxy-authorization|cookie|host|connection|content-length|transfer-encoding|forwarded|x-forwarded-.*)$/i.test(header)) throw new Error('Invalid relay quota user ID header');
        headers[header] = { literal: config.managementUserId };
      }
    }
    return { url: url.href, method: 'GET', headers, allowedOrigins: [url.origin] };
  });
}

export function relayField(value: unknown, path: string): unknown {
  return path ? path.split('.').reduce<unknown>((node, key) => Object.hasOwn(object(node), key) ? object(node)[key] : undefined, value) : value;
}

export function relayUsageFields(profile: Profile, options?: Options) {
  return {
    remaining: String(options?.remainingField ?? (profile === 'account' ? 'quota' : 'total_available')),
    used: String(options?.usedField ?? (profile === 'account' ? 'used_quota' : 'total_used')),
    unlimited: options?.unlimitedField === undefined && profile === 'token' && (options?.format === undefined || ['newapi', 'oneapi'].includes(String(options.format))) ? 'unlimited_quota' : String(options?.unlimitedField ?? ''),
  };
}

/** Quota reads use the explicitly configured origin and scope. */
export async function readRelayUsage(modelToken: string, managementToken: string | undefined, billing: RelayBilling,
  config: RelayUsageConfig, request: typeof fetch, signal?: AbortSignal): Promise<UsageSnapshot> {
  const combined = AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]);
  async function read(query: QuerySpec, token?: string, dataPath = 'data'): Promise<Record<string, unknown>> {
    const headers = new Headers({ accept: 'application/json' });
    for (const [name, value] of Object.entries(query.headers)) {
      if ('literal' in value) headers.set(name, value.literal);
      else if (token) headers.set(name, `Bearer ${token}`);
    }
    const response = await request(query.url, { headers, redirect: 'error', signal: combined });
    if (!response.ok) throw new UsageError(response.status);
    const reader = response.body?.getReader(); if (!reader) throw new Error('usageNotReported');
    let bytes = 0; const chunks: Uint8Array[] = [];
    try { while (true) { const next = await reader.read(); if (next.done) break; bytes += next.value.byteLength; if (bytes > 65536) throw new Error('usageNotReported'); chunks.push(next.value); } }
    finally { await reader.cancel(); }
    const envelope = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (envelope.success === false || envelope.code === false) throw new Error('usageRejected');
    return object(relayField(envelope, dataPath));
  }
  const scope = managementToken ? 'account' : 'token';
  const queries = relayQuotaQueries(config, scope, 'relay');
  const status = queries.length === 2 ? await read(queries[0]!) : undefined;
  const unit = config.unitsPerCurrency ?? status?.quota_per_unit;
  const currency = config.currency ?? status?.quota_display_type;
  if (!amount(unit) || unit === 0 || currency !== 'USD' && currency !== 'CNY') throw new Error('relayCurrencyUnsupported');
  const data = await read(queries.at(-1)!, managementToken ?? modelToken, config.dataPath);
  const fields = relayUsageFields(scope, { ...config });
  const left = !fields.unlimited || relayField(data, fields.unlimited) === false ? relayField(data, fields.remaining) : undefined;
  const used = relayField(data, fields.used);
  const multiplier = billing.billingMultiplier, initial = billing.initialBalanceUSD;
  if (multiplier !== undefined && (!amount(multiplier) || multiplier <= 0) || initial !== undefined && !amount(initial)) throw new Error('relayBillingInvalid');
  const usedUSD = currency === 'USD' && amount(used) ? used / unit : undefined;
  const baselineMatches = billing.billingKeyFingerprint === createHash('sha256').update(modelToken).digest('hex');
  const estimate = !managementToken && initial !== undefined && baselineMatches && usedUSD !== undefined && amount(billing.billingBaselineUsedUSD) && usedUSD >= billing.billingBaselineUsedUSD
    ? Math.max(0, initial - (usedUSD - billing.billingBaselineUsedUSD)) : undefined;
  const balance = amount(left) ? { value: left / unit, currency } : undefined;
  return { state: balance || usedUSD !== undefined ? 'ready' : 'unavailable', checkedAt: Date.now(), windows: [], balance,
    detail: managementToken ? undefined : 'relayTokenScope',
    billing: { scope, ...(multiplier === undefined ? {} : { multiplier }), ...(initial === undefined ? {} : { initialBalanceUSD: initial }),
      ...(balance && currency === 'USD' && multiplier !== undefined ? { equivalentBalanceUSD: balance.value / multiplier } : {}),
      ...(usedUSD === undefined ? {} : { usedUSD }),
      ...(estimate === undefined ? {} : { estimatedBalanceUSD: estimate, ...(multiplier === undefined ? {} : { estimatedEquivalentUSD: estimate / multiplier }) }) } };
}
