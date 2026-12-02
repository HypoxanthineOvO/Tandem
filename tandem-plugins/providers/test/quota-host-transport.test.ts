import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { compileProviderAccess } from '../src/provider-access.js';
import { providerFetch } from '../src/network.js';
import type { ProviderAccessModel, QuotaCardView, QuerySpec } from '../src/quota-types.js';

async function serverFor(t: test.TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
function host(model: ProviderAccessModel, override?: { network: object; credentialRead(ref?: string): void | Promise<void>; credentialWrite?(ref: string, value: string): void; accounts?: import('../src/accounts.js').AccountBinding[]; codexPoolSnapshot?: string }) {
  const endpoints = new Map<string, (request: Request) => Promise<Response>>(), dispose: (() => unknown)[] = [];
  const value = { providerAccess: model, quotaCards: {} };
  const effect = (callback: () => unknown) => { const result = callback(); if (typeof result === 'function') dispose.push(result as () => unknown); return result; };
  const settings = { configure: () => () => {}, describe: () => [{ ns: 'vsp-providers', revision: 1, value }], mutate: async () => { throw new Error('Read-only transport fixture must not mutate settings'); } };
  const llm = { listProviders: () => [], listModels: async () => [], registerAdapter: () => () => {} };
  const credentials = { resolve: async (ref: string) => { await override?.credentialRead(ref); return { value: `synthetic-${ref}` }; }, readRecord: async () => { await override?.credentialRead(); return undefined; }, describe: async () => ({ configured: true }), set: async (ref: string, value: string) => override?.credentialWrite?.(ref, value) };
  const authorization = { registerFlow: () => () => {}, cancel() {}, describe: () => undefined };
  const connection = { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => { endpoints.set(route.path, route.fetch); return () => endpoints.delete(route.path); } } };
  const services: Record<string, object> = { settings, configEditor: {}, llm, connection, ...(override ? { providerNetworkTransport: override.network } : {}) };
  const listeners = new Map<string, (...args: unknown[]) => unknown>();
  const provided = new Map<string, unknown>();
  const scope = { settings, credentials, llm, authorization, effect, on: (event: string, cb: (...args: unknown[]) => unknown) => { listeners.set(event, cb); return () => listeners.delete(event); }, get: (name: string) => services[name], systemPrompt: { section: () => () => {} } };
  const context = { ...scope, reflect: { provide: (name: string, val: unknown) => { provided.set(name, val); return () => provided.delete(name); } }, inject: (names: string[], callback: (value: typeof scope) => void) => { if (names.includes('settings') || names.includes('connection')) callback(scope); } };
  apply(context as never, { proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'http://fixture.invalid/', accounts: override?.accounts ?? [], providerAccess: { get: () => model }, codexPoolQuotaSnapshotPath: { get: () => override?.codexPoolSnapshot ?? '' }, quotaCards: { get: () => ({}) }, syncTeams: false });
  async function rpc(operation = 'refreshQuota', payload = {}) {
    const method = `vsp-providers.${operation}`;
    const endpoint = endpoints.get(`/api/${method}`); assert.ok(endpoint);
    const response = await endpoint(new Request('https://fixture.invalid', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method, payload }) }));
    return (await response.json() as { result: { ok: boolean; value?: { cards: QuotaCardView[]; refreshing?: boolean }; error?: { code: string } } }).result;
  }
  async function settled() {
    const deadline = performance.now() + 3000;
    for (;;) {
      const response = await rpc('quotaCards');
      assert.equal(response.ok, true);
      if (!response.value?.refreshing) return response;
      assert.ok(performance.now() < deadline, 'background quota snapshot did not settle');
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  }
  return { read: rpc, settled, emit: (event: string, ...args: unknown[]) => listeners.get(event)?.(...args), provided, async close() { for (const cleanup of dispose.reverse()) await cleanup(); } };
}
function query(url: string, method: 'GET' | 'POST', ref?: string): QuerySpec {
  return { url, method, headers: ref ? { Authorization: { credentialRef: ref, prefix: 'Bearer ' } } : {}, allowedOrigins: [new URL(url).origin] };
}

