import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import undici from 'undici';
import { apply } from '../index.mjs';
import { matches, parseConfig, transportError } from '../transport.mjs';

const config = { proxyUrl: 'http://127.0.0.1:7890', hosts: ['chatgpt.com'], connectTimeoutMs: 30000 };
test('an empty proxy URL leaves native fetch active and can be saved in Settings', async () => {
  const { validateNetworkEdit } = await import('../settings.mjs');
  const disabled = { ...config, proxyUrl: '' };
  const originalFetch = globalThis.fetch;
  const originalDispatcher = undici.getGlobalDispatcher();
  apply({ effect: () => assert.fail('A disabled proxy must not install a dispatcher') }, disabled);
  assert.equal(globalThis.fetch, originalFetch);
  assert.equal(undici.getGlobalDispatcher(), originalDispatcher);
  assert.doesNotThrow(() => validateNetworkEdit({ current: config, next: disabled, expectedRevision: 1 }));
});

test('configuration requires bounded connection time and exact hosts', () => {
  assert.deepEqual(parseConfig(config), config);
  for (const patch of [{ connectTimeoutMs: 0 }, { connectTimeoutMs: 30000.5 }, { hosts: ['*.openai.com'] }, { proxyUrl: 'http://user:secret@localhost' }]) assert.throws(() => parseConfig({ ...config, ...patch }));
  assert.equal(matches('https://chatgpt.com/backend-api/codex/responses', config.hosts), true);
  assert.equal(matches('https://chatgpt.com.evil.test', config.hosts), false);
});
test('transport causes keep actionable codes but exclude arbitrary error text', () => {
  const cause = Object.assign(new Error('sensitive URL/header content'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
  const original = new TypeError('fetch failed', { cause });
  const detailed = transportError(original);
  assert.equal(detailed.message, 'Network request failed (UND_ERR_CONNECT_TIMEOUT)');
  assert.equal(detailed.cause, original);
  const abort = new DOMException('The operation was aborted.', 'AbortError');
  assert.equal(transportError(abort), abort);
  const undiciAbort = Object.assign(new Error('aborted'), { code: 'UND_ERR_ABORTED' });
  assert.equal(transportError(undiciAbort), undiciAbort);
  const cycle = new Error('cycle'); cycle.cause = cycle;
  assert.equal(transportError(cycle), cycle);
});
test('configured deadline covers target TLS after a successful proxy CONNECT', { timeout: 30000 }, async () => {
  const sockets = new Set(); let tunnels = 0;
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.once('data', chunk => {
      assert.match(chunk.toString(), /^CONNECT chatgpt\.com:443 /);
      tunnels++; socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // The target TLS peer intentionally never answers the ClientHello.
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const oldDispatcher = undici.getGlobalDispatcher(); const oldFetch = globalThis.fetch;
  let dispose; let installed;
  try {
    apply({ effect: effect => { dispose = effect(); } }, { ...config, proxyUrl: `http://127.0.0.1:${server.address().port}`, connectTimeoutMs: 1000 });
    installed = undici.getGlobalDispatcher();
    await assert.rejects(fetch('https://chatgpt.com/backend-api/codex/responses'), error => {
      assert.equal(error.code, 'UND_ERR_CONNECT_TIMEOUT');
      assert.match(error.message, /UND_ERR_CONNECT_TIMEOUT/);
      assert.match(error.cause.cause.message, /timeout: 1000ms/);
      return true;
    });
    assert.equal(tunnels, 1);
    await dispose(); dispose = undefined;
    assert.equal(undici.getGlobalDispatcher(), oldDispatcher);
    assert.equal(globalThis.fetch, oldFetch);
    // A later wrapper can retain this dispatcher beyond disposal.
    const originalDispatch = oldDispatcher.dispatch;
    const marker = {};
    oldDispatcher.dispatch = () => marker;
    try { assert.equal(installed.dispatch({ origin: 'https://chatgpt.com' }, {}), marker); }
    finally { oldDispatcher.dispatch = originalDispatch; }
  } finally {
    if (dispose) await dispose();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('redirect failures are attributed to the failing hop', { timeout: 10000 }, async () => {
  const sockets = new Set(); let proxyHits = 0; let directFailures = 0;
  const direct = createHttpServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: 'https://127.0.0.2/stall' }).end();
    else { directFailures++; req.socket.destroy(); }
  });
  const proxy = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.once('data', chunk => {
      proxyHits++;
      if (/^CONNECT 127\.0\.0\.2:443 /.test(chunk.toString())) return;
      assert.match(chunk.toString(), /^GET http:\/\/127\.0\.0\.2\/start /);
      socket.end(`HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${direct.address().port}/disconnect\r\nContent-Length: 0\r\n\r\n`);
    });
  });
  direct.listen(0, '127.0.0.1'); proxy.listen(0, '127.0.0.1');
  await Promise.all([once(direct, 'listening'), once(proxy, 'listening')]);
  let dispose;
  try {
    apply({ effect: effect => { dispose = effect(); } }, {
      proxyUrl: `http://127.0.0.1:${proxy.address().port}`, hosts: ['127.0.0.2'], connectTimeoutMs: 1000,
    });
    await assert.rejects(fetch(`http://127.0.0.1:${direct.address().port}/redirect`), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    await assert.rejects(fetch('http://127.0.0.2/start'), error => {
      assert.equal(error.code, undefined);
      assert.equal(error.cause?.code, 'UND_ERR_SOCKET');
      return true;
    });
    assert.equal(proxyHits, 2);
    assert.equal(directFailures, 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await dispose?.();
    await Promise.all([direct, proxy].map(server => new Promise(resolve => server.close(resolve))));
  }
});

const { createNetworkResolver, migrateLegacyNetwork, providerPortBinding } = await import('../network-resolver.mjs');

test('legacy-profile-keeps-effective-group; unset-inherits; explicit-direct; configured-group', async () => {
  const groups = { legacy: { origins: ['http://127.0.0.1'], members: [{ id: 'old', proxyUrl: 'http://127.0.0.1:9888' }], connectTimeoutMs: 1000 } };
  const legacy = migrateLegacyNetwork({ mode: 'group', groupId: 'legacy' });
  const a = createNetworkResolver({ revision: 2, proxyGroups: groups, globalNetwork: legacy, providerNetwork: { old: legacy, new: providerPortBinding('new', ''), direct: { mode: 'direct' }, pending: migrateLegacyNetwork(undefined) } });
  const b = createNetworkResolver({ revision: 1 });
  try {
    assert.deepEqual(a.describe('old'), { configuredNetwork: legacy, effectiveNetwork: legacy });
    assert.deepEqual(a.describe('new'), { configuredNetwork: { mode: 'inherit' }, effectiveNetwork: { ...legacy, inheritedFrom: 'global' } });
    assert.deepEqual(a.describe('direct'), { configuredNetwork: { mode: 'direct' }, effectiveNetwork: { mode: 'direct' } });
    assert.deepEqual(b.describe('new').effectiveNetwork, { mode: 'inherit', inheritedFrom: 'global' });
    assert.throws(() => a.resolve({ providerId: 'pending', purpose: 'login', origin: 'http://127.0.0.1' }), { code: 'NETWORK_LEGACY_UNVERIFIED' });
    assert.deepEqual(providerPortBinding('new', 7890), { mode: 'group', groupId: 'provider:new', proxyPort: 7890 });
  } finally { await a.close(); await b.close(); }
});

test('rotate-within-group, same host, login/refresh, redirect guard and gateway ingress receipts', { timeout: 10000 }, async () => {
  const seen = [], receipts = [];
  const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; };
  const direct = createHttpServer((_req, res) => { seen.push('direct'); res.end('direct'); });
  const destination = await listen(direct);
  const redirect = createHttpServer((_req, res) => { seen.push('redirect-target'); res.end('unexpected'); });
  const other = await listen(redirect);
  const closed = createHttpServer(); const closedUrl = await listen(closed);
  await new Promise(resolve => closed.close(resolve));
  const mock = name => createHttpServer((req, res) => {
    seen.push(name);
    if (req.url.endsWith('/redirect')) res.writeHead(302, { location: other }).end();
    else res.end(name);
  });
  const pa = mock('proxy-a'), pb = mock('proxy-b');
  const group = members => ({ origins: [destination], members, connectTimeoutMs: 1000, rotate: { cooldownMs: 10000 } });
  const A = { mode: 'group', groupId: 'a' }, B = { mode: 'group', groupId: 'b' };
  const resolver = createNetworkResolver({ revision: 1, providerNetwork: { alpha: A, beta: B, local: { mode: 'direct' } }, accountNetwork: { sample: A },
    proxyGroups: { a: group([{ id: 'offline', proxyUrl: closedUrl }, { id: 'a', proxyUrl: await listen(pa) }]), b: group([{ id: 'b', proxyUrl: await listen(pb) }]) } },
  { onReceipt: receipt => receipts.push(receipt) });
  try {
    const route = { providerId: 'alpha', accountId: 'sample', origin: destination };
    const login = resolver.resolve({ ...route, purpose: 'login' });
    await assert.rejects(login.fetch(destination, { method: 'POST' }), { code: 'ECONNREFUSED' });
    assert.deepEqual(seen, []);
    assert.equal(await (await login.fetch(destination, {}, { safeToReplay: true, maxAdditionalAttempts: 1 })).text(), 'proxy-a');
    assert.equal(await (await resolver.resolve({ ...route, purpose: 'refresh' }).fetch(destination, { method: 'POST' })).text(), 'proxy-a');
    assert.equal(await (await resolver.resolve({ ...route, purpose: 'inference', gateway: true }).fetch(destination)).text(), 'proxy-a');
    assert.equal(await (await resolver.resolve({ providerId: 'beta', purpose: 'inference', origin: destination }).fetch(destination)).text(), 'proxy-b');
    assert.equal(await (await resolver.resolve({ providerId: 'local', purpose: 'inference', origin: destination }).fetch(destination)).text(), 'direct');
    assert.throws(() => resolver.resolve({ ...route, providerId: 'beta', purpose: 'inference' }), { code: 'NETWORK_ACCOUNT_MISMATCH' });
    assert.throws(() => resolver.resolve({ ...route, browserOAuth: true, purpose: 'login' }), { code: 'NETWORK_BROWSER_BINDING_UNVERIFIED' });
    await assert.rejects(login.fetch(`${destination}/redirect`), error => error.cause?.code === 'NETWORK_ORIGIN_NOT_ALLOWED');
    assert.deepEqual(seen, ['proxy-a', 'proxy-a', 'proxy-a', 'proxy-b', 'direct', 'proxy-a']);
    assert.deepEqual(receipts[2], { revision: 1, purpose: 'inference', mode: 'group', groupId: 'a', memberId: 'a', evidence: 'response-headers', downstream: 'unverified' });
    assert.ok(receipts.every(receipt => !Object.hasOwn(receipt, 'accountId') && !Object.hasOwn(receipt, 'quota')));
  } finally {
    await resolver.close();
    await Promise.all([direct, redirect, pa, pb].map(server => new Promise(resolve => server.close(resolve))));
  }
});

test('Settings writes preserve independent modes and reject invalid or stale edits', async () => {
  const { networkSettings, validateNetworkEdit } = await import('../settings.mjs');
  let revision = 7, network = { revision: 1, providerNetwork: { alpha: { mode: 'direct' } } }, writes = 0;
  const settings = {
    describe: () => [{ ns: 'hypo-network-transport', revision }],
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, 'hypo-network-transport'); assert.deepEqual(ops[0].path, ['network']);
      assert.equal(expectedRevision, revision);
      validateNetworkEdit({ current: { network }, next: { network: ops[0].value }, expectedRevision });
      network = ops[0].value; revision++; writes++;
    },
  };
  const writer = networkSettings(settings, () => network);
  await assert.rejects(writer.save(6, network), { code: 'SETTINGS_CONFLICT' });
  await assert.rejects(writer.save(7, { ...network, providerNetwork: { alpha: { mode: 'group', groupId: 'missing' } } }), { code: 'NETWORK_CONFIG_INVALID' });
  await assert.rejects(writer.save(7, { ...network, providerNetwork: { alpha: { mode: 'unverified' } } }), { code: 'NETWORK_CONFIG_INVALID' });
  assert.equal(writes, 0);
  await writer.saveProviderPort({ expectedRevision: 7, providerId: 'beta', proxyPort: '', origins: [], connectTimeoutMs: 1000 });
  await writer.saveProviderPort({ expectedRevision: 8, providerId: 'gamma', proxyPort: 8999, origins: ['https://127.0.0.1'], connectTimeoutMs: 1000 });
  const resolver = createNetworkResolver(network);
  try {
    assert.deepEqual(resolver.describe('alpha').configuredNetwork, { mode: 'direct' });
    assert.deepEqual(resolver.describe('beta').configuredNetwork, { mode: 'inherit' });
    assert.deepEqual(resolver.describe('gamma').configuredNetwork, { mode: 'group', groupId: 'provider:gamma', proxyPort: 8999 });
    assert.deepEqual(resolver.listProxyGroups(), [{ groupId: 'provider:gamma', memberIds: ['primary'], connectTimeoutMs: 1000 }]);
  } finally { await resolver.close(); }
});

