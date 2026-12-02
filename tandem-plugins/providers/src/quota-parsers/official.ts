import type { ParserContext, QuotaConnector, QuotaParser, QuotaBinding, QuotaReadResult } from '../quota-types.js';
import { bindings, checkStatus, fail, failure, finish, object, ParserError, result, validateIdentity } from './common.js';
import * as upstream from './upstream.js';

type Kind = 'openai-codex' | 'anthropic' | 'deepseek' | 'devin' | 'kimi' | 'glm' | 'minimax' | 'google-antigravity' | 'xiaomi' | 'legacy-cpa-file';
type Decode = (ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, value: unknown, at: number) => void;
const decode: Partial<Record<Kind, Decode>> = { 'openai-codex': upstream.codex, anthropic: upstream.claude, deepseek: upstream.deepseek, devin: upstream.devin, kimi: upstream.kimi, glm: upstream.glm, minimax: upstream.minimax, 'google-antigravity': upstream.antigravity, 'legacy-cpa-file': upstream.claude };
function validate(c: QuotaConnector, kind: Kind): { errors: string[] } {
  const id = kind === 'legacy-cpa-file' ? kind : `official-${kind}`;
  const errors = validateIdentity(c, id, [], true), region = c.parserOptions?.region;
  if (region !== undefined && region !== 'cn' && region !== 'global') errors.push('Unsupported region');
  if (kind === 'minimax' && region === undefined && c.parserOptions?.legacyAccountId === undefined) errors.push('MiniMax requires explicit region');
  return { errors };
}
export function officialParser(kind: Kind): QuotaParser {
  const id = kind === 'legacy-cpa-file' ? kind : `official-${kind}`;
  return { id, version: 1, supportedProfiles: [], validate: c => validate(c, kind), async read(ctx) {
    const r = result(ctx), selected = bindings(ctx);
    if (validate(ctx.connector, kind).errors.length) { fail(r, 'schema-mismatch'); return finish(r); }
    if (!decode[kind]) { fail(r, 'unsupported'); return finish(r); }
    if (!selected.length) { fail(r, 'account-unmatched'); return finish(r); }
    // Native access is single-account: never clone one owner's token across several local identities.
    if (selected.length !== 1 || selected[0]!.scope.kind !== 'account') { fail(r, 'account-unmatched'); return finish(r); }
    const b = selected[0]!;
    if (kind === 'legacy-cpa-file' && (b.pairing !== 'paired' || !b.routeAccount)) { fail(r, 'account-unmatched', b); return finish(r); }
    try {
      ctx.signal.throwIfAborted();
      if (!ctx.access || !ctx.fetch) throw new ParserError('not-configured');
      const access = await ctx.access();
      if (!access?.token || !access.token.trim() || /[\r\n]/.test(access.token)) throw new ParserError('auth-required');
      const token = access.token, region = ctx.connector.parserOptions?.region ?? 'cn', global = region === 'global';
      const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
      let url: string, init: RequestInit = {};
      if (kind === 'openai-codex') {
        url = 'https://chatgpt.com/backend-api/wham/usage'; headers.originator = 'codex_cli_rs';
        let claims: Record<string, unknown> = {};
        try { claims = object(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())); } catch { /* Opaque access tokens have no claims. */ }
        const accountId = object(claims['https://api.openai.com/auth']).chatgpt_account_id;
        if (b.externalAccountRef && accountId !== b.externalAccountRef) throw new ParserError('account-unmatched');
        if (typeof accountId === 'string') headers['chatgpt-account-id'] = accountId;
      } else if (kind === 'anthropic' || kind === 'legacy-cpa-file') {
        url = 'https://api.anthropic.com/api/oauth/usage'; headers['anthropic-beta'] = 'oauth-2025-04-20';
      } else if (kind === 'deepseek') url = 'https://api.deepseek.com/user/balance';
      else if (kind === 'kimi') url = `https://${global ? 'api.kimi.ai' : 'api.kimi.com'}/coding/v1/usages`;
      else if (kind === 'glm') { url = `https://${global ? 'api.z.ai' : 'open.bigmodel.cn'}/api/monitor/usage/quota/limit`; headers.authorization = token; }
      else if (kind === 'minimax') {
        if (token.startsWith('sk-api-')) throw new ParserError('unsupported');
        url = `https://${global ? 'api.minimax.io' : 'api.minimax.cn'}/v1/token_plan/remains`;
      } else if (kind === 'google-antigravity') {
        if (!access.projectId) throw new ParserError('not-configured');
        url = 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels';
        headers['content-type'] = 'application/json'; headers['user-agent'] = access.userAgent ?? 'antigravity/2.23.0 linux/amd64';
        init = { method: 'POST', body: JSON.stringify({ project: access.projectId }) };
      } else if (kind === 'devin') {
        url = 'https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus';
        const key = token.startsWith('devin-session-token$') ? token : `devin-session-token$${token}`;
        delete headers.authorization; headers['x-api-key'] = key; headers['content-type'] = 'application/json'; headers['connect-protocol-version'] = '1';
        init = { method: 'POST', body: JSON.stringify({ metadata: { ide_name: 'devin-cli', ide_version: '3000.11.3', extension_name: 'devin', extension_version: '3000.11.3', api_key: key, locale: 'en-US', os: process.platform, auth_source: 'API_KEY' } }) };
      } else throw new ParserError('unsupported');
      const response = await ctx.fetch(url, { method: 'GET', ...init, headers, signal: ctx.signal, redirect: 'error' });
      checkStatus(response.status);
      let value: unknown; try { value = await response.json(); } catch { throw new ParserError('schema-mismatch'); }
      decode[kind]!(ctx, r, b, value, ctx.now);
    } catch (error) { fail(r, failure(error), b); }
    return finish(r);
  } };
}
