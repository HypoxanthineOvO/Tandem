import test from 'node:test';
import assert from 'node:assert/strict';
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createDispatchTracker, type DispatchReceipt } from '../src/dispatch-receipts.js';
import { MessageId, type ContentBlock, type StreamChunk, type GenerateOptions } from '@deepseek-ai/dsh-llm';
import { DevinAdapter } from '../src/devin-adapter.js';
import { child, children, connectFrame, ConnectDecoder, decode, double, field, message, number, text } from '../src/devin/protobuf.js';

const token = `header.${Buffer.from(JSON.stringify({ session_id: 'fixture-account' })).toString('base64url')}.signature`;
const credentials = { readRecord: async () => ({ kind: 'grant', payload: { access: token } }) } as unknown as CredentialProvider;
const catalog = message(field(1, message(field(1, 'Claude fixture'), field(22, 'claude-fixture'), field(18, 200000))));
const trailer = connectFrame(Buffer.from('{}'), 2);
function fetchFixture(chat: (body: Uint8Array) => Uint8Array): typeof fetch {
  return (async (url, options) => {
    if (String(url).endsWith('GetCliModelConfigs')) return new Response(new Uint8Array(catalog));
    if (String(url).endsWith('GetUserJwt')) return new Response(new Uint8Array(field(1, 'fixture-user-jwt')));
    assert.ok(String(url).endsWith('GetChatMessage'));
    return new Response(new Uint8Array(chat(options?.body as Uint8Array)));
  }) as typeof fetch;
}
async function collect(adapter: DevinAdapter, messages: GenerateOptions['messages']): Promise<StreamChunk[]> {
  const result: StreamChunk[] = [];
  for await (const chunk of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages })) result.push(chunk);
  return result;
}

test('multiple encrypted thinking segments survive the next model request', async () => {
  let turn = 0;
  const adapter = new DevinAdapter(credentials, fetchFixture(body => {
    turn++;
    if (turn === 1) return Buffer.concat([
      connectFrame(message(field(9, 'reason A'), field(10, 'SIG_A'), field(3, 'text A'))),
      connectFrame(message(field(9, 'reason B'), field(10, 'SIG_B'), field(3, 'text B'), field(5, 2))), trailer,
    ]);
    const request = decode(new ConnectDecoder().push(body)[0]!.payload);
    const prompts = children(request, 3);
    const assistant = prompts.find(row => text(row, 12).includes('SIG_A'));
    assert.ok(assistant);
    assert.equal(text(assistant, 12), 'SIG_ASIG_B');
    assert.equal(text(assistant, 11), 'reason Areason B');
    return Buffer.concat([connectFrame(message(field(3, 'continued'), field(5, 2))), trailer]);
  }), () => undefined);
  const first = await collect(adapter, [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }]);
  const finish = first.findLast(chunk => chunk.type === 'finish');
  assert.ok(finish?.type === 'finish');
  // Session journals reject chunks that do not survive a JSON round trip (e.g. undefined fields).
  assert.deepStrictEqual(JSON.parse(JSON.stringify(finish)), finish);
  const content = first.filter((chunk): chunk is Extract<StreamChunk, { type: 'block-end' }> => chunk.type === 'block-end').map(chunk => chunk.block);
  await collect(adapter, [{ role: 'assistant', id: MessageId('fixture-assistant'), source: { kind: 'model', provider: 'devin', model: 'claude-fixture', replayState: finish.replayState }, content }, { role: 'user', content: [{ type: 'text', text: 'continue' }] }]);
  assert.equal(turn, 2);
});

test('tool arguments stream once and missing terminal trailers fail visibly', async () => {
  const adapter = new DevinAdapter(credentials, fetchFixture(() => Buffer.concat([
    connectFrame(message(field(6, message(field(1, 'fixture-call'), field(2, 'read'), field(3, '{"path":'))))),
    connectFrame(message(field(6, message(field(1, 'fixture-call'), field(3, '"README.md"}'))), field(5, 2))), trailer,
  ])), () => undefined);
  const result = await collect(adapter, [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }]);
  const block = result.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.ok(block?.type === 'block-end' && block.block.type === 'tool-call');
  assert.equal(block.block.arguments, '{"path":"README.md"}');
  assert.deepEqual(result.findLast(chunk => chunk.type === 'finish')?.reason, { kind: 'tool-calls' });
  const incomplete = new DevinAdapter(credentials, fetchFixture(() => connectFrame(message(field(3, 'partial')))), () => undefined);
  await assert.rejects(collect(incomplete, [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }]), /end-stream trailer/);
});

