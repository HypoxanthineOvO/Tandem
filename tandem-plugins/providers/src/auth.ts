import { randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { credentialKey, type CredentialProvider } from '@deepseek-ai/dsh-credentials';
import type AuthorizationService from '@deepseek-ai/dsh-authorization';
import type { AuthorizationNotice, AuthorizationPrompt } from '@deepseek-ai/dsh-authorization';

export type AccountProvider = string;
export const keyFor = (provider: AccountProvider) => credentialKey(provider === 'devin' ? 'vsp-providers' : 'llm-pi-ai', provider);
export interface LoginView { id: string; state: 'pending' | 'authorized' | 'cancelled' | 'failed'; notice?: AuthorizationNotice; prompt?: Omit<AuthorizationPrompt, 'signal'>; detail?: string }
interface LoginAttempt { view: LoginView; controller: AbortController; answer?: (value: string) => void; timeout: ReturnType<typeof setTimeout> }
export interface Access { token: string; expires?: number; source: 'oauth' | 'local-cli' }

export function validateDevinToken(raw: string): Access {
  const token = raw.replace(/^devin-session-token\$/, '');
  let claims: { exp?: number; session_id?: string };
  try { claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()); } catch { throw new Error('Devin login is invalid; sign in again.'); }
  if ((!Number.isFinite(claims.exp) && !claims.session_id) || (claims.exp !== undefined && claims.exp * 1000 <= Date.now() + 30_000)) throw new Error('Devin login is expired; sign in again.');
  return { token, expires: claims.exp ? claims.exp * 1000 : undefined, source: 'oauth' };
}
export async function localDevin(): Promise<Access> {
  const document = parse(await readFile(join(homedir(), '.local/share/devin/credentials.toml'), 'utf8'));
  if (typeof document.windsurf_api_key !== 'string') throw new Error('No local Devin CLI login is available.');
  return { ...validateDevinToken(document.windsurf_api_key), source: 'local-cli' };
}
export async function readAccess(credentials: CredentialProvider, provider: AccountProvider): Promise<Access | undefined> {
  const stored = await credentials.readRecord(keyFor(provider));
  if (!stored || stored.kind !== 'grant') return undefined;
  const value = stored.payload as { type?: string; access?: string; expires?: number; source?: string };
  if (provider === 'devin' && value.source === 'local-cli') return localDevin();
  if (typeof value.access !== 'string') return undefined;
  return provider === 'devin' ? validateDevinToken(value.access) : { token: value.access, expires: value.expires, source: 'oauth' };
}

/** An authorized browser route cannot be established on the selected network. */
export class DevinNetworkAuthError extends Error {
  readonly code = 'NETWORK_AUTH_UNSUPPORTED';
  constructor() { super('The selected network does not support browser sign-in.'); }
}

