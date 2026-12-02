import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRouteEvent, sanitizeFailure } from '../src/route-events-contract.js';
import { createRouteEventWriter, createRouteEventJournal } from '../src/route-events.js';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
test('redaction covers quoted JSON/object keys, quoted/escaped values, headers, bearer/basic and sk/JWT credentials', () => {
  const cases = [
    [JSON.stringify({ api_key: 'jsonApiSecret', token: 'jsonTokenSecret', password: 'quoted password secret', accessToken: 'accessSecret', refresh_token: 'refreshSecret', authorization: 'Bearer jsonAuthSecret' }), ['jsonApiSecret', 'jsonTokenSecret', 'quoted password secret', 'accessSecret', 'refreshSecret', 'jsonAuthSecret']],
    ["{'api_key':'singleKeySecret','client_secret':'singleClientSecret','password':'single password secret'}", ['singleKeySecret', 'singleClientSecret', 'single password secret']],
    [JSON.stringify({ password: 'escaped "quoted" password value', token: 'escaped\\tokenValue' }), ['password value', 'tokenValue']],
    ['Authorization: Bearer headerAuthSecret\nX-API-Key: headerApiSecret\nProxy-Authorization: Basic dXNlcjpwYXNz', ['headerAuthSecret', 'headerApiSecret', 'dXNlcjpwYXNz']],
    ['sk-shortSecret eyJsecret.payload.signature token=plainSecret https://alice:passSecret@example.test/path?key=querySecret', ['shortSecret', 'eyJsecret', 'plainSecret', 'passSecret', 'querySecret']],
    [JSON.stringify([{ type: 'text', text: 'native error {"token":"nested-secret-value"}' }]), ['nested-secret-value']],
    [JSON.stringify([{ type: 'text', text: 'native error ' + JSON.stringify({ password: 'nested "quoted" secret suffix', api_key: 'secondNestedSecret' }) }]), ['secret suffix', 'secondNestedSecret']],
  ] as const;
  for (const [message, secrets] of cases) {
    const safe = sanitizeFailure({ code: 'TRANSPORT', message: `temporary failure: ${message}` });
    assert.equal(safe.code, 'TRANSPORT'); assert.match(safe.message!, /temporary failure/); assert.match(safe.message!, /\[redacted\]/);
    for (const secret of secrets) assert.ok(!safe.message!.includes(secret), `leaked ${secret}: ${safe.message}`);
  }
});
test('all exact ancestor mirrors receive only independently sanitized receipt diagnostics and hints', async () => {
  const root = { id: 'root', header: {} } as Session;
  const parent = { id: 'parent', header: { origin: 'subagent', parentSession: 'root' } } as Session;
  const child = { id: 'child', header: { origin: 'subagent', parentSession: 'parent' } } as Session;
  const message = JSON.stringify({ api_key: 'ancestorSecret', token: 'tokenSecret', password: 'passwordSecret', paths: ['/home/user/private.ts', String.raw`C:\Users\user\internal.ts`, String.raw`\\demo\secret\private.cjs`, 'file:///home/user/loader.ts'], stack: 'at loader (internal.ts:2:1)' });
  const events: { id: string; serialized: string }[] = [];
  const writer = createRouteEventWriter({ get: id => [root, parent].find(session => session.id === id), flush: async () => true }, (session, receipt) => { events.push({ id: session.id, serialized: JSON.stringify(receipt) }); });
  const route = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
  await writer({ version: 1, sessionId: 'child', requested: route, previous: route, actual: { provider: 'kimi-coding', model: 'k3.1-pro' }, reasonCode: 'NETWORK_UNAVAILABLE', kind: 'model-fallback', at: 1, turn: 1, step: 1, attempt: 1, failure: { code: 'TRANSPORT', message }, hint: message }, { session: child });
  assert.deepEqual(events.map(event => event.id), ['child', 'parent', 'root']);
  assert.equal(parseRouteEvent({ ...JSON.parse(events[0]!.serialized), hint: message, failure: { code: 'opaqueSecretValue', message } })?.failure?.message, 'The operation failed. Check the host diagnostics before retrying.');
  assert.deepEqual(parseRouteEvent(JSON.parse(events[0]!.serialized)), JSON.parse(events[0]!.serialized));
  for (const event of events) for (const secret of ['ancestorSecret', 'tokenSecret', 'passwordSecret', 'private.ts', 'internal.ts', 'private.cjs', 'loader.ts']) assert.ok(!event.serialized.includes(secret));
});
test('native retry journal independently redacts raw JSON/header failure text at persistence', async () => {
  const session = Session.create(SessionId('retry-secrets'));
  const journal = createRouteEventJournal({ flush: async () => true });
  await journal.onRetry({ sessionId: session.id, turn: 1, step: 1, retry: 1, maxRetries: 3, provider: 'anthropic', reasonCode: 'NETWORK_UNAVAILABLE', kind: 'retry', failure: { code: 'TRANSPORT', message: '{"api_key":"journalSecret"} Authorization: Bearer bearerSecret' } }, { session });
  const serialized = JSON.stringify(session.snapshotEvents()); assert.ok(!serialized.includes('journalSecret')); assert.ok(!serialized.includes('bearerSecret')); assert.ok(serialized.includes('NETWORK_UNAVAILABLE'));
});
