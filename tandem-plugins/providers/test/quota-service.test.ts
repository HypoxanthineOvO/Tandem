import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuotaService, createQuotaGenerationProbe, sanitizeQuotaResult, validateQuotaQuery } from '../src/quota-service.js';
import { compileProviderAccess } from '../src/provider-access.js';
import { getQuotaParser } from '../src/quota-parsers/index.js';
import { CpaAccessError } from '../src/cpa-auth.js';
import { projectQuotaCards } from '../src/quota-cards.js';
import type { ParserContext, QuotaParser, QuotaReadResult, QuotaSnapshot } from '../src/quota-types.js';

function fixture() {
  const model = compileProviderAccess({ accounts: [{ id: 'site', provider: 'example-relay-gpt', credentialRef: 'SITE_KEY', baseURL: 'https://quota.example/deploy/v1' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['example-relay-gpt'] });
  const connector = model.connectors[0]!, binding = model.bindings[0]!;
  connector.query = [{ url: 'https://quota.example/deploy/api/status', method: 'GET', headers: {}, allowedOrigins: ['https://quota.example'] }, { url: 'https://quota.example/deploy/api/usage/token/', method: 'GET', headers: { Authorization: { credentialRef: 'SITE_KEY', prefix: 'Bearer ' } }, allowedOrigins: ['https://quota.example'] }];
  connector.refresh = { intervalMs: 100, freshForMs: 100, maxStaleMs: 1000, timeoutMs: 5000, minManualIntervalMs: 10, retry: { attempts: 3, baseDelayMs: 20 } };
  let now = 10_000, generation = 0;
  function metric(extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot { return { id: 'metric', connectorId: connector.id, bindingId: binding.id, metricId: 'balance', scope: binding.scope, updatedAt: now, fetchedAt: now, stale: false, provenance: 'reported', sourceKind: 'gateway-budget', kind: 'balance', denomination: { unit: 'money', currency: 'USD' }, remaining: 0, ...extra } as QuotaSnapshot; }
  function result(extra: Partial<QuotaSnapshot> = {}): QuotaReadResult { return { state: 'ready', snapshots: [metric(extra)], checkedAt: now, failures: [] }; }
  let read: (ctx: ParserContext) => Promise<QuotaReadResult> = async () => result();
  let calls = 0;
  const delays: number[] = [];
  const parser: QuotaParser = { id: connector.parser.id, version: 1, supportedProfiles: ['token'], validate: () => ({ errors: [] }), read: ctx => { calls++; return read(ctx); } };
  const service = createQuotaService({ model: () => model, parser: () => parser, fetch: async () => { throw new Error('No live networking'); }, resolveCredential: async () => 'fake-test-secret', generation: () => generation, now: () => now, random: () => 0, sleep: async ms => { delays.push(ms); now += ms; } });
  return { model, connector, binding, metric, result, service, delays, get now() { return now; }, advance: (ms: number) => { now += ms; }, rotate: () => { generation++; }, setRead: (fn: typeof read) => { read = fn; }, get calls() { return calls; } };
}

test('each quota operation projects the live provider configuration once for all connectors', async () => {
  const model = compileProviderAccess({
    accounts: Array.from({ length: 24 }, (_, i) => ({ id: `relay-${i}`, provider: 'example-relay-gpt', baseURL: 'https://quota.example/v1', credentialRef: `FIXTURE_${i}` })),
    relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['example-relay-gpt'],
  });
  assert.equal(model.connectors.length, 24);
  let reads = 0;
  const service = createQuotaService({ model: () => { reads++; return model; }, parser: () => undefined,
    fetch: async () => { throw new Error('No networking in the configuration fixture'); }, resolveCredential: async () => undefined });
  try {
    assert.equal(service.peek().size, 24);
    assert.equal(reads, 1);
    assert.equal((await service.read()).size, 24);
    assert.equal(reads, 2);
    model.connectors = model.connectors.slice(1);
    assert.equal(service.peek().size, 23);
    assert.equal(reads, 3);
  } finally { service.dispose(); }
});

test('shared consumers coalesce, fresh reads reuse cache, manual refresh respects host floor', async () => {
  const f = fixture(); let release!: () => void;
  f.setRead(async () => { await new Promise<void>(r => { release = r; }); return f.result(); });
  const a = f.service.read(), b = f.service.read({ manual: true });
  assert.equal(f.calls, 1); release(); await Promise.all([a, b]);
  await f.service.read(); assert.equal(f.calls, 1);
  f.advance(20); f.setRead(async () => f.result()); await f.service.read({ manual: true }); assert.equal(f.calls, 1, 'minimum transport floor also applies to manual refresh');
  f.advance(1000); await f.service.read({ manual: true }); assert.equal(f.calls, 2);
  await f.service.read({ manual: true }); assert.equal(f.calls, 2);
  f.service.dispose();
});

test('host freshness, failed refresh retention and maxStale never rewrite successful sample time', async () => {
  const f = fixture(); await f.service.read(); const stamp = f.now;
  f.advance(101); const rev = f.service.revision;
  assert.equal(f.service.peek().get(f.connector.id)!.snapshots[0]!.stale, true); assert.ok(f.service.revision > rev);
  f.advance(900); f.setRead(async () => { throw new TypeError('secret upstream network error'); });
  const result = (await f.service.read()).get(f.connector.id)!;
  assert.equal(result.snapshots.length, 0, 'expired sample cannot be retained');
  assert.deepEqual(f.delays, [20, 40]); assert.equal(f.calls, 4);
  assert.doesNotMatch(JSON.stringify(result), /secret upstream/);
  f.service.dispose();
  const g = fixture(); await g.service.read(); g.advance(1000); g.connector.refresh.maxStaleMs = 5000;
  // A config change itself invalidates the earlier value; take one new successful sample first.
  await g.service.read(); const original = g.now; g.advance(1000); g.setRead(async () => { throw new TypeError('offline'); });
  const retained = (await g.service.read()).get(g.connector.id)!;
  assert.equal(retained.snapshots[0]!.updatedAt, original); assert.equal(retained.snapshots[0]!.staleReason, 'refresh-failed'); assert.equal(retained.state, 'partial');
  assert.ok(stamp > 0); g.service.dispose();
});

test('reset, window end and balance expiry immediately remove current numeric values', async () => {
  for (const property of ['resetAt', 'window', 'expiresAt'] as const) {
    const f = fixture(); f.setRead(async () => f.result(property === 'window' ? { window: { id: 'w', label: 'monthly', endAt: f.now + 50 } } : { [property]: f.now + 50 }));
    await f.service.read(); f.advance(50);
    assert.equal(f.service.peek().get(f.connector.id)!.snapshots.length, 0, property);
    f.service.dispose();
  }
});

test('credential generation, identity/config fingerprint and account removal cancel late values', async () => {
  const f = fixture(); let release!: () => void;
  f.setRead(async () => { const value = f.result(); await new Promise<void>(r => { release = r; }); return value; });
  const old = f.service.read(); f.rotate();
  assert.equal(f.service.peek().get(f.connector.id)!.snapshots.length, 0); release();
  assert.equal((await old).get(f.connector.id)!.snapshots.length, 0);
  f.setRead(async () => f.result()); await f.service.read();
  f.model.sources[0]!.inference[0]!.credentialRef = 'REPLACED_KEY';
  assert.equal(f.service.peek().get(f.connector.id)!.snapshots.length, 0);
  f.model.connectors = []; assert.equal(f.service.peek().size, 0); f.service.dispose();
});

test('unknown upstream sampling time stays stale and never becomes fresh on a new GET', async () => {
  const f = fixture(); f.setRead(async () => f.result({ updatedAt: null, stale: false }));
  const result = (await f.service.read()).get(f.connector.id)!;
  assert.equal(result.snapshots[0]!.stale, true); assert.equal(result.snapshots[0]!.updatedAt, null);
  f.service.dispose();
});

test('401/403 erase cached values immediately; 429 is a query failure, not inference exhaustion', async () => {
  for (const status of [401, 403, 429]) {
    const f = fixture(); f.connector.refresh.maxStaleMs = 10_000; let currentStatus = 200, requests = 0;
    const service = createQuotaService({ model: () => f.model, parser: () => ({ id: 'mock', version: 1, supportedProfiles: [], validate: () => ({ errors: [] }), read: async ctx => { await ctx.request(1); return f.result(); } }), now: () => f.now, random: () => 0,
      sleep: async ms => f.advance(ms), resolveCredential: async () => 'fake-test-secret', fetch: async (_url, init) => { requests++; assert.equal(init?.redirect, 'error'); assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fake-test-secret'); return Response.json({}, { status: currentStatus, headers: { 'retry-after': '2' } }); } });
    await service.read(); f.advance(1000); currentStatus = status;
    const result = (await service.read({ manual: true })).get(f.connector.id)!;
    if (status === 429) { assert.equal(result.snapshots[0]!.stale, true); assert.equal(result.failures[0]!.reason, 'rate-limited'); assert.equal(requests, 4); }
    else { assert.equal(result.snapshots.length, 0); assert.equal(result.failures[0]!.reason, status === 401 ? 'auth-required' : 'forbidden'); assert.equal(requests, 2); }
    service.dispose(); f.service.dispose();
  }
});

test('request enforces exact origin, method/path allowlist and no plaintext secret header', async () => {
  const f = fixture(), base = f.connector.query[1]!;
  for (const query of [ { ...base, url: 'https://evil.example/api/usage/token/' }, { ...base, url: 'https://user:password@quota.example/deploy/api/usage/token/' }, { ...base, url: base.url + '?token=secret' }, { ...base, allowedOrigins: ['https://quota.example/'] }, { ...base, method: 'POST' as const }, { ...base, url: 'http://quota.example/deploy/api/usage/token/', allowedOrigins: ['http://quota.example'] } ]) assert.throws(() => validateQuotaQuery(f.connector, query, 1));
  assert.equal(validateQuotaQuery(f.connector, base, 1).origin, 'https://quota.example');
  let requests = 0;
  f.connector.query[1]!.headers = { Authorization: { literal: 'fake-not-allowed' } };
  const service = createQuotaService({ model: () => f.model, parser: () => ({ id: 'mock', version: 1, supportedProfiles: [], validate: () => ({ errors: [] }), read: async ctx => { await ctx.request(1); return f.result(); } }), fetch: async () => { requests++; return Response.json({}); }, resolveCredential: async () => 'fake' });
  assert.equal((await service.read()).get(f.connector.id)!.failures[0]!.reason, 'forbidden'); assert.equal(requests, 0);
  service.dispose(); f.service.dispose();
});

test('chunked response limit and redirects cannot expose raw upstream body', async () => {
  for (const redirect of [false, true]) {
    const f = fixture();
    const service = createQuotaService({ model: () => f.model, parser: getQuotaParser, now: () => f.now, sleep: async ms => f.advance(ms), random: () => 0, maxResponseBytes: 16, resolveCredential: async () => 'fake', fetch: async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      return redirect ? new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }) : new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('secret-upstream-payload-too-large')); c.close(); } }));
    } });
    const result = (await service.read()).get(f.connector.id)!;
    assert.equal(result.snapshots.length, 0); assert.doesNotMatch(JSON.stringify(result), /secret-upstream|evil.example/);
    service.dispose(); f.service.dispose();
  }
});

