import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.js';
import type { UsageSnapshot } from '../src/usage.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function token(account: string) {
  return `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, session_id: account })).toString('base64url')}.signature`;
}

function quota(remaining: number) {
  return Response.json({ userStatus: { planStatus: { dailyQuotaRemainingPercent: remaining } } });
}

type RpcResult = { ok: true; value: UsageSnapshot } | { ok: false; error: { code: string } };

test('late usage from account A cannot replace account B or evict its fresh cache', async t => {
  const firstStarted = deferred<void>();
  const firstResponse = deferred<Response>();
  let requests = 0;
  let access = token('synthetic-account-a');
  const paths = new Map<string, (request: Request) => Promise<Response>>();
  const listeners = new Map<string, (key: string) => void>();
  const disposers: (() => unknown)[] = [];
  const effect = (setup: () => unknown) => {
    const dispose = setup();
    if (typeof dispose === 'function') disposers.push(dispose as () => unknown);
    return dispose;
  };
  const connection = {
    fetch: {
      register: (route: { path: string; fetch: (request: Request) => Promise<Response> }) => {
        paths.set(route.path, route.fetch);
        return () => { paths.delete(route.path); };
      },
    },
  };
  const context = { reflect: { provide: () => () => {} },
    credentials: { readRecord: async () => ({ kind: 'grant', payload: { access } }) },
    get: () => ({}),
    authorization: { registerFlow: () => () => {}, cancel: () => {} },
    llm: { listProviders: () => [{ id: 'devin', name: 'Devin' }], listConfigurableProviders: () => [], listModels: async () => [], registerAdapter: () => () => {} },
    effect,
    on: (event: string, listener: (key: string) => void) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
    inject: (dependencies: string[], factory: (scope: unknown) => void) => {
      if (!dependencies.includes('connection') && !dependencies.includes('attachments')) return;
      factory({ attachments: undefined, get: () => connection, effect });
    },
  } as unknown as Context;
  t.after(async () => {
    firstResponse.resolve(quota(90));
    for (const dispose of disposers.reverse()) await dispose();
  });
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    assert.match(String(url), /SeatManagementService\/GetUserStatus$/);
    requests++;
    if (requests === 1) {
      firstStarted.resolve();
      // Deliberately ignore cancellation: a late, already-received result
      // must still fail the plugin's account-generation publication check.
      return firstResponse.promise;
    }
    return quota(20);
  });
  apply(context, { proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'http://127.0.0.1:24081/' });
  let rpcId = 0;
  const read = async (): Promise<RpcResult> => {
    const handler = paths.get('/api/vsp-providers.usage');
    assert.ok(handler);
    const response = await handler(new Request('https://example.test/api/vsp-providers.usage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: `fixture-${++rpcId}`, method: 'vsp-providers.usage', payload: { provider: 'devin' } }),
    }));
    assert.equal(response.status, 200);
    const envelope = await response.json() as { result: RpcResult };
    return envelope.result;
  };

  const accountA = read();
  await firstStarted.promise;
  access = token('synthetic-account-b');
  const updated = listeners.get('credentials/record-updated');
  assert.ok(updated);
  updated('vsp-providers/devin');
  const accountB = await read();
  assert.ok(accountB.ok);
  assert.equal(accountB.value.windows[0]?.usedPercent, 80);

  firstResponse.resolve(quota(90));
  const stale = await accountA;
  assert.equal(stale.ok, false, 'An account A response must not be returned as current account B usage.');
  const cachedB = await read();
  assert.ok(cachedB.ok, 'The old request must not erase B cache and trigger the refresh throttle.');
  assert.equal(cachedB.value.windows[0]?.usedPercent, 80);
  assert.equal(requests, 2, 'B should be served from its fresh cache after the old A request settles.');
});