test('catalog resolver sends only the registered GET and does not follow redirects', async () => {
  const seen = [];
  const mock = createHttpServer((req, res) => {
    seen.push(req.url);
    res.writeHead(302, { location: '/unexpected' }).end();
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const origin = `http://127.0.0.1:${mock.address().port}`;
  let owner; const cleanups = [];
  try {
    apply({ effect(effect) { const dispose = effect(); if (dispose) cleanups.push(dispose); },
      reflect: { provide(_name, value) { owner = value; } }, on() {}, inject() {}, emit() {}, logger: { warn() {} },
    }, { network: { revision: 1, providerNetwork: { sample: { mode: 'direct' } }, accountNetwork: { static_owner: { mode: 'direct' } } } });
    const fetch = owner.catalog({ providerId: 'sample', endpoint: `${origin}/models`, credentialOwner: 'static_owner', modelIds: ['m'] });
    assert.throws(() => fetch('http://127.0.0.2/models', { method: 'GET' }), { code: 'NETWORK_ORIGIN_NOT_ALLOWED' });
    assert.throws(() => fetch(`${origin}/other`, { method: 'GET' }), { code: 'NETWORK_ORIGIN_NOT_ALLOWED' });
    assert.throws(() => fetch(`${origin}/models`, { method: 'POST' }), { code: 'NETWORK_ORIGIN_NOT_ALLOWED' });
    const response = await fetch(`${origin}/models`, { method: 'GET', redirect: 'follow' });
    assert.equal(response.status, 302);
    await response.body?.cancel();
    assert.deepEqual(seen, ['/models']);
  } finally {
    await Promise.all(cleanups.map(dispose => dispose()));
    await new Promise(resolve => mock.close(resolve));
  }
});

test('counts lower transport calls only after local checks and strips rotate extras', async () => {
  const mock = createHttpServer((_req, res) => res.end('ok'));
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const origin = `http://127.0.0.1:${mock.address().port}`;
  let hits = 0, dispatch = 0;
  mock.on('request', () => hits++);
  const a = { mode: 'group', groupId: 'a' };
  const resolver = createNetworkResolver({ revision: 1, providerNetwork: { sample: a }, accountNetwork: { ref: a },
    proxyGroups: { a: { origins: [origin], connectTimeoutMs: 1000, members: [{ id: 'proxy', proxyUrl: origin }],
      rotate: { cooldownMs: 50, note: 'synthetic-extra-field' } } } });
  const lease = resolver.resolve({ providerId: 'sample', origin, accountId: 'ref', purpose: 'inference' }, () => dispatch++);
  try {
    assert.deepEqual(resolver.listProxyGroups()[0].rotate, { cooldownMs: 50 });
    await assert.rejects(lease.fetch('http://127.0.0.2'), { code: 'NETWORK_ORIGIN_NOT_ALLOWED' });
    assert.deepEqual([hits, dispatch], [0, 0]);
    const res = await lease.fetch(origin); assert.equal(await res.text(), 'ok');
    assert.deepEqual([hits, dispatch], [1, 1]);
    await resolver.close();
    await assert.rejects(lease.fetch(origin), { code: 'NETWORK_REVISION_RETIRED' });
    assert.deepEqual([hits, dispatch], [1, 1]);
  } finally {
    await resolver.close();
    await new Promise(resolve => mock.close(resolve));
  }
});

test('two groups on one origin isolate login, refresh, discovery, inference and quota', async () => {
  const dest = 'http://127.0.0.1:12';
  const seen = [];
  const proxies = ['one', 'two'].map(name => createHttpServer((req, res) => {
    seen.push([name, req.url, req.headers['x-fixture-owner']]); res.end(name);
  }));
  for (const proxy of proxies) { proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening'); }
  const one = { mode: 'group', groupId: 'one' }, two = { mode: 'group', groupId: 'two' };
  const resolver = createNetworkResolver({ revision: 1, providerNetwork: { sample: one },
    modelNetwork: { 'sample/m2': two }, accountNetwork: { a: one, b: two },
    proxyGroups: Object.fromEntries(proxies.map((proxy, i) => [i ? 'two' : 'one', {
      origins: [dest], connectTimeoutMs: 1000, members: [{ id: 'proxy', proxyUrl: `http://127.0.0.1:${proxy.address().port}` }],
    }])) });
  const expected = [];
  try {
    for (const purpose of ['login', 'refresh', 'catalog', 'inference', 'quota']) {
      for (const [groupId, accountId, implementationId] of [['one', 'a', 'sample/m1'], ['two', 'b', 'sample/m2']]) {
        const route = { providerId: 'sample', implementationId, origin: dest, purpose, accountId };
        const lease = resolver.resolve(route);
        const response = await lease.fetch(`${dest}/${purpose}`, { headers: { 'x-fixture-owner': accountId } });
        assert.equal(await response.text(), groupId);
        expected.push([groupId, `${dest}/${purpose}`, accountId]);
        assert.throws(() => resolver.resolve({ ...route, accountId: accountId === 'a' ? 'b' : 'a' }), { code: 'NETWORK_ACCOUNT_MISMATCH' });
        assert.throws(() => resolver.resolve({ ...route, origin: 'http://127.0.0.2' }), { code: 'NETWORK_ORIGIN_NOT_ALLOWED' });
      }
    }
    assert.deepEqual(seen, expected);
  } finally {
    await resolver.close();
    await Promise.all(proxies.map(proxy => new Promise(resolve => proxy.close(resolve))));
  }
});

test('network Settings describe and mutate readback never publish rotate extras', async () => {
  let owner, project, check, refresh, revision = 4;
  const current = { revision: 1, proxyGroups: {} };
  const settings = { configure(policy) { check = policy.validateEdit; }, registerReadProjection(value) { project = value; },
    describe() { return [{ ns: 'hypo-network-transport', revision, value: project() }]; },
    async mutate(_ns, ops, expectedRevision) {
      assert.equal(expectedRevision, revision);
      check({ current: { network: current }, next: { network: ops[0].value }, expectedRevision });
      network = ops[0].value; revision++; refresh();
      return this.describe()[0];
    },
  };
  let network = current;
  const cleanups = [];
  apply({ effect(effect) { const dispose = effect(); if (dispose) cleanups.push(dispose); },
    reflect: { provide(_name, value) { owner = value; } }, on(_event, callback) { refresh = callback; },
    inject(_names, run) { run({ effect: effect => effect(), settings }); }, emit() {}, get() {}, logger: { warn() {} },
  }, { network: { get: () => network } });
  try {
    const testPayload = { revision: 2, proxyGroups: { sample: { origins: ['https://127.0.0.1'], connectTimeoutMs: 1000,
      members: [{ id: 'm', proxyUrl: 'http://127.0.0.1:9000' }], rotate: { cooldownMs: 1000, privateSynthetic: 'not-for-ui' } } } };
    const reply = await settings.mutate('hypo-network-transport', [{ op: 'set', path: ['network'], value: testPayload }], revision);
    assert.equal(owner.listProxyGroups()[0].rotate.cooldownMs, 1000);
    for (const value of [reply, settings.describe()[0]]) {
      assert.deepEqual(value.value.proxyGroups[0].rotate, { cooldownMs: 1000 });
      assert.doesNotMatch(JSON.stringify(value), /not-for-ui|privateSynthetic|9000/);
    }
  } finally { await Promise.all(cleanups.map(dispose => dispose())); }
});

test('a lease retired between Fetch entry and dispatcher handoff makes no dispatch', async () => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  let dispatches = 0, hits = 0;
  const mock = createHttpServer((_req, res) => { hits++; res.end(); });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const origin = `http://127.0.0.1:${mock.address().port}`;
  const resolver = createNetworkResolver({ revision: 1, providerNetwork: { sample: { mode: 'direct' } } }, {
    async fetch(input, init) { started(); await hold; return undici.fetch(input, init); },
  });
  try {
    const lease = resolver.resolve({ providerId: 'sample', purpose: 'inference', origin }, () => dispatches++);
    const pending = lease.fetch(origin);
    await entered;
    const retiring = resolver.close(); release();
    await assert.rejects(pending, error => error.cause?.code === 'NETWORK_REVISION_RETIRED');
    await retiring;
    assert.deepEqual([dispatches, hits], [0, 0]);
  } finally {
    release(); await resolver.close(); await new Promise(resolve => mock.close(resolve));
  }
});
