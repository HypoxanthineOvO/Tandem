import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { appendPluginRecord, Session, SessionId } from '@deepseek-ai/dsh-session';
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { createSessionWorkRules, registerSessionExpertGuide, retireLegacyGuides, workingRulesSummaryMessage, EXPERT_GUIDE_EVENT } from '../src/session-expert-guide.js';
import { projectWorkRules } from '../src/work-rule-projection.js';

const point = { turn: 2, step: 1 };
const sample = (settingsRevision = 'settings-1', text = 'Role: reviewer-doc') => ({ text, revision: {
  settingsRevision, directoryRevision: 'directory-1', roleManualRevision: 'manual-1', capabilityRevision: 'capabilities-1',
} });
const rendered = (session: Session) => session.deriveMessages().flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []));
const notices = (session: Session) => session.ownEvents().flatMap(event => event.type === 'user/message' && event.data.source.kind === 'vsp-work-rules-notice' ? [event.data] : []);
function admit(session: Session, messages: ReturnType<ReturnType<typeof createSessionWorkRules>>) {
  for (const message of messages) session.append('user/message', message, { surfaceOp: 'append' });
}

test('legacy-guides-superseded: historical guide sources are retired without rewriting user quotations or the original prefix', () => {
  const session = Session.create(SessionId('existing-session'));
  const marked = '[VSP expert routing]\nold backend ban\n[/VSP expert routing]';
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage(`Keep prefix.\n${marked}\nKeep suffix.`) }, { surfaceOp: 'append' });
  appendPluginRecord(session, EXPERT_GUIDE_EVENT, { version: 1, sessionId: session.id, text: marked });
  for (const guide of ['old guide from initial save', 'second old guide from later save']) {
    session.append('user/message', createUserMessage({ source: { kind: 'vsp-expert-guide', sessionId: session.id, text: guide }, content: [{ type: 'text', text: guide }] }), { surfaceOp: 'append' });
  }
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `My user quotation:\n${marked}` }] }), { surfaceOp: 'append' });
  const prior = session.snapshotEvents();
  const inFlight = session.deriveMessages();
  assert.equal(retireLegacyGuides(session, point), true);
  admit(session, createSessionWorkRules()(session, sample(), point));
  assert.deepEqual(rendered(session), [
    'Keep prefix.\nKeep suffix.', `My user quotation:\n${marked}`,
    '〔系统｜工作规则｜通知〕\n', '工作规则已更新。请按当前规则和本会话提供的工具行事。',
    rendered(session).at(-1)!,
  ]);
  assert.deepEqual(notices(session)[0]?.attributionV1, {
    senderKind: 'system', displayName: '工作规则', relation: 'system', category: 'notice', recipientSessionId: session.id,
  });
  assert.match(rendered(session).at(-1)!, /^当前工作规则（[a-f0-9]{16}）\nRole: reviewer-doc$/u);
  assert.deepEqual(session.snapshotEvents().slice(0, prior.length), prior);
  assert.deepEqual(Session.create(session.id, structuredClone(prior)).deriveMessages(), inFlight);
  assert.deepEqual(Session.create(session.id, structuredClone(session.snapshotEvents())).deriveMessages(), session.deriveMessages());
  assert.equal(retireLegacyGuides(session, point), false);
  assert.deepEqual(inFlight.flatMap(message => workingRulesSummaryMessage(message) ?? []), [session.deriveMessages()[0], inFlight.at(-1)].map((message, index) => index === 0 ? { ...message, id: inFlight[0]!.id } : message));
});

test('route-only-edit-visible-once: unchanged rules still follow the full revision and notices survive restart', () => {
  const fresh = Session.create(SessionId('route-only'));
  const read = createSessionWorkRules();
  admit(fresh, read(fresh, sample(), point));
  const requestA = fresh.deriveMessages();
  assert.deepEqual(read(fresh, undefined, point), []);
  assert.deepEqual(fresh.deriveMessages(), requestA);
  assert.deepEqual(read(fresh, sample(), point), []);
  admit(fresh, read(fresh, sample('settings-2'), point));
  assert.equal(notices(fresh).length, 1);
  assert.deepEqual(fresh.deriveMessages().flatMap(({source}) => source.kind === 'vsp-work-rules' ? [source.revision.settingsRevision] : []), ['settings-2']);
  assert.equal(requestA.length, 1, 'no mutation of an already captured request');
  const copy = Session.create(fresh.id, structuredClone(fresh.snapshotEvents()));
  const restore = createSessionWorkRules();
  assert.deepEqual(restore(copy, sample('settings-2'), point), []);
  admit(copy, restore(copy, sample(), point));
  assert.equal(notices(copy).length, 1, 'a previously used revision is not announced again');
  assert.equal(copy.deriveMessages().filter(message => message.source.kind === 'vsp-work-rules').length, 1);
});

test('revision follows route-only changes without exposing the configured route or model', () => {
  const owner = { session: Session.create(SessionId('rules-sample')) };
  const tools = ['delegate', 'list_subagent_models'].map(name => ({ name, description: '', parameters: {} }));
  const v = (effort: string) => projectWorkRules(owner, tools, {
    settings: { route: { provider: 'private-route', model: 'private-model', effort } },
    directory: { provider: 'private-route', model: 'private-model' }, roles: ['executor', 'reviewer'], manualDir: '/not/a/role-manual/fixture',
  });
  const a = v('high'), b = v('medium');
  assert.equal(a.text, b.text);
  assert.notEqual(a.revision.settingsRevision, b.revision.settingsRevision);
  assert.equal(a.revision.directoryRevision, b.revision.directoryRevision);
  assert.match(b.text, /可用 delegate.*list_subagent_models/su);
  assert.doesNotMatch(b.text, /private-route|private-model|high|medium/u);
});

const require = createRequire(new URL('../package.json', import.meta.url));
const load = (name: string) => import(require.resolve(name));
const { Context } = await import(createRequire(require.resolve('@deepseek-ai/dsh-tools')).resolve('@deepseek-ai/cordis'));
test('read-only assembly never adopts working rules until request admission', async () => {
  const ctx = new Context();
  try {
    const projection = await load('@deepseek-ai/dsh-session-projection'); await ctx.plugin(projection.default ?? projection);
    const prompt = await load('@deepseek-ai/dsh-system-prompt'); await ctx.plugin(prompt.default ?? prompt);
    ctx.systemPrompt.section({ name: 'vsp:expert-routing', order: 850, text: 'disabled legacy section' });
    const session = Session.create(SessionId('assemble-a'));
    const agent = { id: session.id, session, ctx };
    let revision = 'settings-1';
    registerSessionExpertGuide(ctx, () => sample(revision));
    const assembly = await ctx.systemPrompt.assemble({ agent });
    assert.equal(assembly.sections.some((section: { name: string }) => section.name === 'vsp:expert-routing'), false);
    assert.equal(session.snapshotEvents().length, 0);
    const boundary = () => ctx.waterfall('agent/request-context', { agent, turn: 1, step: 1, tools: [] }, () => []);
    const first = boundary();
    admit(session, first);
    const inFlight = session.deriveMessages();
    revision = 'settings-2';
    const next = boundary();
    admit(session, next);
    assert.equal(next[0].source.kind, 'vsp-work-rules-notice');
    assert.equal(next[1].source.revision.settingsRevision, 'settings-2');
    assert.equal(inFlight[0]?.source.kind === 'vsp-work-rules' && inFlight[0].source.revision.settingsRevision, 'settings-1');
    assert.deepEqual(boundary(), []);
  } finally { await ctx.fiber.dispose(); }
});
