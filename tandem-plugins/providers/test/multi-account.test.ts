import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.js';
import { displayAccounts } from '../src/accounts.js';

function fixture(token: string, disabled = false) { return JSON.stringify({ type: 'claude', access_token: token, disabled, expired: new Date(Date.now() + 3600000).toISOString() }); }

test('stable CPA identities expand cards while legacy single-account binding remains compatible', () => {
  const legacy = displayAccounts([{ id: 'claude-cpa', credentialFile: '/private/a.json' }], ['devin', 'claude-cpa', 'openai-codex', 'kimi-coding', 'zai-coding-cn', 'deepseek', 'minimax-cn', 'xiaomi-token-plan-cn']);
  assert.equal(legacy.length, 8);
  assert.equal(legacy.find(x => x.provider === 'claude-cpa')?.id, 'claude-cpa');
  const expanded = displayAccounts([{ id: 'claude-cpa', label: 'Claude · CPA 1', credentialFile: '/private/a.json' }, { id: 'cpa-second', provider: 'claude-cpa', label: 'Claude · CPA 2', credentialFile: '/private/b.json' }], ['devin', 'claude-cpa', 'openai-codex', 'kimi-coding', 'zai-coding-cn', 'deepseek', 'minimax-cn', 'xiaomi-token-plan-cn']);
  assert.equal(expanded.length, 9);
  assert.deepEqual(expanded.filter(x => x.provider === 'claude-cpa').map(x => x.id), ['claude-cpa', 'cpa-second']);
  assert.throws(() => displayAccounts([{ id: 'one', provider: 'claude-cpa' }, { id: 'one', provider: 'claude-cpa' }]));
  assert.equal(displayAccounts([{ id: 'devin', provider: 'claude-cpa' }])[0]?.provider, 'claude-cpa');
  assert.equal(displayAccounts([{ id: 'unknown' }])[0]?.provider, 'unknown');
  assert.throws(() => displayAccounts([{ id: 'cpa', provider: 'claude-cpa', label: 'bad\nlabel' }]));
});

test('CPA accounts retain independent caches, failures and rotation generations without exposing credential sources', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-multi-cpa-'));
  const fileA = join(root, 'private-a.json'), fileB = join(root, 'private-b.json');
  await writeFile(fileA, fixture('synthetic-a'));
  await writeFile(fileB, fixture('synthetic-b'));
  const paths = new Map<string, (r: Request) => Promise<Response>>();
  const disposers: (() => unknown)[] = [];
  const effect = (setup: () => unknown) => { const result = setup(); if (typeof result === 'function') disposers.push(result as () => unknown); return result; };
  const connection = { fetch: { register: (route: { path: string; fetch: (r: Request) => Promise<Response> }) => { paths.set(route.path, route.fetch); return () => paths.delete(route.path); } } };
  const context = { reflect: { provide: () => () => {} },
    credentials: { readRecord: async () => undefined }, get: () => ({}),
    authorization: { registerFlow: () => () => {}, cancel: () => {} }, llm: { registerAdapter: () => () => {} }, effect, on: () => () => {},
    inject: (dependencies: string[], factory: (scope: unknown) => void) => { if (dependencies.includes('connection') || dependencies.includes('attachments')) factory({ attachments: undefined, get: () => connection, effect }); },
  } as unknown as Context;
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose(); await rm(root, { recursive: true, force: true }); });
  let countA = 0, countB = 0;
  let finishOld!: (r: Response) => void;
  let startOld!: () => void;
  const started = new Promise<void>(resolve => { startOld = resolve; });
  const old = new Promise<Response>(resolve => { finishOld = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const token = new Headers(init.headers).get('authorization');
    if (token === 'Bearer synthetic-a') { countA++; startOld(); return old; }
    if (token === 'Bearer synthetic-a-rotated') { countA++; return Response.json({ five_hour: { utilization: 22 } }); }
    if (token === 'Bearer synthetic-b') { countB++; return Response.json({ five_hour: { utilization: 61 } }); }
    throw new Error('Unexpected synthetic credential.');
  });
  apply(context, { proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'http://127.0.0.1:24081/', accounts: [{ id: 'claude-cpa', label: 'Claude · CPA 1', credentialFile: fileA }, { id: 'cpa-second', provider: 'claude-cpa', label: 'Claude · CPA 2', credentialFile: fileB }] });
  let serial = 0;
  const rpc = async (method: string, payload: unknown) => {
    const handler = paths.get(`/api/vsp-providers.${method}`); assert.ok(handler);
    const response = await handler(new Request('https://example.test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: String(++serial), method: `vsp-providers.${method}`, payload }) }));
    return (await response.json() as { result: { ok: boolean; value?: any; error?: { code: string } } }).result;
  };
  const status = await rpc('status', {});
  assert.equal(status.value.filter((x: any) => x.provider === 'claude-cpa').length, 2);
  assert.doesNotMatch(JSON.stringify(status), /synthetic-|private-[ab]\.json|credentialFile/);
  const pendingA = rpc('usage', { provider: 'claude-cpa' }); // old client still selects the legacy identity
  const deadline = new AbortController();
  t.after(() => finishOld(Response.json({ five_hour: { utilization: 99 } })));
  try {
    await Promise.race([
      started,
      pendingA.then(() => assert.fail('Legacy usage RPC settled before fetch received the original synthetic credential.')),
      delay(5_000, undefined, { signal: deadline.signal }).then(() => assert.fail('Legacy usage RPC did not start the expected old-token fetch.')),
    ]);
    assert.equal(countA, 1, 'The old-token request must be in flight before account rotation.');
  } finally { deadline.abort(); }
  const b = await rpc('usage', { provider: 'claude-cpa', accountId: 'cpa-second' });
  assert.equal(b.value.windows[0].usedPercent, 61);
  await writeFile(fileA, fixture('synthetic-a-rotated'));
  const currentA = await rpc('usage', { provider: 'claude-cpa', accountId: 'claude-cpa' });
  assert.equal(currentA.value.windows[0].usedPercent, 22);
  finishOld(Response.json({ five_hour: { utilization: 99 } }));
  assert.equal((await pendingA).ok, false);
  assert.equal((await rpc('usage', { provider: 'claude-cpa', accountId: 'claude-cpa' })).value.windows[0].usedPercent, 22);
  assert.equal((await rpc('usage', { provider: 'claude-cpa', accountId: 'cpa-second' })).value.windows[0].usedPercent, 61);
  await writeFile(fileA, fixture('synthetic-a-rotated', true));
  assert.equal((await rpc('usage', { provider: 'claude-cpa', accountId: 'claude-cpa' })).error?.code, 'cpaDisabled');
  assert.equal((await rpc('usage', { provider: 'claude-cpa', accountId: 'cpa-second' })).ok, true);
  assert.equal((await rpc('usage', { provider: 'devin', accountId: 'cpa-second' })).ok, false);
  assert.equal((await rpc('usage', { provider: 'claude-cpa', accountId: 'unknown' })).ok, false);
  assert.equal(countA, 2); assert.equal(countB, 1);
});
