import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CredentialKey, CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials';
import { NativeAccessError, resolveNativeAccess } from '../src/native-auth.js';

function stored(access = 'synthetic-old-access', expires = 1): CredentialRecord {
  return { kind: 'grant', payload: { type: 'oauth', access, refresh: 'synthetic-old-refresh', expires } };
}

class LockedCredentials {
  record: CredentialRecord | undefined;
  writes = 0;
  queue = Promise.resolve();
  keys: CredentialKey[] = [];
  constructor(record?: CredentialRecord) { this.record = record; }
  async modifyRecord(key: CredentialKey, mutate: (record: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
    this.keys.push(key);
    const preceding = this.queue;
    let unlock!: () => void;
    this.queue = new Promise<void>(resolve => { unlock = resolve; });
    await preceding;
    try {
      const next = await mutate(structuredClone(this.record));
      if (next !== undefined) { this.record = structuredClone(next); this.writes++; }
      return structuredClone(this.record);
    } finally { unlock(); }
  }
  service() { return this as unknown as CredentialProvider; }
}

function refreshed() {
  return Response.json({ access_token: 'synthetic-new-access', refresh_token: 'synthetic-new-refresh', expires_in: 7200 });
}

test('a valid stored OAuth login uses no network or credential write', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network access'); });
  const credentials = new LockedCredentials(stored('synthetic-valid-access', Date.now() + 3600_000));
  const result = await resolveNativeAccess(credentials.service(), 'anthropic');
  assert.equal(result.token, 'synthetic-valid-access');
  assert.equal(result.source, 'oauth');
  assert.equal(credentials.writes, 0);
  assert.deepEqual(credentials.keys, ['llm-pi-ai/anthropic']);
});

test('two concurrent expired-token requests rotate once under the DSH record lock', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    requests++;
    assert.equal(String(url), 'https://platform.claude.com/v1/oauth/token');
    assert.equal(JSON.parse(String(options?.body)).refresh_token, 'synthetic-old-refresh');
    await new Promise(resolve => setTimeout(resolve, 10));
    return refreshed();
  });
  const credentials = new LockedCredentials(stored());
  const results = await Promise.all([
    resolveNativeAccess(credentials.service(), 'anthropic'),
    resolveNativeAccess(credentials.service(), 'anthropic'),
  ]);
  assert.equal(requests, 1);
  assert.equal(credentials.writes, 1);
  assert.ok(results.every(result => result.token === 'synthetic-new-access'));
  assert.equal((credentials.record as { payload: { refresh: string } }).payload.refresh, 'synthetic-new-refresh');
});

test('Codex uses its native refresh endpoint and retains its account identity', async t => {
  const token = `header.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64')}.signature`;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    assert.equal(String(url), 'https://auth.openai.com/oauth/token');
    assert.equal(new URLSearchParams(String(options?.body)).get('refresh_token'), 'synthetic-old-refresh');
    return Response.json({ access_token: token, refresh_token: 'synthetic-codex-refresh', expires_in: 7200 });
  });
  const credentials = new LockedCredentials(stored());
  const result = await resolveNativeAccess(credentials.service(), 'openai-codex');
  assert.equal(result.token, token);
  assert.equal(credentials.writes, 1);
  assert.equal((credentials.record as { payload: { accountId: string } }).payload.accountId, 'synthetic-account');
  assert.deepEqual(credentials.keys, ['llm-pi-ai/openai-codex']);
});

test('refresh failure keeps the old record and exposes no upstream response body', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('provider-body-private-sentinel', { status: 401 }));
  const credentials = new LockedCredentials(stored());
  const before = structuredClone(credentials.record);
  await assert.rejects(resolveNativeAccess(credentials.service(), 'anthropic'), error => {
    assert.ok(error instanceof NativeAccessError);
    assert.equal(error.code, 'oauthRefreshFailed');
    assert.ok(!String(error).includes('provider-body-private-sentinel'));
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual(credentials.record, before);
  assert.equal(credentials.writes, 0);
});