test('temporary discovery failure retains only the same account’s last successful catalog', async t => {
  let now = 1000, calls = 0, access = token;
  t.mock.method(Date, 'now', () => now);
  const source = { readRecord: async () => ({ kind: 'grant', payload: { access } }) } as unknown as CredentialProvider;
  const request = (async () => {
    calls++;
    if (calls === 1) return new Response(new Uint8Array(catalog));
    throw new TypeError('network unavailable');
  }) as typeof fetch;
  const adapter = new DevinAdapter(source, request, () => undefined);
  assert.ok((await adapter.listModels()).some(model => model.id === 'claude-fixture'));
  now = 302000;
  assert.ok((await adapter.listModels()).some(model => model.id === 'claude-fixture'));
  assert.equal(adapter.catalogError, 'catalogStale');
  access = `header.${Buffer.from(JSON.stringify({ session_id: 'different-fixture-account' })).toString('base64url')}.signature`;
  const changed = await adapter.listModels();
  assert.ok(!changed.some(model => model.id === 'claude-fixture'));
  assert.equal(adapter.catalogError, 'catalogUnavailable');
  await adapter.refreshCatalog();
  assert.equal(adapter.catalogError, 'catalogUnavailable', 'Fallback data must never be described as a successful account catalog.');
});

test('first empty completion fails with billed usage and does not request an available second answer', async () => {
  let calls = 0;
  const adapter = new DevinAdapter(credentials, fetchFixture(() => {
    calls++;
    return Buffer.concat([connectFrame(message(...(calls === 2 ? [field(3, 'Report delivered')] : []), field(5, 2), field(7, message(field(2, 10), field(3, 7))))), trailer]);
  }), () => undefined);
  const chunks: StreamChunk[] = [];
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the completed child task' }] }] })) chunks.push(chunk);
  }, error => error instanceof Error && 'code' in error && error.code === 'EMPTY_RESPONSE' && !/Retry the turn/.test(error.message));
  assert.equal(calls, 1, 'The available second answer must never be requested from Devin.');
  assert.ok(!chunks.some(c => c.type === 'text-delta'));
  assert.deepEqual(chunks.find(c => c.type === 'usage')?.usage, { inputTokens: 10, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(chunks.filter(c => c.type === 'finish').length, 0);
});

test('unusable empty completion fails after exactly one provider request', async () => {
  let calls = 0;
  const adapter = new DevinAdapter(credentials, fetchFixture(() => { calls++; return Buffer.concat([connectFrame(message(field(5, 2))), trailer]); }), () => undefined);
  const chunks: StreamChunk[] = [];
  await assert.rejects(async () => { for await (const c of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages: [] })) chunks.push(c); }, /no answer or tool call.*attempts=1/);
  assert.equal(calls, 1);
  assert.ok(!chunks.some(c => c.type === 'finish'));
});

test('reasoning-only completion fails without replaying exposed reasoning', async () => {
  let calls = 0;
  const adapter = new DevinAdapter(credentials, fetchFixture(() => { calls++; return Buffer.concat([connectFrame(message(field(9, 'internal thought'), field(5, 2))), trailer]); }), () => undefined);
  await assert.rejects(collect(adapter, []), /no answer or tool call/);
  assert.equal(calls, 1);
});

test('empty filtered and truncated responses retain their original outcomes', async () => {
  // Upstream proto: INCOMPLETE=1, MAX_TOKENS=3, PARTIAL=9.
  for (const stop of [1, 3, 9, 11]) {
    let calls = 0;
    const adapter = new DevinAdapter(credentials, fetchFixture(() => { calls++; return Buffer.concat([connectFrame(message(field(5, stop))), trailer]); }), () => undefined);
    if (stop === 11) await assert.rejects(collect(adapter, []), /filtered/);
    else assert.deepEqual((await collect(adapter, [])).findLast(c => c.type === 'finish')?.reason, { kind: 'max-tokens' });
    assert.equal(calls, 1);
  }
});

