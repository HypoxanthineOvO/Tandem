import type { AccountDiscovery, ParserContext, QuotaBinding, QuotaConnector, QuotaParser } from '../quota-types.js';
import { bindings, checkStatus, configuredQuery, fail, failBinding, failure, finish, instant, object, ParserError, requested, result, validateIdentity } from './common.js';
import { claude, codex } from './upstream.js';

/** Both profiles are pinned to public CLIProxyAPI v8.0.72 handlers, not auto-detected. */
const PROFILES = {
  v8: { list: '/v8/management/credentials', call: '/v8/management/requests/api-call' },
  'v0-compat': { list: '/v0/management/auth-files', call: '/v0/management/api-call' },
} as const;
function validate(c: QuotaConnector) {
  const errors = validateIdentity(c, 'cpa', Object.keys(PROFILES));
  const profile = PROFILES[c.parser.apiProfile as keyof typeof PROFILES];
  if (profile && c.query.length && (!configuredQuery(c, 0, profile.list, 'GET') || c.query.length > 1 && !configuredQuery(c, 1, profile.call, 'POST'))) errors.push('CPA queries must match the selected API profile');
  return { errors };
}
async function list(ctx: ParserContext): Promise<Record<string, unknown>[]> {
  if (validate(ctx.connector).errors.length) throw new ParserError('schema-mismatch');
  if (!ctx.connector.query.length) throw new ParserError('not-configured');
  const response = await requested(ctx, 0), data = object(response.body);
  // v8 and v0 use the SAME fixed handler in this tag. Do not accept guessed alternate envelopes.
  if (!Array.isArray(data.files) || data.has_more === true) throw new ParserError('schema-mismatch');
  const rows = data.files.map(object), seen = new Set<string>();
  for (const row of rows) {
    if (typeof row.auth_index !== 'string' || !row.auth_index || seen.has(row.auth_index)) throw new ParserError('schema-mismatch');
    if (row.disabled !== undefined && typeof row.disabled !== 'boolean' || row.requires_sign_in !== undefined && typeof row.requires_sign_in !== 'boolean') throw new ParserError('schema-mismatch');
    seen.add(row.auth_index);
  }
  return rows;
}
function accountState(row: Record<string, unknown>, now: number): AccountDiscovery['accounts'][number]['state'] {
  if (row.disabled === true || row.status === 'disabled') return 'disabled';
  const expires = instant(row.expires_at ?? row.expires);
  if (row.requires_sign_in === true || row.status === 'requires_sign_in' || expires !== undefined && expires <= now) return 'sign-in-required';
  return row.status === 'active' || row.status === 'ready' ? 'available' : 'unknown';
}
export const cpaParser: QuotaParser = {
  id: 'cpa', version: 1, supportedProfiles: ['v8', 'v0-compat'], validate,
  async discover(ctx) {
    const rows = await list(ctx);
    return { accounts: rows.map(row => ({ externalRef: row.auth_index as string, ...(typeof row.label === 'string' && row.label ? { name: row.label } : {}), ...(typeof row.provider === 'string' ? { upstream: row.provider } : {}), state: accountState(row, ctx.now) })) };
  },
  async read(ctx) {
    const r = result(ctx), selected = bindings(ctx);
    if (!selected.length) { fail(r, 'account-unmatched'); return finish(r); }
    let rows: Record<string, unknown>[];
    try { rows = await list(ctx); } catch (error) { fail(r, failure(error)); return finish(r); }
    if (ctx.connector.query.length < 2) { fail(r, 'unsupported'); return finish(r); }
    const refs = new Set<string>();
    const admitted: Array<{ binding: QuotaBinding; ref: string; provider: 'claude' | 'codex' }> = [];
    for (const b of selected) {
      const ref = b.externalAccountRef;
      if (b.scope.kind !== 'account' || b.pairing === 'pending' || !ref || refs.has(ref)) { failBinding(ctx, r, 'account-unmatched', b); continue; }
      refs.add(ref);
      const row = rows.find(row => row.auth_index === ref);
      if (!row) { failBinding(ctx, r, 'account-unmatched', b); continue; }
      const state = accountState(row, ctx.now);
      if (state === 'disabled') { failBinding(ctx, r, 'forbidden', b); continue; }
      if (state === 'sign-in-required') { failBinding(ctx, r, 'auth-required', b); continue; }
      const provider = row.provider ?? row.type;
      if (provider !== 'claude' && provider !== 'codex') { fail(r, 'unsupported', b); continue; }
      admitted.push({ binding: b, ref, provider });
    }
    for (const { binding: b, ref, provider } of admitted) {
      try {
        // POST is only a management transport for these two fixed read-only GET endpoints.
        const payload = { auth_index: ref, method: 'GET', url: provider === 'claude' ? 'https://api.anthropic.com/api/oauth/usage' : 'https://chatgpt.com/backend-api/wham/usage',
          header: { Authorization: 'Bearer $TOKEN$', Accept: 'application/json', ...(provider === 'claude' ? { 'anthropic-beta': 'oauth-2025-04-20' } : { originator: 'codex_cli_rs' }) } };
        const reply = await requested(ctx, 1, undefined, payload), outer = object(reply.body);
        if (typeof outer.status_code !== 'number' || !Number.isInteger(outer.status_code)) throw new ParserError('schema-mismatch');
        checkStatus(outer.status_code);
        if (typeof outer.body !== 'string') throw new ParserError('schema-mismatch');
        let value: unknown; try { value = JSON.parse(outer.body); } catch { throw new ParserError('schema-mismatch'); }
        const before = r.snapshots.length;
        (provider === 'claude' ? claude : codex)(ctx, r, b, value, reply.receivedAt);
        if (r.snapshots.length === before && !r.failures.some(f => f.bindingId === b.id)) fail(r, 'not-reported', b);
      } catch (error) { failBinding(ctx, r, failure(error), b); }
    }
    return finish(r);
  },
};