test('missing OAuth never falls back to an API key or another source', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network access'); });
  for (const value of [undefined, { kind: 'api-key', key: 'synthetic-key' } as CredentialRecord]) {
    const credentials = new LockedCredentials(value);
    await assert.rejects(resolveNativeAccess(credentials.service(), 'anthropic'), error => error instanceof NativeAccessError && error.code === 'oauthMissing');
    assert.equal(credentials.writes, 0);
  }
});

test('an unusably short new access token still preserves a completed refresh rotation', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ access_token: 'synthetic-short-access', refresh_token: 'synthetic-new-refresh', expires_in: 1 }));
  const credentials = new LockedCredentials(stored());
  await assert.rejects(resolveNativeAccess(credentials.service(), 'anthropic'), error => error instanceof NativeAccessError && error.code === 'oauthInvalid');
  assert.equal(credentials.writes, 1);
  assert.equal((credentials.record as { payload: { refresh: string } }).payload.refresh, 'synthetic-new-refresh');
});

test('cancelling an in-progress refresh still persists the rotated credential', async t => {
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const network = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', async () => { started(); await network; return refreshed(); });
  const credentials = new LockedCredentials(stored());
  const controller = new AbortController();
  const result = resolveNativeAccess(credentials.service(), 'anthropic', controller.signal);
  await began;
  controller.abort();
  await assert.rejects(result, error => error instanceof DOMException && error.name === 'AbortError');
  finish();
  await credentials.queue;
  assert.equal(credentials.writes, 1);
  assert.equal((credentials.record as { payload: { refresh: string } }).payload.refresh, 'synthetic-new-refresh');
});

test('cancelling while waiting for the DSH lock does not start a refresh', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return refreshed(); });
  const credentials = new LockedCredentials(stored());
  let unlock!: () => void;
  credentials.queue = new Promise<void>(resolve => { unlock = resolve; });
  const controller = new AbortController();
  const result = resolveNativeAccess(credentials.service(), 'anthropic', controller.signal);
  controller.abort();
  await assert.rejects(result, error => error instanceof DOMException && error.name === 'AbortError');
  unlock();
  await credentials.queue;
  assert.equal(requests, 0);
  assert.equal(credentials.writes, 0);
});

test('a native account write waits for an in-flight refresh, then wins without mixing grants', async t => {
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const network = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', async () => { started(); await network; return refreshed(); });
  const credentials = new LockedCredentials(stored());
  const result = resolveNativeAccess(credentials.service(), 'anthropic');
  await began;
  const replacement = credentials.modifyRecord('llm-pi-ai/anthropic' as CredentialKey, async () => stored('synthetic-other-account', Date.now() + 3600_000));
  finish();
  assert.equal((await result).token, 'synthetic-new-access');
  await replacement;
  assert.equal((credentials.record as { payload: { access: string } }).payload.access, 'synthetic-other-account');
});

test('implicit refresh refuses unauthorized egress before locking or sending', async t => {
  let network = 0;
  t.mock.method(globalThis, 'fetch', async () => { network++; throw new Error('unexpected refresh'); });
  const credentials = new LockedCredentials(stored());
  const deny = () => { throw new NativeAccessError('NETWORK_TRANSPORT_UNSUPPORTED'); };
  await assert.rejects(resolveNativeAccess(credentials.service(), 'anthropic', undefined, deny), { code: 'NETWORK_TRANSPORT_UNSUPPORTED' });
  assert.deepEqual(credentials.keys, []);
  let selected = true, resume!: () => void;
  credentials.queue = new Promise(resolve => { resume = resolve; });
  const waiting = resolveNativeAccess(credentials.service(), 'anthropic', undefined, () => { if (!selected) deny(); });
  selected = false; resume();
  await assert.rejects(waiting, { code: 'NETWORK_TRANSPORT_UNSUPPORTED' });
  assert.equal(credentials.writes, 0);
  assert.equal(network, 0);
});