test('wire diagnostics expose only field numbers, wire types and lengths', () => {
  const metadata: { field: number; wireType: number; length: number }[] = [];
  decode(message(field(80, 'never-print-this'), field(81, 300), double(82, 1.25)), row => metadata.push(row));
  assert.deepEqual(metadata, [{ field: 80, wireType: 2, length: 16 }, { field: 81, wireType: 0, length: 2 }, { field: 82, wireType: 1, length: 8 }]);
  assert.ok(!JSON.stringify(metadata).includes('never-print-this'));
});

test('billed empty response carries bounded, payload-free unknown-field diagnostics', async () => {
  const secrets = 'DO_NOT_LOG_BODY_OR_SIGNATURE';
  const adapter = new DevinAdapter(credentials, fetchFixture(() => Buffer.concat([
    connectFrame(message(field(10, secrets), field(80, secrets), field(81, 300), double(82, 1.25), field(7, message(field(3, 4310), field(90, secrets))))),
    connectFrame(message(field(80, secrets), ...Array.from({ length: 40 }, (_, i) => field(100 + i, secrets)))), trailer,
  ])), () => undefined);
  const chunks: StreamChunk[] = [];
  await assert.rejects(async () => { for await (const chunk of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages: [] })) chunks.push(chunk); }, error => {
    assert.ok(error instanceof Error && 'code' in error && error.code === 'EMPTY_RESPONSE');
    assert.match(error.message, /finish=0, blocks=0, outputTokens=4310/);
    assert.match(error.message, /emptyKind=BILLED_WITHOUT_PARSED_CONTENT/);
    assert.match(error.message, /"scope":"response","field":80,"wireType":2,"length":56,"count":2/);
    assert.match(error.message, /"scope":"usage","field":90/);
    assert.match(error.message, /"droppedUnknownFields":12/);
    assert.ok(!error.message.includes(secrets));
    return true;
  });
  assert.equal(chunks.find(c => c.type === 'usage')?.usage.outputTokens, 4310);
});

test('redacted thinking is retained and replayed without becoming a user-visible answer', async () => {
  let calls = 0;
  const adapter = new DevinAdapter(credentials, fetchFixture(body => {
    if (++calls === 1) return Buffer.concat([connectFrame(message(field(11, true), field(23, 'actual-fixture'), field(3, 'answer'), field(5, 2))), trailer]);
    const prompts = children(decode(new ConnectDecoder().push(body)[0]!.payload), 3);
    assert.equal(number(prompts.find(row => text(row, 3) === 'answer')!, 13), 1);
    return Buffer.concat([connectFrame(message(field(3, 'continued'), field(5, 2))), trailer]);
  }), () => undefined);
  const first = await collect(adapter, []);
  const finish = first.findLast(c => c.type === 'finish');
  assert.ok(finish?.type === 'finish');
  const replay = finish.replayState as { response: { thinkingRedacted: boolean; actualModelUid: string } };
  assert.equal(replay.response.thinkingRedacted, true);
  assert.equal(replay.response.actualModelUid, 'actual-fixture');
  const content = first.filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end').map(c => c.block);
  assert.deepEqual(content[0], { type: 'reasoning', text: '' });
  await collect(adapter, [{ role: 'assistant', id: MessageId('redacted-fixture'), source: { kind: 'model', provider: 'devin', model: 'claude-fixture', replayState: finish.replayState }, content }]);
  const onlyRedacted = new DevinAdapter(credentials, fetchFixture(() => Buffer.concat([connectFrame(message(field(11, true), field(5, 2))), trailer])), () => undefined);
  await assert.rejects(collect(onlyRedacted, []), /emptyKind=REASONING_ONLY/);
});

test('new stop enums and missing terminal reasons never silently succeed, even with tools', async () => {
  for (const stop of [0, 42]) {
    const adapter = new DevinAdapter(credentials, fetchFixture(() => Buffer.concat([connectFrame(message(field(6, message(field(1, 'call'), field(2, 'read'), field(3, '{}'))), field(5, stop), field(7, message(field(3, 10))))), trailer])), () => undefined);
    const chunks: StreamChunk[] = [];
    await assert.rejects(async () => { for await (const c of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages: [] })) chunks.push(c); }, error => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, stop === 0 ? 'DEVIN_MISSING_STOP_REASON' : 'DEVIN_UNKNOWN_STOP_REASON');
      assert.match(error.message, new RegExp(`finish=${stop}`));
      return true;
    });
    assert.equal(chunks.find(c => c.type === 'usage')?.usage.outputTokens, 10);
    assert.ok(!chunks.some(c => c.type === 'finish'));
  }
});