test('timeout bounds even a parser that ignores abort; no real network or clock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); f.setRead(async () => new Promise<QuotaReadResult>(() => {}));
  const pending = f.service.read(); t.mock.timers.tick(5001);
  const result = (await pending).get(f.connector.id)!;
  assert.equal(result.failures[0]!.reason, 'timeout'); f.service.dispose();
});

test('normalization keeps explicit zero, drops null/non-finite/out-of-range and unknown fields', () => {
  const f = fixture(); const raw = f.result();
  Object.assign(raw.snapshots[0]!, { rawBody: 'secret', evidenceRef: 'secret-path' });
  const safe = sanitizeQuotaResult(raw, f.connector, [f.binding], f.now);
  assert.equal(safe.snapshots[0]!.kind === 'balance' && safe.snapshots[0]!.remaining, 0);
  assert.doesNotMatch(JSON.stringify(safe), /secret|rawBody|evidenceRef/);
  for (const remaining of [null, NaN, Infinity]) { const value = f.result(); Object.assign(value.snapshots[0]!, { remaining }); assert.equal(sanitizeQuotaResult(value, f.connector, [f.binding], f.now).snapshots.length, 0); }
  f.service.dispose();
});


test('shared owner sampling coalesces and detects same-ref token rotation before serving quota cache', async () => {
  const f = fixture(); let token = 'fake-first-token', resolutions = 0, queries = 0;
  const probe = createQuotaGenerationProbe({ resolveCredential: async () => { resolutions++; await Promise.resolve(); return token; } });
  const service = createQuotaService({ model: () => f.model, generation: c => probe.generation(c), resolveCredential: async () => token, fetch: async () => { throw new Error('No network'); }, now: () => f.now,
    parser: () => ({ id: 'mock', version: 1, supportedProfiles: [], validate: () => ({ errors: [] }), read: async () => { queries++; return f.result(); } }) });
  const read = async () => { await probe.sample(f.model); return service.read(); };
  await Promise.all([read(), read()]); assert.equal(resolutions, 1); assert.equal(queries, 1);
  await read(); assert.equal(queries, 1, 'same owner token reuses fresh quota');
  token = 'fake-rotated-token'; await read(); assert.equal(queries, 2, 'same credential reference with changed secret invalidates old quota immediately');
  assert.doesNotMatch(JSON.stringify([...service.peek().values()]), /fake-first-token|fake-rotated-token/);
  service.dispose(); f.service.dispose();
});