export function registerDevinFlow(credentials: CredentialProvider, authorization: AuthorizationService, request: typeof fetch, admit: () => void = () => {}): () => void {
  return authorization.registerFlow({
    key: keyFor('devin'), label: 'Devin', methods: [{ id: 'oauth', label: 'Devin' }],
    async run(session) {
      admit();
      const verifier = randomBytes(32).toString('base64url'), state = randomBytes(32).toString('base64url');
      let accept!: (code: string) => void;
      const callback = new Promise<string>(resolve => { accept = resolve; });
      const parseCode = (input: string) => {
        const value = input.trim();
        if (/^https?:\/\//i.test(value)) {
          const url = new URL(value);
          if (url.searchParams.get('state') !== state || url.searchParams.has('error') || !url.searchParams.get('code')) throw new Error('Authorization callback does not match this login.');
          return url.searchParams.get('code')!;
        }
        const [code, suppliedState] = value.split('#');
        if (!code || code.length > 4096 || suppliedState && suppliedState !== state) throw new Error('Invalid authorization code.');
        return code;
      };
      const server = createServer((req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
          const code = parseCode(url.href);
          res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('Devin sign-in received. Return to DSH.'); accept(code);
        } catch { res.writeHead(400).end('Invalid callback.'); }
      });
      const promptController = new AbortController();
      try {
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Could not start login callback.');
        const url = new URL('https://app.devin.ai/auth/cli/continue');
        url.search = new URLSearchParams({ redirect_uri: `http://127.0.0.1:${address.port}/callback`, prompt: 'select_account', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
        session.notify({ message: 'Open Devin to sign in. If the callback cannot reach this machine, paste the final callback URL below.', url: url.href });
        const promptSignal = AbortSignal.any([session.signal, promptController.signal]);
        const manual = session.prompt({ kind: 'secret', message: 'Paste the callback URL or authorization code', signal: promptSignal }).then(parseCode);
        const cancelled = new Promise<never>((_, reject) => { if (session.signal.aborted) reject(session.signal.reason); else session.signal.addEventListener('abort', () => reject(session.signal.reason), { once: true }); });
        const code = await Promise.race([callback, manual, cancelled]);
        promptController.abort();
        admit();
        const response = await request('https://api.devin.ai/auth/cli/token', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ code, code_verifier: verifier }), signal: session.signal });
        if (!response.ok) throw new Error(`Devin authorization failed (${response.status}).`);
        const data = await response.json() as { token?: unknown };
        if (typeof data.token !== 'string') throw new Error('Devin returned no credential.');
        const access = validateDevinToken(data.token);
        await session.commit({ kind: 'grant', payload: { type: 'oauth', access: access.token, expires: access.expires ?? Number.MAX_SAFE_INTEGER } });
      } finally { promptController.abort(); server.closeAllConnections(); server.close(); }
    },
  });
}

/** Bounded per-provider login state; submitted answers are never retained. */
export class AccountLogins {
  private attempts = new Map<AccountProvider, LoginAttempt>();
  constructor(private authorization: AuthorizationService, private onAuthorized: () => void) {}
  view(provider: AccountProvider): LoginView | undefined { return this.attempts.get(provider)?.view; }
  begin(provider: AccountProvider): LoginView {
    const previous = this.attempts.get(provider);
    if (previous?.view.state === 'pending') throw new Error('A login is already in progress.');
    if (previous) clearTimeout(previous.timeout);
    const controller = new AbortController();
    const view: LoginView = { id: randomBytes(20).toString('hex'), state: 'pending' };
    const attempt: LoginAttempt = { view, controller, timeout: setTimeout(() => controller.abort(), 10 * 60_000) };
    this.attempts.set(provider, attempt);
    void this.authorization.begin({ key: keyFor(provider), method: 'oauth', signal: controller.signal, interaction: {
      notify: notice => { view.notice = notice; },
      prompt: prompt => new Promise<string>((resolve, reject) => {
        const { signal, ...safePrompt } = prompt;
        view.prompt = safePrompt;
        const remove = () => { view.prompt = undefined; attempt.answer = undefined; };
        const abort = () => { remove(); reject(new Error('Login cancelled.')); };
        if (signal?.aborted || controller.signal.aborted) { abort(); return; }
        signal?.addEventListener('abort', abort, { once: true }); controller.signal.addEventListener('abort', abort, { once: true });
        attempt.answer = answer => { signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', abort); remove(); resolve(answer); };
      }),
    } }).then(result => { view.state = result.status; if (result.status === 'authorized') this.onAuthorized(); }, () => { view.state = controller.signal.aborted ? 'cancelled' : 'failed'; view.detail = 'loginFailed'; }).finally(() => { clearTimeout(attempt.timeout); view.prompt = undefined; view.notice = undefined; attempt.answer = undefined; });
    return view;
  }
  answer(provider: AccountProvider, id: string, value: string): void {
    const attempt = this.attempts.get(provider);
    if (!attempt || attempt.view.id !== id || !attempt.answer) throw new Error('This login prompt is no longer active.');
    attempt.answer(value);
  }
  cancel(provider: AccountProvider, id: string): void {
    const attempt = this.attempts.get(provider);
    if (!attempt || attempt.view.id !== id) throw new Error('This login is no longer active.');
    attempt.controller.abort();
  }
  close(): void { for (const attempt of this.attempts.values()) { clearTimeout(attempt.timeout); attempt.controller.abort(); } this.attempts.clear(); }
}