test('unknown tool fields survive successful calls as safe replay diagnostics', async () => {
  const adapter = new DevinAdapter(credentials, fetchFixture(() => Buffer.concat([connectFrame(message(field(6, message(field(1, 'call'), field(2, 'read'), field(3, '{}'), field(50, 'hidden-payload'))), field(5, 2))), trailer])), () => undefined);
  const finish = (await collect(adapter, [])).findLast(c => c.type === 'finish');
  assert.ok(finish?.type === 'finish');
  const replay = JSON.stringify(finish.replayState);
  assert.match(replay, /"scope":"tool","field":50,"wireType":2,"length":14,"count":1/);
  assert.ok(!replay.includes('hidden-payload'));
});

test('upstream error and filter outcomes keep billed usage and raw stop diagnostics', async () => {
  for (const [stop, code] of [[13, 'PROVIDER_ERROR'], [11, 'CONTENT_FILTER']] as const) {
    const adapter = new DevinAdapter(credentials, fetchFixture(() => Buffer.concat([connectFrame(message(field(5, stop), field(7, message(field(3, 4))))), trailer])), () => undefined);
    const chunks: StreamChunk[] = [];
    await assert.rejects(async () => { for await (const c of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages: [] })) chunks.push(c); }, error => {
      assert.ok(error instanceof Error && 'code' in error && error.code === code);
      assert.match(error.message, new RegExp(`finish=${stop}`));
      return true;
    });
    assert.equal(chunks.find(c => c.type === 'usage')?.usage.outputTokens, 4);
  }
});

test('cancellation after an empty stream prevents a retry', async () => {
  const controller = new AbortController(); let calls = 0;
  const adapter = new DevinAdapter(credentials, fetchFixture(() => { calls++; controller.abort(new Error('test cancelled')); return Buffer.concat([connectFrame(message(field(5, 2))), trailer]); }), () => undefined);
  await assert.rejects(async () => { for await (const _ of adapter.stream({ provider: 'devin', model: 'claude-fixture', messages: [], signal: controller.signal })) {} }, /test cancelled/);
  assert.equal(calls, 1);
});

test('counts one Devin chat dispatch and no dispatch when the chat lease rejects locally', async () => {
  let lower = 0, deny = false;
  const records: DispatchReceipt[] = [];
  const tracker = createDispatchTracker(receipt => records.push(receipt), () => 1000);
  const fixture = fetchFixture(() => {
    lower++;
    return Buffer.concat([connectFrame(message(field(3, 'response'), field(5, 2))), trailer]);
  });
  const adapter = new DevinAdapter(credentials, fixture, () => undefined, (_purpose, _model, dispatch) => async (input, init) => {
    if (dispatch) {
      if (deny) throw new Error('retired fixture lease');
      dispatch();
    }
    return fixture(input, init);
  });
  const drain = async () => {
    const request: GenerateOptions = { provider: 'devin', model: 'claude-fixture', messages: [], sessionId: SessionId('fixture'),
      reportDispatch: event => tracker.report(request, event) };
    const attempt = tracker.start(request)!;
    try {
      for await (const _chunk of adapter.stream(request)) { /* drain */ }
      attempt.finish('success');
    } catch (error) { attempt.finish('error'); throw error; }
  };
  await drain();
  assert.equal(lower, 1);
  assert.equal(records.filter(row => row.phase === 'dispatch').length, 1);
  deny = true;
  await assert.rejects(drain(), /retired fixture lease/);
  assert.equal(lower, 1);
  assert.equal(records.filter(row => row.phase === 'dispatch').length, 1);
  const terminal = records.filter(row => row.phase === 'terminal');
  assert.deepEqual(terminal.map(row => [row.outcome, row.dispatched]), [['success', true], ['error', false]]);
  assert.ok(records.every(row => row.actual === undefined));
});
