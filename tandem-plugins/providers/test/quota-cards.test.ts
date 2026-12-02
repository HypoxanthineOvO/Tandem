import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot } from '@deepseek-ai/dsh-app-boot';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { appendFallbackNotice } from '../src/fallback-notice.js';
import { displayAccounts } from '../src/accounts.js';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Context } from '@deepseek-ai/cordis';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import { createQuotaPreferencesController, parseQuotaPreferences, quotaCard, quotaNotice, quotaToolCards, relevantQuota, type QuotaCard } from '../src/quota-cards.js';
import { previousQuotaNotices, registerQuotaNotices, selectedQuotaRoute, QUOTA_SOURCE } from '../src/quota-notices.js';

const card = (extra: Partial<QuotaCard> = {}): QuotaCard => ({ id: 'cpa4', provider: 'claude-cpa', routeAccount: 'cpa4', name: 'Opus 工作卡', threshold: 10, hidden: false, checkedAt: 1, windows: [{ label: 'weekly', remainingPercent: 9, resetsAt: 1000 }], ...extra });
test('quota preferences validate values, persist with Settings CAS and preserve unrelated fields', async () => {
  let revision = 1; const value = { unrelated: 'keep', quotaCards: {} as unknown };
  const controller = createQuotaPreferencesController({ describe: () => [{ ns: 'vsp-providers', revision, value }], async mutate(_ns, ops, expected) { assert.equal(expected, revision); value.quotaCards = ops[0].value; revision++; } });
  assert.deepEqual(controller.read(), { revision: 1, preferences: {} });
  const saved = await controller.save({ revision: 1, preferences: { cpa4: { name: '工作卡', threshold: 10, hidden: true } } });
  assert.equal(saved.preferences.cpa4.name, '工作卡'); assert.equal(value.unrelated, 'keep');
  await assert.rejects(controller.save({ revision: 1, preferences: {} }), /quotaCardsConflict/);
  for (const value of [{ cpa4: { threshold: -1 } }, { cpa4: { threshold: NaN } }, { cpa4: { threshold: 10, credential: 'no' } }]) assert.throws(() => parseQuotaPreferences(value), /quotaCardsInvalid/);
});
test('safe quota projection and model tool never return upstream details or credentials', () => {
  const projected = quotaCard({ id: 'cpa4', provider: 'claude-cpa', label: 'Opus' }, {}, { state: 'ready', checkedAt: 1, detail: 'private upstream credential-path', windows: [{ label: 'weekly', usedPercent: 91, resetsAt: 1000 }] });
  const json = JSON.stringify(quotaToolCards([projected]));
  assert.match(json, /Opus/); assert.match(json, /threshold/); assert.doesNotMatch(json, /cpa4|claude-cpa|credential|private|provider|detail/);
  assert.deepEqual(quotaToolCards([card({ hidden: true })]), []);
  assert.equal(quotaToolCards([card({ stale: true })])[0].usage, null);
  assert.doesNotMatch(JSON.stringify(quotaToolCards([card()])), /routeAccount|cpa4/);
  assert.equal(quotaNotice(projected, 1), undefined, 'no saved rule means no automatic reminder');
});
test('remaining must be strictly below threshold; stale, hidden, expired and unknown quota never alert', () => {
  assert.ok(quotaNotice(card(), 1));
  for (const value of [card({ threshold: 9 }), card({ stale: true }), card({ hidden: true }), card({ windows: [] })]) assert.equal(quotaNotice(value, 1), undefined);
  assert.equal(quotaNotice(card(), 1000), undefined);
  assert.notEqual(quotaNotice(card(), 1)?.key.cycle, quotaNotice(card({ windows: [{ label: 'weekly', remainingPercent: 9, resetsAt: 2000 }] }), 1)?.key.cycle);
});
test('only the account actually used by a session is relevant', () => {
  assert.equal(relevantQuota(card(), { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' }), true);
  assert.equal(relevantQuota(card({ routeAccount: undefined }), { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' }), false);
  assert.equal(relevantQuota(card({ routeAccount: undefined }), { provider: 'anthropic', model: 'claude-opus-5-5' }), false);
  assert.equal(relevantQuota({ id: 'cpa-fourth', provider: 'claude-cpa', binding: { routeAccount: 'cpa4' } }, { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' }), true);
  assert.equal(relevantQuota(card(), { provider: 'anthropic', model: 'cpa3/claude-opus-5-5' }), false);
  assert.equal(relevantQuota(card(), { provider: 'anthropic', model: 'claude-opus-5-5' }), false);
  assert.equal(relevantQuota(card({ id: 'deepseek', provider: 'deepseek' }), { provider: 'deepseek-official', model: 'deepseek-flash' }), true);
  assert.equal(relevantQuota(card({ id: 'openai-codex', provider: 'openai-codex' }), { provider: 'openai-codex', model: 'gpt-6.1-sol' }), true);
});

test('pre-step appends one native notice per card and period, replay and fork use own-message receipts only', async () => {
  const ctx = new Context();
  // Capture the public waterfall callbacks while retaining real Cordis effect ownership.
  const listeners = new Map<string, (...args: any[]) => any>(); // Native event payloads are exercised below; the capture handles several different event signatures.
  const originalOn = ctx.on.bind(ctx);
  ctx.on = ((name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener); return originalOn(name as never, listener as never); }) as typeof ctx.on;
  let resetAt = Date.parse('2100-01-01T00:00:00Z');
  const cached = () => [card({ windows: [{ label: 'weekly', remainingPercent: 9, resetsAt: resetAt }] })];
  let background = 0;
  registerQuotaNotices(ctx, async () => { throw new Error('admission must not refresh usage'); }, cached, (_route, skipped) => { if (!skipped.has('cpa4')) background++; return new Promise<void>(() => {}); });
  const own: { type: string; data: unknown }[] = [{ type: 'request/header', data: { header: { config: { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' } } } }];
  const session = { id: SessionId('signed-quota-notice'), ownEvents: () => own };
  const invoke = async (step = 1, current = session, messages: UserMessage[] = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] })]) => listeners.get('agent/pre-step')!({ agent: { session: current }, step, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }));
  assert.equal((await invoke(2)).messages.length, 1);
  assert.equal((await invoke(1, session, [])).messages.length, 0, 'no input never creates a turn');
  const first = await invoke(); assert.equal(first.messages.length, 2); const message = first.messages.at(-1); assert.equal(message.source.kind, QUOTA_SOURCE);
  assert.deepEqual({ role: message.role, content: message.content.slice(1), source: message.source }, JSON.parse(readFileSync(new URL('./expected/quota-notice.json', import.meta.url), 'utf8')));
  own.push({ type: 'user/message', data: message });
  const refreshes = background;
  assert.equal((await invoke()).messages.length, 1, 'same session and period are not reminded again');
  assert.equal(background, refreshes, 'already-reminded period does not refresh');
  resetAt += 50000;
  assert.equal((await invoke()).messages.length, 1, 'an unexpired period receipt survives reset timestamp drift');
  assert.equal(previousQuotaNotices(session).size, 1);
  const fork = { id: SessionId('signed-quota-fork'), ownEvents: () => own.slice(0, 1) };
  assert.equal((await invoke(1, fork)).messages.length, 2, 'fork does not inherit the parent reminder receipt');
  assert.deepEqual(selectedQuotaRoute(session), { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' });
  const persisted = Session.create(session.id);
  persisted.append('user/message', message, { surfaceOp: 'append' });
  const requested = { provider: 'fixture-wire', model: 'initial' }, actual = { provider: 'fixture-wire', model: 'backup' };
  assert.equal(appendFallbackNotice(persisted, { version: 1, sessionId: session.id, requested, actual, previous: requested,
    reasonCode: 'QUOTA_EXHAUSTED', kind: 'model-fallback', at: 1, turn: 1, step: 1, attempt: 1 }), true);
  const reopened = Session.create(session.id, persisted.snapshotEvents());
  const signed = reopened.deriveMessages().filter(input => input.role === 'user');
  assert.deepEqual(signed.map(input => [input.source.kind, input.attributionV1?.senderKind, input.attributionV1?.recipientSessionId]),
    [[QUOTA_SOURCE, 'system', session.id], ['vsp-fallback', 'system', session.id]]);
  const headings = ['〔系统｜额度监测｜通知〕', '〔系统｜来源调度｜通知〕'];
  assert.deepEqual(signed.map(input => input.content[0]), headings.map(text => ({ type: 'text', text: text + '\n' })));
  await assertNoticeWire(signed, headings);
  await ctx.fiber.dispose();
});

test('CPA route-account binding is explicit, preserved and validated without credential reads', () => {
  const accounts = displayAccounts([{ id: 'cpa-fourth', provider: 'claude-cpa', routeAccount: 'cpa4' }]);
  assert.equal(accounts.find(account => account.id === 'cpa-fourth')?.binding?.routeAccount, 'cpa4');
  assert.equal(displayAccounts([{ id: 'work', provider: 'claude-cpa', routeAccount: 'cpa42' }])[0]?.binding?.routeAccount, 'cpa42');
  assert.throws(() => displayAccounts([JSON.parse('{"id":"work","provider":"claude-cpa","routeAccount":"cpa0"}')]), /Invalid CPA route account/);
});


async function assertNoticeWire(messages: UserMessage[], headings: string[]) {
  const root = await mkdtemp(join(tmpdir(), 'vsp-notice-wire-'));
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"mock exit"}}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const file = join(root, 'cordis.yml');
  const module = (path: string) => new URL(`../../../${path}`, import.meta.url).href;
  let host: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    await writeFile(file, JSON.stringify([
      { id: 'llm', name: module('packages/llm/llm/lib/index.js') },
      { id: 'llm-pi-ai', name: module('packages/llm/llm-pi-ai/lib/index.js'), config: { providers: {
        'fixture-wire': { api: 'openai-completions', apiKeyEnv: 'R5_WIRE_SYNTHETIC', baseURL: `http://127.0.0.1:${address.port}/v1`, models: [{ id: 'backup' }] },
      } } },
    ]));
    host = await boot('r5-notice-wire', file, undefined, ctx => { ctx.provide('credentials', { resolve: async (ref: string) => ref === 'R5_WIRE_SYNTHETIC' ? { value: 'synthetic' } : undefined } as never); });
    for await (const _ of host.llm.stream({ provider: 'fixture-wire', model: 'backup', messages })) {}
    assert.equal(requests.length, 1);
    const wire = JSON.parse(requests[0]!) as { messages: unknown[] };
    const users = wire.messages.filter(row => !!row && typeof row === 'object' && 'role' in row && row.role === 'user');
    const text = JSON.stringify(users);
    for (const heading of headings) assert.ok(text.includes(heading));
    assert.ok(text.includes('备用接手'));
    console.log('R5 signed wire', JSON.stringify({ role: 'user', headers: headings, recipient: 'signed-quota-notice', posts: requests.length }));
  } finally {
    await host?.fiber.dispose();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rm(root, { recursive: true, force: true });
  }
}
