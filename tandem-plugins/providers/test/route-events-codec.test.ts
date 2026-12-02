import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { KNOWN_SESSION_EVENT_TYPES, Session, SessionId } from '@deepseek-ai/dsh-session';
import { releasedV4SessionFormatCodec, restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4';
import { createRouteEventJournal } from '../src/route-events.js';

test('native codec accepts provider-scoped retry chains after writer reload and provider return', async () => {
  const id = SessionId('retry-provider-codec');
  const session = Session.create(id, [], { version: 4, id, createdAt: 0, isSeeded: false, delegationDepth: 0 });
  const store = { flush: async () => true };
  let journal = createRouteEventJournal(store);
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  const send = async (provider: string, totalRetry: number) => {
    session.append('request/header', { header: { config: { provider, model: 'test-model' } }, reason: 'initial' });
    await journal.onRetry({ sessionId: id, turn: 1, step: 1, provider, retry: totalRetry, maxRetries: 22,
      reasonCode: 'NETWORK_UNAVAILABLE', failure: { code: 'TRANSPORT', message: 'fetch failed' } }, { session });
  };
  await send('openai-codex', 1);
  journal = createRouteEventJournal(store);
  await send('openai-codex', 2);
  await send('kimi-coding', 3);
  journal = createRouteEventJournal(store);
  await send('openai-codex', 4);
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  const rows = session.snapshotEvents();
  const retries = rows.filter(row => row.type === 'llm/retry');
  assert.deepEqual(retries.map(row => row.data.retry), [1, 2, 1, 3]);
  assert.equal(retries[0]!.data.retryId, retries[1]!.data.retryId);
  assert.equal(retries[0]!.data.retryId, retries[3]!.data.retryId);
  assert.notEqual(retries[0]!.data.retryId, retries[2]!.data.retryId);
  const physicalHeader = releasedV4SessionFormatCodec.encodeHeader(JSON.parse(JSON.stringify(session.header)), 0);
  const decoder = releasedV4SessionFormatCodec.createDecoder(physicalHeader, 'strict');
  const decoded: unknown[] = [];
  for (const row of rows) {
    decoder.decodeRow(releasedV4SessionFormatCodec.encodeEvent(JSON.parse(JSON.stringify(row))), {
      emitEvent: event => { decoded.push(event); },
      emitRun: () => { throw new Error('Unexpected packed source run'); },
    });
  }
  const artifact = { header: decoder.header, inheritedEventCount: 0, events: JSON.parse(JSON.stringify(decoded)) };
  assert.doesNotThrow(() => restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES));
  const firstKimiSeq = retries[2]!.seq;
  const broken = structuredClone(artifact);
  broken.events[firstKimiSeq].data.retry = 3;
  broken.events[firstKimiSeq + 1].data.retry = 3;
  assert.throws(() => restoreReleasedV4Artifact(broken, KNOWN_SESSION_EVENT_TYPES), /policy attempt sequence/);
  const reusedId = structuredClone(artifact);
  reusedId.events[firstKimiSeq].data.retryId = retries[0]!.data.retryId;
  reusedId.events[firstKimiSeq + 1].data.retryId = retries[0]!.data.retryId;
  assert.throws(() => restoreReleasedV4Artifact(reusedId, KNOWN_SESSION_EVENT_TYPES), /one retryId per policy chain/);
});

test('Loader honors pi-ai Retry-After within the VSP budget and persists the switch beyond it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-retry-after-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL('./fixtures/retry-after.mjs', import.meta.url));
  // Keep the built Loader and all its peers in the same module graph, without tsx aliases.
  const { stdout } = await promisify(execFile)(process.execPath, [fixture, root], {
    cwd: root,
    timeout: 45_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: root, USERPROFILE: root, DSH_HOME: root,
      XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root,
    },
  });
  t.diagnostic(stdout.trim());
});