test('real apply Host RPC reaches an explicit local New API source outside the fixed provider allowlist', async t => {
  const seen: string[] = [];
  const origin = await serverFor(t, (request, response) => {
    seen.push(request.url!); response.setHeader('content-type', 'application/json');
    if (request.url === '/relay/api/status') response.end(JSON.stringify({ success: true, data: { quota_per_unit: 100, quota_display_type: 'USD' } }));
    else { assert.equal(request.headers.authorization, 'Bearer synthetic-LOCAL_TOKEN'); response.end(JSON.stringify({ success: true, data: { unlimited_quota: false, total_available: 1000, total_used: 200 } })); }
  });
  const model = compileProviderAccess({ accounts: [{ id: 'local-relay', provider: 'configured-local-relay', credentialRef: 'LOCAL_TOKEN' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const connector = model.connectors[0]!;
  connector.query = [query(`${origin}/relay/api/status`, 'GET'), query(`${origin}/relay/api/usage/token/`, 'GET', 'LOCAL_TOKEN')];
  connector.refresh.retry.attempts = 1;
  const fixture = host(model); t.after(() => fixture.close());
  const result = await fixture.settled(); assert.equal(result.ok, true);
  assert.deepEqual(seen.sort(), ['/relay/api/status', '/relay/api/usage/token/']);
  const balance = result.value!.cards[0]!.metrics.find(metric => metric.kind === 'balance');
  assert.ok(balance && balance.kind === 'balance'); assert.equal(balance.remaining, 10);
  const official = providerFetch(); t.after(() => official.close());
  await assert.rejects(official.fetch(`${origin}/relay/api/status`), /Provider destination is not allowed/);
  assert.equal(seen.length, 2, 'the original official transport was not broadened');
});

test('real apply Host RPC reaches explicit local CPA list and read-only api-call operations', async t => {
  const seen: { path: string; method: string }[] = [];
  const origin = await serverFor(t, (request, response) => {
    seen.push({ path: request.url!, method: request.method! });
    assert.equal(request.headers.authorization, 'Bearer synthetic-LOCAL_ADMIN'); response.setHeader('content-type', 'application/json');
    if (request.url!.endsWith('auth-files')) response.end(JSON.stringify({ files: [{ auth_index: 'opaque-fixture', provider: 'claude', status: 'active' }] }));
    else {
      let body = ''; request.on('data', chunk => { body += chunk; }); request.on('end', () => {
        const payload = JSON.parse(body); assert.equal(payload.auth_index, 'opaque-fixture'); assert.equal(payload.method, 'GET'); assert.equal(payload.url, 'https://api.anthropic.com/api/oauth/usage');
        response.end(JSON.stringify({ status_code: 200, body: JSON.stringify({ five_hour: { utilization: 12, resets_at: new Date(Date.now() + 3600_000).toISOString() } }) }));
      });
    }
  });
  const model = compileProviderAccess({ accounts: [{ id: 'local-cpa', provider: 'claude-cpa', credentialFile: '/synthetic/never-opened', routeAccount: 'cpa203' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const connector = model.connectors[0]!, binding = model.bindings[0]!;
  connector.parser = { id: 'cpa', version: 1, apiProfile: 'v0-compat' }; connector.managementCredentialRef = 'LOCAL_ADMIN';
  connector.query = [query(`${origin}/v0/management/auth-files`, 'GET', 'LOCAL_ADMIN'), query(`${origin}/v0/management/api-call`, 'POST', 'LOCAL_ADMIN')];
  connector.refresh.retry.attempts = 1; binding.externalAccountRef = 'opaque-fixture';
  const fixture = host(model); t.after(() => fixture.close());
  const result = await fixture.settled(); assert.equal(result.ok, true);
  assert.deepEqual(seen, [{ path: '/v0/management/auth-files', method: 'GET' }, { path: '/v0/management/api-call', method: 'POST' }]);
  const ratio = result.value!.cards[0]!.metrics.find(metric => metric.kind === 'ratio');
  assert.ok(ratio && ratio.kind === 'ratio'); assert.equal(ratio.remainingPercent, 88);
});

test('Codex quota RPC shows both pool members, including a paused account at 0%', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-pool-quota-test-'));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'pool-status.json');
  const checked = Date.now() / 1000;
  const reset = Math.floor(checked) + 1000;
  const write = (secondaryChecked: number) => writeFile(path, JSON.stringify({
    mode: 'example-user-b-only', accounts: {
      'example-user-b': { checked_at: checked, windows: { weekly: { remaining_percent: 69, reset_at: reset }, '5h': { remaining_percent: 90, reset_at: reset } } },
      'example-user-a': { checked_at: secondaryChecked, windows: { weekly: { remaining_percent: 0, reset_at: reset } } },
    },
  }));
  await write(checked);
  const model = compileProviderAccess({ accounts: [{ id: 'cpa-codex-1', provider: 'cpa-codex', managementCredentialRef: 'OLD_CPA_ADMIN' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const [source] = model.sources, [connector] = model.connectors, [own] = model.bindings;
  assert.ok(source && connector && own && own.scope.kind === 'account');
  source.name = 'CPA · Codex';
  source.accounts.push({ id: 'cpa-codex-2', name: 'Secondary' });
  connector.enabled = true;
  connector.parser = { id: 'codex-pool-snapshot', version: 1 };
  delete connector.managementCredentialRef;
  own.externalAccountRef = 'example-user-b';
  const secondary = { ...own, id: 'secondary-binding', scope: { ...own.scope, accountId: 'cpa-codex-2' }, externalAccountRef: 'example-user-a' };
  model.bindings.push(secondary);
  connector.bindingIds.push(secondary.id);
  source.inference[0]!.quotaBindingIds.push(secondary.id);
  let credentialReads = 0;
  const fixture = host(model, { network: {}, credentialRead() { credentialReads++; }, codexPoolSnapshot: path });
  t.after(() => fixture.close());
  const reply = await fixture.settled();
  assert.equal(reply.ok, true);
  const cards = reply.value!.cards;
  assert.deepEqual(cards.map(c => [c.accountId, c.sourceName, c.configured, c.state]), [
    ['cpa-codex-1', 'CPA · Codex', true, 'ready'], ['cpa-codex-2', 'CPA · Codex', true, 'ready'],
  ]);
  const ownMetrics = cards[0]!.metrics;
  assert.deepEqual(ownMetrics.map(metric => [metric.metricId, metric.kind === 'ratio' && metric.remainingPercent]), [
    ['codex.5h', 90], ['codex.weekly', 69],
  ]);
  const [metric] = cards[1]!.metrics;
  assert.ok(metric?.kind === 'ratio');
  assert.equal(metric.remainingPercent, 0);
  assert.equal(metric.resetAt, reset * 1000);
  assert.equal(cards[1]!.metrics.length, 1);
  assert.equal(credentialReads, 0);

  await write(checked - connector.refresh.maxStaleMs / 1000 - 1);
  const staleFixture = host(model, { network: {}, credentialRead() {}, codexPoolSnapshot: path });
  t.after(() => staleFixture.close());
  const staleReply = await staleFixture.settled();
  assert.equal(staleReply.value?.cards[0]?.state, 'ready');
  assert.equal(staleReply.value?.cards[1]?.failure, 'not-reported');
  assert.deepEqual(staleReply.value?.cards[1]?.metrics, []);
});

test('Host query transport still rejects redirects and disallowed QuerySpec origins before a credential-bearing follow-up', async t => {
  const seen: string[] = [];
  const origin = await serverFor(t, (request, response) => { seen.push(request.url!); response.writeHead(302, { location: '/must-not-follow' }); response.end(); });
  for (const allowOrigin of [true, false]) {
    const model = compileProviderAccess({ accounts: [{ id: 'local-query', provider: 'configured-local-relay', credentialRef: 'LOCAL_TOKEN' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
    const connector = model.connectors[0]!;
    connector.query = [query(`${origin}/api/status`, 'GET'), query(`${origin}/api/usage/token/`, 'GET', 'LOCAL_TOKEN')];
    if (!allowOrigin) connector.query.forEach(value => { value.allowedOrigins = []; });
    connector.refresh.retry.attempts = 1;
    const fixture = host(model); const before = seen.length;
    try { const result = await fixture.settled(); assert.equal(result.ok, true); assert.equal(result.value!.cards[0]!.metrics.length, 0); }
    finally { await fixture.close(); }
    assert.equal(seen.length - before, allowOrigin ? 1 : 0);
  }
  assert.equal(seen.includes('/must-not-follow'), false);
});

test('official quota and compatibility usage reject unsupported selected networks before credential IO', async t => {
  let credentialReads = 0, checked = 0, lower = 0;
  t.mock.method(globalThis, 'fetch', async () => { lower++; throw new Error('unexpected fixture egress'); });
  const model = compileProviderAccess({ accounts: [{ id: 'devin', provider: 'devin' }],
    relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['devin'] });
  assert.equal(model.connectors[0]?.parser.id, 'official-devin');
  const fixture = host(model, { network: { assertLegacyEgress(provider: string) {
    assert.equal(provider, 'devin'); checked++; throw new Error('fixture bound legacy transport');
  } }, credentialRead: () => { credentialReads++; } });
  t.after(() => fixture.close());
  const quota = await fixture.read();
  assert.equal(quota.ok, true);
  assert.ok(quota.value?.cards.length);
  assert.ok(quota.value.cards.every(card => card.metrics.length === 0));
  const usage = await fixture.read('usage', { provider: 'devin' });
  assert.equal(usage.error?.code, 'NETWORK_TRANSPORT_UNSUPPORTED');
  assert.ok(checked > 1);
  assert.deepEqual([credentialReads, lower], [0, 0]);
});

test('setManagementKey uses the usage network admission before lookup and at send', async t => {
  let blocked = true, reads = 0;
  const writes: [string, string][] = [], outbound: { path: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://relay.example.invalid');
    assert.equal(init?.redirect, 'error');
    outbound.push({ path: url.pathname, auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ data: url.pathname === '/api/status' ? { quota_per_unit: 100, quota_display_type: 'USD' } : { quota: 800 } });
  });
  const model = compileProviderAccess({ accounts: [{ id: 'example-relay', provider: 'example-relay', credentialRef: 'SYNTHETIC_MODEL_REF' }],
    relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['example-relay'] });
  const fixture = host(model, { accounts: [{ id: 'example-relay', provider: 'example-relay', credentialRef: 'SYNTHETIC_MODEL_REF', managementCredentialRef: 'EXAMPLE_RELAY_MANAGEMENT_TOKEN', relayUsage: { baseUrl: 'https://relay.example.invalid' } }], network: { assertLegacyEgress(provider: string, owners: string[]) {
    assert.equal(provider, 'example-relay');
    assert.ok(owners.includes('EXAMPLE_RELAY_MANAGEMENT_TOKEN'));
    if (blocked) throw new Error('opaque fixture network refusal');
  } }, credentialRead: () => { reads++; }, credentialWrite: (ref, value) => writes.push([ref, value]) });
  t.after(() => fixture.close());
  const args = { provider: 'example-relay', value: 'synthetic-new-management' };
  const refused = await fixture.read('setManagementKey', args);
  assert.equal(refused.error?.code, 'NETWORK_TRANSPORT_UNSUPPORTED');
  assert.deepEqual([reads, outbound.length, writes.length], [0, 0, 0]);
  blocked = false;
  assert.deepEqual(await fixture.read('setManagementKey', args), { ok: true, value: { configured: true } });
  assert.equal(reads, 1);
  assert.deepEqual(outbound, [{ path: '/api/status', auth: null }, { path: '/api/user/self', auth: 'Bearer synthetic-new-management' }]);
  assert.deepEqual(writes, [['EXAMPLE_RELAY_MANAGEMENT_TOKEN', 'synthetic-new-management']]);
});

test('non-manual quotaCards returns peek() immediately with refreshing:true while background probe runs', async t => {
  let releaseServer!: () => void;
  const serverHit = new Promise<void>(resolve => {
    void serverFor(t, (request, response) => {
      resolve();
      void new Promise<void>(r => { releaseServer = r; }).then(() => {
        response.setHeader('content-type', 'application/json');
        if (request.url === '/relay/api/status') response.end(JSON.stringify({ success: true, data: { quota_per_unit: 100, quota_display_type: 'USD' } }));
        else response.end(JSON.stringify({ success: true, data: { unlimited_quota: false, total_available: 500, total_used: 100 } }));
      });
    }).then(origin => { serverOrigin = origin; });
  });
  let serverOrigin = '';
  while (!serverOrigin) await new Promise(r => setTimeout(r, 5));
  const model = compileProviderAccess({ accounts: [{ id: 'swr-relay', provider: 'configured-local-relay', credentialRef: 'SWR_TOKEN' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  model.connectors[0]!.query = [query(`${serverOrigin}/relay/api/status`, 'GET'), query(`${serverOrigin}/relay/api/usage/token/`, 'GET', 'SWR_TOKEN')];
  const fixture = host(model); t.after(() => fixture.close());

  const first = await fixture.read('quotaCards');
  assert.equal(first.ok, true);
  assert.equal(first.value?.refreshing, true);
  assert.equal(first.value?.cards[0]?.failure, undefined, 'cold peek must not fabricate not-reported failure');
  assert.equal(first.value?.cards[0]?.checkedAt, undefined);

  await serverHit;
  releaseServer();
  // Release second sequential request (/api/usage/token/) as well.
  await new Promise(r => setTimeout(r, 20));
  releaseServer();
  await new Promise(r => setTimeout(r, 30));

  const warm = await fixture.read('quotaCards');
  assert.equal(warm.value?.refreshing, false);
  const balance = warm.value?.cards[0]?.metrics.find(m => m.kind === 'balance');
  assert.equal(balance?.kind === 'balance' && balance.remaining, 5);
});

test('a blocked credential-owner probe cannot delay another connector or the quota HTTP read', async t => {
  let releaseSlow!: () => void;
  const slowOwner = new Promise<void>(resolve => { releaseSlow = resolve; });
  const origin = await serverFor(t, (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url?.endsWith('/status')) response.end(JSON.stringify({ success: true, data: { quota_per_unit: 1, quota_display_type: 'USD' } }));
    else response.end(JSON.stringify({ success: true, data: { unlimited_quota: false, total_available: 20, total_used: 0 } }));
  });
  const model = compileProviderAccess({ accounts: [
    { id: 'relay-fast', provider: 'relay-fast', credentialRef: 'FAST_KEY' },
    { id: 'relay-blocked', provider: 'relay-blocked', credentialRef: 'BLOCKED_KEY' },
  ], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  for (const [index, ref] of ['FAST_KEY', 'BLOCKED_KEY'].entries()) {
    model.connectors[index]!.query = [query(`${origin}/api/status`, 'GET'), query(`${origin}/api/usage/token/`, 'GET', ref)];
  }
  const fixture = host(model, { network: {}, async credentialRead(ref) { if (ref === 'BLOCKED_KEY') await slowOwner; } });
  t.after(() => { releaseSlow(); return fixture.close(); });
  const deadline = performance.now() + 3000;
  for (;;) {
    const reply = await fixture.read('quotaCards');
    const fast = reply.value?.cards.find(card => card.id === 'relay-fast');
    if (fast?.metrics.length) {
      assert.equal(reply.value?.refreshing, true);
      assert.equal(reply.value?.cards.find(card => card.id === 'relay-blocked')?.checkedAt, undefined);
      break;
    }
    assert.ok(performance.now() < deadline, 'healthy connector did not publish while its sibling was blocked');
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  releaseSlow();
  assert.equal((await fixture.settled()).value?.cards.filter(card => card.metrics.length).length, 2);
});

test('credentials/reference-updated invalidates only the owning connector without evicting sibling quota caches', async t => {
  let hitsA = 0, hitsB = 0;
  const origin = await serverFor(t, (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url?.startsWith('/a/')) {
      hitsA++;
      if (request.url.endsWith('/status')) response.end(JSON.stringify({ success: true, data: { quota_per_unit: 1, quota_display_type: 'USD' } }));
      else response.end(JSON.stringify({ success: true, data: { unlimited_quota: false, total_available: 10, total_used: 0 } }));
    } else {
      hitsB++;
      if (request.url?.endsWith('/status')) response.end(JSON.stringify({ success: true, data: { quota_per_unit: 1, quota_display_type: 'USD' } }));
      else response.end(JSON.stringify({ success: true, data: { unlimited_quota: false, total_available: 20, total_used: 0 } }));
    }
  });
  const model = compileProviderAccess({
    accounts: [
      { id: 'relay-a', provider: 'relay-a', credentialRef: 'TOKEN_A' },
      { id: 'relay-b', provider: 'relay-b', credentialRef: 'TOKEN_B' },
    ],
    relayDirectoryAccounts: [], quotaCards: {}, providerIds: [],
  });
  model.connectors[0]!.query = [query(`${origin}/a/api/status`, 'GET'), query(`${origin}/a/api/usage/token/`, 'GET', 'TOKEN_A')];
  model.connectors[1]!.query = [query(`${origin}/b/api/status`, 'GET'), query(`${origin}/b/api/usage/token/`, 'GET', 'TOKEN_B')];
  const fixture = host(model); t.after(() => fixture.close());

  await fixture.settled();
  assert.deepEqual([hitsA, hitsB], [2, 2]);

  // Update ONLY TOKEN_A: relay-b must keep its warm cache!
  fixture.emit('credentials/reference-updated', 'TOKEN_A');
  const peekAfterScopedInvalidate = await fixture.read('quotaCards');
  const cardA = peekAfterScopedInvalidate.value?.cards.find(c => c.id === 'relay-a');
  const cardB = peekAfterScopedInvalidate.value?.cards.find(c => c.id === 'relay-b');
  assert.equal(cardA?.metrics.length, 0, 'owning connector A was invalidated');
  assert.equal(cardB?.metrics.length, 2, 'non-owning connector B kept its cached metrics');
});

test('routingResolution memoizes across repeated lookups and invalidates on loader/volatile-update', async t => {
  const model = compileProviderAccess({ accounts: [], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  let routingParseCount = 0;
  const makeFallback = () => ({ get retry() { routingParseCount++; return undefined; } });
  let currentFallback = makeFallback();
  const endpoints = new Map<string, (request: Request) => Promise<Response>>(), dispose: (() => unknown)[] = [];
  const listeners = new Map<string, () => void>();
  const provided = new Map<string, { identify(input: { provider: string; model: string }): unknown }>();
  const effect = (cb: () => unknown) => { const res = cb(); if (typeof res === 'function') dispose.push(res as () => unknown); return res; };
  const llm = { listProviders: () => [{ id: 'openai-codex' }], listModels: async () => [], registerAdapter: () => () => {} };
  const scope = {
    settings: { configure: () => () => {}, describe: () => [{ ns: 'vsp-providers', revision: 1, value: { providerAccess: model, quotaCards: {} } }], mutate: async () => {} },
    credentials: { resolve: async () => undefined, readRecord: async () => undefined, describe: async () => ({ configured: false }) },
    llm,
    authorization: { registerFlow: () => () => {}, cancel() {}, describe: () => undefined },
    effect,
    on: (ev: string, cb: () => void) => { listeners.set(ev, cb); return () => listeners.delete(ev); },
    get: () => undefined,
    systemPrompt: { section: () => () => {} },
  };
  const context = {
    ...scope,
    reflect: { provide: (name: string, val: never) => { provided.set(name, val); return () => provided.delete(name); } },
    inject: (names: string[], cb: (v: typeof scope) => void) => { if (names.includes('connection')) cb({ ...scope, get: () => ({ fetch: { register: (r: { path: string; fetch: (req: Request) => Promise<Response> }) => { endpoints.set(r.path, r.fetch); return () => {}; } } }) } as never); },
  };
  apply(context as never, {
    proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'http://fixture.invalid/',
    fallbackPolicy: { get: () => currentFallback },
    providerAccess: { get: () => model },
  });
  t.after(async () => { for (const fn of dispose.reverse()) await fn(); });

  const identity = provided.get('conversationRouteIdentity')!;
  assert.ok(identity);
  routingParseCount = 0;
  listeners.get('loader/volatile-update')?.();
  for (let i = 0; i < 25; i++) identity.identify({ provider: 'openai-codex', model: 'gpt-6.1-sol' });
  assert.equal(routingParseCount, 1, '25 lookups compute routingResolution once');
  for (let i = 0; i < 25; i++) identity.identify({ provider: 'openai-codex', model: 'gpt-6.1-sol' });
  assert.equal(routingParseCount, 1, 'subsequent 25 lookups hit memoized routingResolution');
  currentFallback = makeFallback();
  listeners.get('loader/volatile-update')?.();
  identity.identify({ provider: 'openai-codex', model: 'gpt-6.1-sol' });
  assert.equal(routingParseCount, 2, 'loader/volatile-update invalidates memoized routingResolution');
});