test('native owner access is read-only, shared and supplies only an in-memory generation digest', async () => {
  const model = compileProviderAccess({ accounts: [{ id: 'openai-codex', provider: 'openai-codex' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['openai-codex'] });
  let accesses = 0, token = 'fake-native-access';
  const probe = createQuotaGenerationProbe({ resolveCredential: async () => undefined, access: async (_connector, _binding, signal) => { assert.equal(signal.aborted, false); accesses++; await Promise.resolve(); return { token, source: 'native' }; } });
  await Promise.all([probe.sample(model), probe.sample(model)]); assert.equal(accesses, 1);
  const first = probe.generation(model.connectors[0]!); assert.doesNotMatch(first, /fake-native-access/);
  token = 'fake-native-rotated'; await probe.sample(model); assert.notEqual(probe.generation(model.connectors[0]!), first);
});

test('quota query and generation probe refuse the network before resolving authentication', async () => {
  const f = fixture();
  let networkChecks = 0, credentialsRead = 0, outgoing = 0;
  const options = {
    queryFetch() { networkChecks++; throw Object.assign(new Error('fixture network binding denied'), { reason: 'forbidden' }); },
    resolveCredential: async () => { credentialsRead++; return 'fixture'; },
  };
  const probe = createQuotaGenerationProbe(options);
  const service = createQuotaService({ ...options, model: () => f.model, parser: getQuotaParser,
    fetch: async () => { outgoing++; throw new Error('unauthorized outbound on fixture'); } });
  try {
    await probe.sample(f.model);
    const results = await service.read();
    assert.equal(results.get(f.connector.id)?.state, 'unavailable');
    assert.ok(networkChecks > 0);
    assert.deepEqual([credentialsRead, outgoing], [0, 0]);
  } finally { probe.dispose(); service.dispose(); f.service.dispose(); }
});

test('partial results, deterministic failures, and empty newapi-balance query cache for full intervalMs', async () => {
  const f = fixture();
  f.connector.refresh.intervalMs = 300_000;
  f.connector.refresh.freshForMs = 300_000;
  f.connector.refresh.maxStaleMs = 3_600_000;
  f.setRead(async () => ({
    state: 'partial',
    snapshots: [f.metric({ remaining: 12 })],
    checkedAt: f.now,
    failures: [{ reason: 'not-reported' }],
  }));
  await f.service.read();
  assert.equal(f.calls, 1);
  f.advance(60_000);
  await f.service.read();
  assert.equal(f.calls, 1, 'partial result with fresh snapshots reuses 5m cache');

  for (const reason of ['account-unmatched', 'auth-required', 'forbidden'] as const) {
    const g = fixture();
    g.connector.refresh.intervalMs = 300_000;
    g.setRead(async () => ({ state: 'unavailable', snapshots: [], checkedAt: g.now, failures: [{ reason }] }));
    await g.service.read();
    assert.equal(g.calls, 1);
    g.advance(120_000);
    await g.service.read();
    assert.equal(g.calls, 1, `${reason} caches for full intervalMs`);
    g.service.dispose();
  }

  const emptyNewApi = fixture();
  emptyNewApi.connector.parser = { id: 'newapi-balance', version: 1, apiProfile: 'token' };
  emptyNewApi.connector.query = [];
  emptyNewApi.connector.refresh.intervalMs = 300_000;
  const emptyRes = (await emptyNewApi.service.read()).get(emptyNewApi.connector.id)!;
  assert.equal(emptyRes.failures[0]?.reason, 'not-configured');
  assert.equal(emptyNewApi.calls, 0, 'empty newapi-balance query short-circuits before execute()');
  emptyNewApi.service.dispose();
  f.service.dispose();
});

test('completion-time exponential backoff prevents 0ms cooldown after 15s timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.connector.refresh = { intervalMs: 300_000, freshForMs: 300_000, maxStaleMs: 3_600_000, timeoutMs: 15_000, minManualIntervalMs: 10_000, retry: { attempts: 1, baseDelayMs: 1_000 } };
  f.setRead(async () => new Promise<QuotaReadResult>(() => {}));

  const first = f.service.read();
  f.advance(15_001);
  t.mock.timers.tick(15_001);
  assert.equal((await first).get(f.connector.id)?.failures[0]?.reason, 'timeout');
  assert.equal(f.calls, 1);

  // Immediately after 15s timeout (> 10s minManualIntervalMs), 30s completion-time backoff blocks re-probing.
  f.advance(29_000);
  await f.service.read();
  assert.equal(f.calls, 1, '30s backoff from completion time prevents immediate re-probe');

  // At +30s after first completion, second probe runs and backs off for 60s.
  f.advance(1_500);
  const second = f.service.read();
  f.advance(15_001);
  t.mock.timers.tick(15_001);
  await second;
  assert.equal(f.calls, 2);

  f.advance(59_000);
  await f.service.read();
  assert.equal(f.calls, 2, 'second timeout backs off for 60s');

  // At +60s after second completion, third probe runs and backs off for 300s.
  f.advance(1_500);
  const third = f.service.read();
  f.advance(15_001);
  t.mock.timers.tick(15_001);
  await third;
  assert.equal(f.calls, 3);

  f.advance(299_000);
  await f.service.read();
  assert.equal(f.calls, 3, 'third timeout backs off for 300s');
  f.service.dispose();
});


test('local CPA disabled/expired retract numeric samples but owner timeout does not rotate generation', async () => {
  for (const [code, reason] of [['cpaDisabled', 'forbidden'], ['cpaExpired', 'auth-required']] as const) {
    const model = compileProviderAccess({ accounts: [{ id: 'local-cpa', provider: 'claude-cpa', credentialFile: '/synthetic/unused', routeAccount: 'cpa201' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
    const connector = model.connectors[0]!;
    connector.refresh.timeoutMs = 20;
    const now = () => 1_800_000_000_000;
    let mode: 'allow' | 'timeout' | typeof code = 'allow', requests = 0;
    const options = {
      resolveCredential: async () => undefined,
      access: async () => {
        if (mode === 'timeout') return new Promise<never>(() => {});
        if (mode !== 'allow') throw new CpaAccessError(mode);
        return { token: 'synthetic', source: 'cpa' };
      },
    };
    const probe = createQuotaGenerationProbe(options);
    const service = createQuotaService({ ...options, model: () => model, parser: getQuotaParser, generation: c => probe.generation(c), now,
      fetch: async () => { requests++; return Response.json({ five_hour: { utilization: 20, resets_at: new Date(now() + 3_600_000).toISOString() } }); } });
    try {
      await probe.sample(model);
      const allowed = probe.generation(connector);
      assert.equal((await service.read()).get(connector.id)?.snapshots.length, 1);
      mode = 'timeout'; await probe.sample(model);
      assert.equal(probe.generation(connector), allowed);
      assert.equal(service.peek().get(connector.id)?.snapshots.length, 1);
      mode = code; await probe.sample(model);
      assert.notEqual(probe.generation(connector), allowed);
      assert.equal(service.peek().get(connector.id)?.snapshots.length, 0);
      const denied = (await service.read()).get(connector.id)!;
      assert.equal(denied.failures[0]?.reason, reason);
      assert.deepEqual(denied.snapshots, []);
      assert.equal(requests, 1);
    } finally { service.dispose(); probe.dispose(); }
  }
});

test('CPA disabled A is fenced immediately whilst B returns 503; only B retains its previous 80%', async () => {
  const model = compileProviderAccess({ accounts: [{ id: 'cpa-a', provider: 'claude-cpa', credentialFile: '/synthetic/unused', routeAccount: 'cpa201' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const [connector] = model.connectors, [a] = model.bindings, [source] = model.sources;
  assert.ok(connector && a && source && a.scope.kind === 'account');
  a.externalAccountRef = 'a';
  const b = { ...a, id: 'binding-b', scope: { ...a.scope, accountId: 'cpa-b' }, externalAccountRef: 'b', routeAccount: 'cpa202' };
  // B goes first to catch denials that were previously processed only after B's HTTP call.
  model.bindings = [b, a]; connector.bindingIds = [b.id, a.id]; source.accounts.push({ id: 'cpa-b', name: 'B' });
  source.inference[0]!.quotaBindingIds = [b.id, a.id];
  connector.parser = { id: 'cpa', version: 1, apiProfile: 'v0-compat' };
  connector.query = [
    { url: 'https://quota.example/v0/management/auth-files', method: 'GET', headers: {}, allowedOrigins: ['https://quota.example'] },
    { url: 'https://quota.example/v0/management/api-call', method: 'POST', headers: {}, allowedOrigins: ['https://quota.example'] },
  ];
  let now = 1_800_000_000_000, degraded = false, attempted = 0, release!: () => void, begin!: () => void;
  const inFlight = new Promise<void>(resolve => { begin = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const timestamp = now;
  const service = createQuotaService({ model: () => model, parser: getQuotaParser, resolveCredential: async () => undefined, now: () => now,
    random: () => 0, sleep: async () => {}, fetch: async (url, init) => {
      if (String(url).endsWith('auth-files')) return Response.json({ files: [
        { auth_index: 'a', provider: 'claude', disabled: degraded }, { auth_index: 'b', provider: 'claude', status: 'active' },
      ] });
      if (degraded) {
        assert.equal(JSON.parse(String(init?.body)).auth_index, 'b');
        attempted++; begin(); await hold;
        return Response.json({ status_code: 503, body: '{}' });
      }
      return Response.json({ status_code: 200, body: JSON.stringify({ five_hour: { utilization: 20, resets_at: new Date(timestamp + 3_600_000).toISOString() } }) });
    } });
  try {
    assert.equal((await service.read()).get(connector.id)?.snapshots.length, 2);
    degraded = true; now += 20_000;
    const pending = service.read({ manual: true });
    await inFlight;
    const interim = service.peek().get(connector.id)!;
    assert.deepEqual(interim.snapshots.map(s => s.bindingId), [b.id]);
    assert.deepEqual(interim.failures, [{ reason: 'forbidden', bindingId: a.id }]);
    release();
    const final = (await pending).get(connector.id)!;
    assert.equal(attempted, connector.refresh.retry.attempts);
    assert.deepEqual(final.snapshots.map(s => [s.bindingId, s.kind === 'ratio' && s.remainingPercent, s.updatedAt, s.stale]), [[b.id, 80, timestamp, true]]);
    assert.deepEqual(final.failures.map(f => [f.bindingId, f.reason]), [[a.id, 'forbidden'], [b.id, 'network']]);
    assert.deepEqual(projectQuotaCards(model, new Map([[connector.id, final]])).map(c => [c.accountId, c.failure, c.metrics.length]), [['cpa-b', 'network', 1], ['cpa-a', 'forbidden', 0]]);
  } finally { release(); service.dispose(); }
});

test('unlimited MiniMax and New API snapshots survive 503 and expire at their original deadline', async () => {
  for (const provider of ['minimax-cn', 'site'] as const) {
    const f = fixture();
    const model = provider === 'minimax-cn' ? compileProviderAccess({ accounts: [{ id: provider, provider, credentialRef: 'SYNTHETIC' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [provider] }) : f.model;
    const connector = model.connectors[0]!;
    let now = 1_800_000_000_000, down = false;
    const sampledAt = now, expiresAt = now + 30_000;
    connector.refresh = { ...connector.refresh, intervalMs: 500, freshForMs: 500, minManualIntervalMs: 1, maxStaleMs: 90_000 };
    const service = createQuotaService({ model: () => model, parser: getQuotaParser, resolveCredential: async () => 'synthetic',
      access: async () => ({ token: 'synthetic', source: 'test' }), now: () => now, sleep: async () => {},
      fetch: async url => down ? new Response(null, { status: 503 }) : provider === 'minimax-cn'
        ? Response.json({ model_remains: [{ model_name: 'general', current_weekly_status: 3, weekly_end_time: expiresAt }] })
        : String(url).endsWith('/api/status') ? Response.json({ success: true, data: { quota_per_unit: 1, quota_display_type: 'USD' } })
          : Response.json({ success: true, data: { unlimited_quota: true, expired_time: expiresAt / 1000 } }) });
    try {
      assert.equal((await service.read()).get(connector.id)?.unbounded?.length, 1);
      now += 10_000; down = true;
      const retained = (await service.read()).get(connector.id)!;
      assert.equal(retained.state, 'partial');
      assert.deepEqual(retained.unbounded?.map(u => [u.updatedAt, u.stale, u.expiresAt]), [[sampledAt, true, expiresAt]]);
      const projected = projectQuotaCards(model, new Map([[connector.id, retained]]), undefined, now)[0]!;
      assert.equal(projected.unbounded[0]?.staleUntil, expiresAt);
      now = expiresAt;
      assert.equal(service.peek().get(connector.id)?.unbounded?.length ?? 0, 0);
    } finally { f.service.dispose(); service.dispose(); }
  }
});

test('hard denial and soft failure retain unlimited readings only for the matching binding and metric', async () => {
  const f = fixture();
  const b = { ...f.binding, id: 'secondary' };
  f.model.bindings.push(b); f.connector.bindingIds.push(b.id);
  f.connector.refresh.maxStaleMs = 4000;
  const at = f.now;
  const sample = (binding: typeof b, metricId: string) => ({ bindingId: binding.id, metricId, scope: binding.scope, updatedAt: at, stale: false });
  f.setRead(async () => ({ state: 'ready', snapshots: [], checkedAt: at, failures: [], unbounded: [sample(f.binding, 'weekly'), sample(b, 'weekly'), sample(b, 'daily')] }));
  try {
    assert.equal((await f.service.read()).get(f.connector.id)?.unbounded?.length, 3);
    f.advance(1_001);
    f.setRead(async () => ({ state: 'unavailable', snapshots: [], checkedAt: f.now, failures: [
      { reason: 'forbidden', bindingId: f.binding.id }, { reason: 'network', metricId: 'weekly' },
    ] }));
    const kept = (await f.service.read()).get(f.connector.id)!;
    assert.deepEqual(kept.unbounded?.map(u => [u.bindingId, u.metricId, u.updatedAt, u.stale]), [[b.id, 'weekly', at, true]]);
    f.advance(3_000);
    assert.equal(f.service.peek().get(f.connector.id)?.unbounded?.length ?? 0, 0);
  } finally { f.service.dispose(); }
});
