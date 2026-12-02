/** Exercise the built Loader composition in a plain Node process. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { boot } from '@deepseek-ai/dsh-app-boot';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { pluginRecordOf, SessionId } from '@deepseek-ai/dsh-session';

test('Loader honors pi-ai Retry-After within the VSP budget and persists the switch beyond it', async t => {
  const root = process.argv[2];
  assert.ok(root, 'fixture needs an isolated root');
  const received = [];
  let firstErrorSentAt = 0;
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://loopback').pathname;
    received.push({ path, at: performance.now() });
    request.resume();
    if (path === '/primary/v1/messages' && received.length <= 2) {
      response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': received.length === 1 ? '1' : '9' });
      if (received.length === 1) firstErrorSentAt = performance.now();
      response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Please retry later.' } }));
      return;
    }
    if (path !== '/backup/v1/messages') { response.writeHead(400).end('{}'); return; }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frames = [
      { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', content: [], model: 'backup-model', usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Recovered' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    response.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
  });
  let ctx;
  t.after(async () => {
    try { await ctx?.fiber.dispose(); } finally {
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const modules = {
    llm: 'llm/llm', session: 'core/session', agent: 'core/agent', 'agent-loop': 'core/agent-loop',
    'system-prompt': 'core/system-prompt', tools: 'core/tools', 'tool-registry-native': 'core/tool-registry-native',
    'session-projection': 'session/session-projection', 'session-query': 'session-query/session-query',
    'session-persistence-jsonl': 'session/session-persistence-jsonl', 'credentials-local': 'credentials/credentials-local',
    authorization: 'credentials/authorization', 'llm-pi-ai': 'llm/llm-pi-ai',
  };
  const path = name => new URL(`../../../../packages/${modules[name]}/lib/index.js`, import.meta.url).href;
  const credentialsPath = join(root, 'fixture-credentials.yaml');
  await writeFile(credentialsPath, 'version: 1\nrefs:\n  FIXTURE_RETRY_KEY: FAKE-KEY-RETRY\n', { mode: 0o600 });
  const provider = 'retry-primary', model = 'primary-model', backup = { provider: 'retry-backup', model: 'backup-model' };
  const route = (endpoint, id) => ({
    api: 'anthropic-messages', apiKeyEnv: 'FIXTURE_RETRY_KEY', baseURL: url + endpoint, models: [{ id }],
  });
  const configPath = join(root, 'cordis.yml');
  await writeFile(configPath, JSON.stringify([
    { name: path('llm') },
    { name: path('session') },
    { name: path('agent') },
    { name: path('agent-loop') },
    { name: path('system-prompt') },
    { name: path('tools') },
    { name: path('tool-registry-native') },
    { name: path('session-projection') },
    { name: path('session-query') },
    { name: path('session-persistence-jsonl'), config: { root: join(root, 'sessions'), compression: 'none' } },
    { name: path('credentials-local'), config: { path: credentialsPath } },
    { name: path('authorization') },
    { name: path('llm-pi-ai'), config: { providers: { [provider]: route('/primary', model), [backup.provider]: route('/backup', backup.model) } } },
    { name: new URL('../../lib/index.js', import.meta.url).href, config: {
      roleManualDir: join(root, 'roles'), agentTrigger: false, legacyDelegateExpert: false,
      cpaCapacity: { snapshotPath: join(root, 'no-capacity'), inventoryPath: join(root, 'no-inventory') },
      fallbackPolicy: { other: [backup], cpaFailover: 'never', retry: { maxRetries: 4, maxElapsedMs: 8_000, baseDelayMs: 10, maxDelayMs: 10, fallbackOnTransient: true } },
    } },
  ]));
  ctx = await boot('vsp-retry-after-regression', configPath);
  const id = SessionId('vsp-retry-after');
  const { agent } = await ctx.agents.create({ sessionId: id, meta: { cwd: root }, agentOptions: { provider, model } });
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Recover from the upstream cooldown.' }], source: { kind: 'user' } }));
  await agent.whenIdle();
  assert.ok(await ctx.sessions.flush(agent.session));
  await using reader = await ctx.sessionPersistence.open(id, 'read');
  const { events } = await reader.read();
  const retries = events.filter(row => row.type === 'llm/retry');
  assert.equal(retries.length, 2, JSON.stringify({ received, turn: events.findLast(row => row.type === 'turn/end'), attempts: events.filter(row => row.type === 'assistant/attempt') }));
  assert.deepEqual(retries.map(row => [row.data.policyKey, row.data.delayMs, row.data.failure.providerRetryAfterMs]), [
    ['vsp-provider-fallback', 1000, 1000], ['vsp-provider-fallback', 0, 9000],
  ]);
  assert.deepEqual(received.map(row => row.path), ['/primary/v1/messages', '/primary/v1/messages', '/backup/v1/messages']);
  const cooldownMs = received[1].at - firstErrorSentAt;
  assert.ok(cooldownMs >= 1000, `primary retried after only ${cooldownMs} ms`);
  t.diagnostic(`measured primary cooldown: ${cooldownMs.toFixed(1)} ms`);
  const dispatches = events.map(pluginRecordOf).flatMap(record => {
    if (record?.type !== 'plugin:vsp/request-execution') return [];
    const data = record.data;
    assert.ok(data && typeof data === 'object' && 'phase' in data);
    if (data.phase !== 'dispatch') return [];
    assert.ok('route' in data && 'attemptId' in data && typeof data.attemptId === 'string');
    return [{ route: data.route, attemptId: data.attemptId }];
  });
  assert.deepEqual(dispatches.map(row => row.route), [{ provider, model }, { provider, model }, backup]);
  assert.equal(new Set(dispatches.map(row => row.attemptId)).size, 3);
  assert.equal(events.findLast(row => row.type === 'turn/end')?.data.reason.kind, 'completed');
  assert.deepEqual(events.findLast(row => row.type === 'assistant/message')?.data.message.content, [{ type: 'text', text: 'Recovered' }]);
});
