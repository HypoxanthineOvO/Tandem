import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials';
import type { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { DevinAdapter } from '../src/devin-adapter.js';
import { field, message } from '../src/devin/protobuf.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function token(account: string) {
  return `header.${Buffer.from(JSON.stringify({ session_id: account })).toString('base64url')}.signature`;
}

function catalog(model: string) {
  return new Response(new Uint8Array(message(field(1, message(field(1, model), field(22, model), field(18, 200000))))));
}

function outcome<T>(result: Promise<T>) {
  return result.then(value => ({ state: 'resolved' as const, value }), error => ({ state: 'rejected' as const, error }));
}

async function promptly<T>(result: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([result, new Promise<{ state: 'still-pending' }>(resolve => { timer = setTimeout(() => resolve({ state: 'still-pending' }), 150); })]);
  } finally { clearTimeout(timer); }
}

for (const method of ['resolveModel', 'prepareCall'] as const) {
  test(`${method} stops waiting promptly when its caller cancels a pending catalog lookup`, async () => {
    const started = deferred<void>();
    const response = deferred<Response>();
    const credentials = { readRecord: async () => ({ kind: 'grant', payload: { access: token('synthetic-account') } }) } as unknown as CredentialProvider;
    const adapter = new DevinAdapter(credentials, (async () => {
      started.resolve();
      return response.promise;
    }) as typeof fetch, () => undefined);
    const publicAdapter: LlmAdapter = adapter;
    const controller = new AbortController();
    const pending = outcome<unknown>(publicAdapter[method]('devin', 'fixture-model', controller.signal));
    await started.promise;
    controller.abort();
    try {
      const settled = await promptly(pending);
      assert.equal(settled.state, 'rejected', 'Cancellation must settle before the shared network request finishes.');
      assert.equal(adapter.catalogError, undefined, 'Caller cancellation must not become a catalog fallback error.');
    } finally {
      response.resolve(catalog('fixture-model'));
      await pending;
    }
  });
}

test('one cancelled catalog waiter does not cancel another caller sharing the lookup', async () => {
  const started = deferred<void>();
  const response = deferred<Response>();
  let requests = 0;
  const credentials = { readRecord: async () => ({ kind: 'grant', payload: { access: token('synthetic-account') } }) } as unknown as CredentialProvider;
  const adapter = new DevinAdapter(credentials, (async () => { requests++; started.resolve(); return response.promise; }) as typeof fetch, () => undefined);
  const publicAdapter: LlmAdapter = adapter;
  const controller = new AbortController();
  const cancelled = outcome(publicAdapter.resolveModel('devin', 'fixture-model', controller.signal));
  await started.promise;
  const active = outcome(publicAdapter.resolveModel('devin', 'fixture-model'));
  controller.abort();
  try {
    assert.equal((await promptly(cancelled)).state, 'rejected');
  } finally { response.resolve(catalog('fixture-model')); }
  const completed = await active;
  assert.ok(completed.state === 'resolved');
  assert.equal(completed.value.id, 'fixture-model');
  assert.equal(requests, 1);
});

test('an old account catalog cannot be returned or overwrite the current account catalog', async () => {
  const firstStarted = deferred<void>();
  const oldResponse = deferred<Response>();
  let current = token('synthetic-account-a');
  let requests = 0;
  const credentials = { readRecord: async () => ({ kind: 'grant', payload: { access: current } }) } as unknown as CredentialProvider;
  const adapter = new DevinAdapter(credentials, (async () => {
    requests++;
    if (requests === 1) { firstStarted.resolve(); return oldResponse.promise; }
    return catalog('account-b-model');
  }) as typeof fetch, () => undefined);
  const previous = outcome(adapter.listModels());
  await firstStarted.promise;
  current = token('synthetic-account-b');
  adapter.clear();
  try {
    assert.deepEqual((await adapter.listModels()).map(model => model.id), ['account-b-model']);
  } finally { oldResponse.resolve(catalog('account-a-model')); }
  const old = await previous;
  if (old.state === 'resolved') assert.ok(!old.value.some(model => model.id === 'account-a-model'), 'The account A result must be rejected or withheld after switching to B.');
  assert.deepEqual((await adapter.listModels()).map(model => model.id), ['account-b-model']);
  assert.equal(requests, 2, 'The old completion must not erase B catalog or schedule a third request.');
});
