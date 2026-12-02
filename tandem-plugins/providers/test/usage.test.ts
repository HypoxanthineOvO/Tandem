import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexUsage, parseClaudeUsage, parseDevinUsage, readUsage, UsageError } from '../src/usage.js';
import { providerFetch } from '../src/network.js';
import { createServer } from 'node:http';
import { once } from 'node:events';

test('Codex identifies weekly primary windows by duration rather than position', () => {
  const snapshot = parseCodexUsage({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 37, limit_window_seconds: 604800, reset_at: 1800000000 } } });
  assert.equal(snapshot.windows[0]?.label, 'weekly'); assert.equal(snapshot.windows[0]?.usedPercent, 37); assert.equal(snapshot.windows[0]?.resetsAt, 1800000000000);
});
test('missing quota differs from an explicitly unused quota', () => {
  assert.equal(parseCodexUsage({}).state, 'unavailable');
  assert.equal(parseCodexUsage({ rate_limit: { primary_window: { used_percent: 0 } } }).state, 'ready');
  assert.equal(parseDevinUsage({ userStatus: {} }).state, 'unavailable');
  assert.equal(parseClaudeUsage({ five_hour: { utilization: null } }).state, 'unavailable');
});
test('Claude preserves modern scoped windows and legacy reset times', () => {
  const modern = parseClaudeUsage({ limits: [{ kind: 'weekly_scoped', percent: 18, scope: { model: { display_name: 'Opus' } }, resets_at: '2026-10-30T12:00:00Z' }] });
  assert.equal(modern.windows[0]?.label, 'Opus');
  const legacy = parseClaudeUsage({ five_hour: { utilization: 12, resets_at: '2026-10-30T12:00:00Z' } });
  assert.equal(legacy.windows[0]?.resetsAt, Date.parse('2026-10-30T12:00:00Z'));
});
test('Devin converts remaining percentages, validates ranges, and keeps extra balance distinct', () => {
  const snapshot = parseDevinUsage({ userStatus: { planStatus: { dailyQuotaRemainingPercent: 80, weeklyQuotaRemainingPercent: 105, overageBalanceMicros: '2500000', planInfo: { planName: 'Example' } } } });
  assert.deepEqual(snapshot.windows, [{ label: 'daily', usedPercent: 20, resetsAt: undefined }]);
  assert.deepEqual(snapshot.balance, { value: 2.5, currency: 'USD' });
});
test('usage lookup failure is an error and never becomes a zero quota', async () => {
  const request = (async () => new Response('denied', { status: 403 })) as typeof fetch;
  await assert.rejects(readUsage('openai-codex', 'fixture-token', request), error => error instanceof UsageError && error.status === 403);
});
test('account network refuses arbitrary destinations and cleartext', async () => {
  const network = providerFetch();
  await assert.rejects(network.fetch('https://example.com/', { headers: { authorization: 'fixture-token' } }), /not allowed/);
  await assert.rejects(network.fetch('http://chatgpt.com/'), /not allowed/);
  await network.close();
});

test('Claude dedicated proxy leaves other foreign providers on their existing proxy', async () => {
  const hits: string[][] = [[], []];
  const servers = hits.map(log => {
    const server = createServer();
    server.on('connect', (request, socket) => { log.push(request.url ?? ''); socket.end('HTTP/1.1 502 Test proxy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
    return server;
  });
  for (const server of servers) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  const urls = servers.map(server => `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const network = providerFetch(urls[0], urls[1]);
  try {
    await assert.rejects(network.fetch('https://api.anthropic.com/api/oauth/usage'));
    await assert.rejects(network.fetch('https://chatgpt.com/backend-api/wham/usage'));
    assert.deepEqual(hits, [['chatgpt.com:443'], ['api.anthropic.com:443']]);
  } finally { await network.close(); await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve())))); }
});

test('dedicated Claude proxy retains strict origin validation', () => {
  for (const url of ['socks5://127.0.0.1:1080', 'http://user:password@127.0.0.1', 'http://127.0.0.1/path']) {
    assert.throws(() => providerFetch(undefined, url), /HTTP\(S\) origin without credentials/);
  }
});

test('AGY quota uses its dedicated proxy for both Google endpoints', async () => {
  const hits: string[][] = [[], [], []];
  const servers = hits.map(log => {
    const server = createServer();
    server.on('connect', (request, socket) => { log.push(request.url ?? ''); socket.end('HTTP/1.1 502 Test proxy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
    return server;
  });
  for (const server of servers) { server.listen(0,'127.0.0.1'); await once(server,'listening'); }
  const urls=servers.map(server=>`http://127.0.0.1:${(server.address() as {port:number}).port}`);
  const network=providerFetch(urls[0],urls[1],urls[2]);
  try {
    await assert.rejects(network.fetch('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'));
    await assert.rejects(network.fetch('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'));
    await assert.rejects(network.fetch('https://api.anthropic.com/api/oauth/usage'));
    assert.deepEqual(hits,[[],['api.anthropic.com:443'],['daily-cloudcode-pa.googleapis.com:443','cloudcode-pa.googleapis.com:443']]);
  } finally { await network.close(); await Promise.all(servers.map(server=>new Promise<void>(resolve=>server.close(()=>resolve())))); }
});
