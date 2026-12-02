import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { stringify } from 'yaml'
import { admission, position } from '../src/authority.ts'
import { parseTask, TaskFiles, restoreTask, taskCard, type TaskFields } from '../src/task-files.ts'
import { summarizeChildWaits, inferState, foldNode, ownTokens } from '../src/snapshot.ts'
import { classifyInspection, foldInspection, type InspectionEvidence } from '../src/inspection-fold.ts'
import { Inspector, type InspectionSink, type InspectionRecord } from '../src/inspection.ts'
import { mapQuestions, parentQuestionFromLogs, foregroundQuestionWait, taskOutcomeFromLogs } from '../src/questions.ts'
import type { ObservedEvent } from '../src/util.ts'
const limits = { executorQuietMs: 900000, managerQuietMs: 1800000, streamSilentMs: 600000, retryContinuousMs: 1800000, recoveringMs: 100 }
const evidence = (extra: Partial<InspectionEvidence> = {}): InspectionEvidence => ({ lastActivity: 0, lastAction: '读 run.ts', responsible: true, terminal: false, ...extra })
const event = (type: string, time: number, data: unknown = {}): ObservedEvent => ({ type, time, data })
for (const kind of ['main','manager','worker'] as const) test(`admission: ${kind} has durable tree permissions`, () => {
  assert.equal(admission(kind, 'manager', 1, 4).allow, kind === 'main')
  assert.equal(admission(kind, 'subagent', 2, 4).allow, kind !== 'worker')
  assert.equal(admission(kind, 'subagent', 3, 4).allow, false)
})
test('position distinguishes ordinary fork lineage from subagent creation', () => {
  assert.equal(position({ agentPreset: 'manager' }), 'main')
  assert.equal(position({ parentSession: SessionId('root'), agentPreset: 'standard' }), 'main')
  assert.equal(position({ parentSession: SessionId('root'), agentPreset: 'manager' }), 'main')
  assert.equal(position({ origin: 'subagent', parentSession: SessionId('root'), agentPreset: 'manager' }), 'manager')
  assert.equal(position({ origin: 'subagent', agentPreset: 'subagent-readonly' }), 'worker')
})
const fields: TaskFields = { schemaVersion: 1, rootSessionId: 'root', sessionId: 'manager', revision: 0, status: 'in_progress', goal: '目标', acceptance: ['验收'], subtasks: [{ id: 'a', title: '一', status: 'completed', dependsOn: [] }, { id: 'b', title: '二', status: 'pending', dependsOn: ['a'] }], artifacts: [{ label: '结果', path: '/tmp/result' }], next: '继续' }
const markdown = (f: TaskFields) => '---\n' + stringify(f) + '---\n\n## 关键决定\n'
test('task parser validates identity, YAML duplicates and cyclic dependencies', () => {
  assert.deepEqual(parseTask(markdown(fields), 'root','manager'), fields)
  assert.throws(() => parseTask(markdown(fields), 'foreign','manager'))
  assert.throws(() => parseTask('---\nschemaVersion: 1\nschemaVersion: 1\n---\n', 'root','manager'))
  assert.throws(() => parseTask(markdown({ ...fields, subtasks: fields.subtasks.map(s => s.id === 'a' ? { ...s, dependsOn: ['b'] } : s) }), 'root','manager'))
})
test('task parser accepts subtasks without title or dependsOn (as written by real Managers)', () => {
  const written = '---\nschemaVersion: 1\nrootSessionId: root\nsessionId: manager\nrevision: 3\nstatus: completed\ngoal: g\nacceptance: []\nsubtasks:\n  - id: read-1\n    childId: c1\n    status: completed\n    dependsOn: []\n  - id: read-2\n    status: pending\nartifacts: []\nnext: done\n---\n'
  const parsed = parseTask(written, 'root', 'manager')
  assert.deepEqual(parsed.subtasks, [
    { id: 'read-1', title: 'read-1', childId: 'c1', status: 'completed', dependsOn: [] },
    { id: 'read-2', title: 'read-2', status: 'pending', dependsOn: [] },
  ])
  assert.throws(() => parseTask(written.replace('status: pending', 'status: nope'), 'root', 'manager'), {
    reasonCode: 'invalid-subtask',
    fieldPath: 'subtasks[1].status',
    allowedValues: ['pending', 'in_progress', 'blocked', 'completed', 'failed'],
  })
})
test('task file emits initial snapshot, keeps last valid value stale, recovers with higher revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hypo-task-test-')), ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    const s = ctx.sessions.create(SessionId('manager'), { meta: { origin: 'subagent', parentSession: SessionId('root'), agentPreset: 'manager' } })
    const files = new TaskFiles(root, () => 123)
    await files.initialize(s,'root')
    assert.equal(restoreTask(s)?.revision,0)
    await writeFile(files.path('root','manager'), markdown({ ...fields, schemaVersion: 2, revision: 1 }))
    const accepted = await files.refresh(s,'root')
    assert.deepEqual(taskCard(accepted!).progress,{ done: 1, total: 2, source: 'task-card' })
    await writeFile(files.path('root','manager'), 'broken')
    const stale = await files.refresh(s,'root')
    assert.equal(stale?.stale,true); assert.equal(stale?.fields.goal, '目标')
    await files.refresh(s,'root')
    assert.equal(s.snapshotEvents().length,3)
    await writeFile(files.path('root','manager'), markdown({ ...fields, schemaVersion: 2, revision: 2 }))
    assert.equal((await files.refresh(s,'root'))?.stale,false)
    assert.ok((await readFile(files.path('root','manager'),'utf8')).includes('revision: 2'))
  } finally { await ctx.fiber.dispose() }
})
test('legacy task bytes persist until the first successful edit; oversized v2 never replaces them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hypo-task-v1-')), ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('manager'))
    const files = new TaskFiles(dir, () => 123), path = files.path('root', 'manager')
    await files.initialize(session, 'root')
    const legacy = markdown({ ...fields, revision: 3 }).replaceAll('\n', '\r\n') + '原样保留\r\n '
    const old = ctx.sessions.create(SessionId('other-owner'))
    const other = files.path('root', old.id)
    await files.initialize(old, 'root')
    const unobservedV1 = new SessionStore(new Context()).create(SessionId('manager'))
    await writeFile(path, legacy)
    const before = await files.initialize(unobservedV1, 'root')
    assert.equal(before?.fields.schemaVersion, 1)
    assert.equal(before?.fields.confirmed, undefined)
    assert.equal(await readFile(path, 'utf8'), legacy)
    const request = { expectedRevision: before!.revision, expectedDigest: before!.digest, requestId: 'v2-upgrade' }
    const update = (patch: Record<string, unknown>) => files.update(unobservedV1, 'root', { ...request, patch }, async () => true, async () => true, new AbortController().signal)
    const oversized = await update({ next: '汉'.repeat(5500) })
    assert.equal(oversized.status, 'invalid')
    if (oversized.status === 'invalid') { assert.equal(oversized.reasonCode, 'too-large'); assert.ok(oversized.actualBytes! > 16 * 1024) }
    assert.equal(await readFile(path, 'utf8'), legacy)
    assert.equal((await update({ openIssues: [{ id: 'q1', text: '未知项' }], rejected: [] })).status, 'updated')
    const upgraded = await readFile(path, 'utf8')
    const f = parseTask(upgraded, 'root', 'manager')
    assert.equal(f.schemaVersion, 2)
    assert.equal(f.revision, 4)
    assert.deepEqual(f.openIssues, [{ id: 'q1', text: '未知项' }])
    assert.deepEqual(f.rejected, [])
    assert.equal(f.confirmed, undefined)
    assert.ok(upgraded.endsWith('\r\n\r\n## 关键决定\r\n原样保留\r\n '))
    assert.match(await readFile(other, 'utf8'), /revision: 0/)
  } finally { await ctx.fiber.dispose() }
})
test('idle is not done; only terminal result or completed task implies done', () => {
  assert.equal(inferState({}), 'idle')
  assert.equal(inferState({ outcome: 'completed' }), 'done')
  assert.equal(inferState({ waitingUser: true }), 'waiting-user')
  assert.equal(inferState({ askingParent: true }), 'asking-parent')
})
test('snapshot never treats configured route, completed turn, or residency as actual or done', () => {
  const ctx = new Context(), s = new SessionStore(ctx).create(SessionId('x'))
  const node = foldNode({ header: s.header, events: [event('model/selection',1,{next:{provider:'fake',model:'fake'}}), event('turn/end',2,{reason:{kind:'completed'}})], viewer:'x', questions:[] })
  assert.equal(node.state,'idle'); assert.equal(node.runtime?.actual,undefined)
  const fromContext = foldNode({ header: s.header, events: [event('request/context', 3, { provider: 'context', model: 'context' })], viewer: 'x', questions: [] })
  assert.equal(fromContext.runtime?.actual, undefined)
})

test('COL-009: native snapshot correlates prepared, dispatched and independently observed routes', () => {
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('x'))
  const prepared = { provider: 'prepared', model: 'planned' }
  const routed = { provider: 'transport', model: 'route' }
  const verified = { provider: 'observed', model: 'actual', reasoningEffort: 'high' }
  const header = event('request/header', 1, { header: { config: prepared } })
  const receipt = (at: number, attemptId: string, extra: Record<string, unknown>) => event('plugin:vsp/request-execution', at, {
    version: 1, sessionId: 'x', logicalRequestId: 'x:1:2', attemptId, at, route: routed, ...extra,
  })
  const runtime = (...events: Parameters<typeof foldNode>[0]['events']) => foldNode({ header: session.header, events, viewer: 'x', questions: [] }).runtime!
  const onlyHeader = runtime(header)
  assert.equal(onlyHeader.actual, undefined)
  assert.equal(onlyHeader.dispatched, undefined)
  assert.deepEqual(onlyHeader.prepared, prepared)
  const dispatch = receipt(2, 'a', { phase: 'dispatch', dispatched: true, evidence: 'transport' })
  const dispatched = runtime(header, dispatch)
  assert.deepEqual(dispatched.dispatched, routed)
  assert.equal(dispatched.actual, undefined)
  assert.equal(dispatched.execution?.attemptId, 'a')
  // A request in flight already names the model it was sent to.
  assert.deepEqual(dispatched.observedModel, { route: routed, evidence: 'dispatched' })
  const successful = receipt(3, 'a', { phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'success' })
  const failed = receipt(4, 'b', { phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'error' })
  // A failed or cancelled attempt that left the Host still names its model.
  assert.deepEqual(runtime(header, dispatch, failed).observedModel, { route: routed, evidence: 'dispatched' })
  const savedChoice = event('model/selection', 4, verified)
  assert.deepEqual(runtime(header, successful, savedChoice, failed).observedModel, { route: routed, evidence: 'dispatched' })
  assert.deepEqual(runtime(header, successful, savedChoice).nextModel, verified)
  assert.equal(runtime(header, successful, savedChoice, event('request/header', 5, { header: { config: verified } })).nextModel, undefined)
  const terminal = receipt(3, 'a', { phase: 'terminal', dispatched: true, evidence: 'response', actual: verified, actualAccountId: 'verified-account', outcome: 'success' })
  const actual = runtime(header, dispatch, terminal)
  assert.deepEqual(actual.actual, { ...verified, account: 'verified-account' })
  assert.equal(actual.execution?.phase, 'terminal')
  assert.deepEqual(actual.observedModel, { route: { ...verified, account: 'verified-account' }, evidence: 'actual', dispatched: routed })
  assert.equal(runtime(header, receipt(2, 'foreign', { sessionId: 'elsewhere', phase: 'dispatch', dispatched: true, evidence: 'transport', actual: verified })).actual, undefined)
  assert.equal(runtime(header, receipt(2, 'unproven', { phase: 'dispatch', dispatched: true, actual: verified })).actual, undefined)
  assert.equal(runtime(header, receipt(2, 'cancelled', { phase: 'terminal', dispatched: false, evidence: 'response', actual: verified })).dispatched, undefined)
  const next = receipt(4, 'b', { phase: 'planned', dispatched: false })
  const late = receipt(5, 'a', { phase: 'terminal', dispatched: true, evidence: 'response', actual: verified })
  const current = runtime(header, dispatch, next, late)
  assert.equal(current.execution?.attemptId, 'b')
  assert.equal(current.actual, undefined)
  assert.equal(current.dispatched, undefined)
  // The next attempt before dispatch never shows the previous round's model.
  assert.equal(current.observedModel, undefined)
  assert.equal(runtime(header, dispatch, next).observedModel, undefined)
  assert.deepEqual(runtime(header, dispatch, next).execution?.route, routed)
  // An attempt that ended before dispatch leaves the last dispatched model in place.
  const refused = receipt(5, 'b', { phase: 'terminal', dispatched: false, outcome: 'error' })
  assert.deepEqual(runtime(header, dispatch, next, refused).observedModel, { route: routed, evidence: 'dispatched' })
  // A changed request header starts a new round: nothing dispatched under it yet.
  assert.equal(runtime(header, dispatch, event('request/header', 6, { header: { config: verified } })).observedModel, undefined)
  assert.equal(runtime(header, dispatch, terminal, event('request/header', 4, { header: { config: prepared } }), late).actual, undefined)
})
test('verified one-shot children can finish without a separate result record', () => {
  const ctx = new Context(), s = new SessionStore(ctx).create(SessionId('old-child'), { meta: { origin: 'subagent', parentSession: SessionId('root') } })
  for (const kind of ['completed', 'settled']) {
    const events = [event('turn/start', 1), event('turn/end', 2, { reason: { kind } })]
    assert.equal(foldNode({ header: s.header, events, viewer: 'root', questions: [], mode: 'one-shot' }).state, 'done')
    assert.equal(classifyInspection(foldInspection(events, 0, true), 'worker', 99999999, limits), undefined)
    assert.equal(foldNode({ header: s.header, events: [...events, event('turn/start', 3)], viewer: 'root', questions: [] }).state, 'running')
  }
})
test('own token samples deduplicate settlement and count retried attempts separately', () => {
  const usage = { inputTokens:10, outputTokens:2, cacheReadTokens:3, cacheWriteTokens:1 }
  const data = { turn:1,step:1,usage }
  assert.equal(ownTokens([event('assistant/message',0,data), event('assistant/message',1,data)]),16)
  assert.equal(ownTokens([event('assistant/message',0,data),event('llm/retry-started',1,{turn:1,step:1}),event('assistant/message',2,data)]),32)
  assert.equal(ownTokens([]),undefined)
})
for (const [kind, before, at] of [['worker',899000,900000],['manager',1799000,1800000]] as const) test(`inspection ${kind}: threshold exact boundary`, () => {
  assert.equal(classifyInspection(evidence(),kind,before,limits)?.state,'working')
  assert.equal(classifyInspection(evidence(),kind,at,limits)?.state,'abnormal')
})
test('inspection stream 9:59/10:00 and retry 29:59/30:01 boundaries', () => {
  assert.equal(classifyInspection(evidence({ requestSince:0,lastOutput:0 }),'worker',599000,limits)?.state,'working')
  assert.equal(classifyInspection(evidence({ requestSince:0,lastOutput:0 }),'worker',600000,limits)?.state,'abnormal')
  const retry = evidence({ retry:{since:0,attempt:3,network:true} })
  assert.equal(classifyInspection(retry,'worker',1799000,limits)?.state,'network')
  assert.equal(classifyInspection(retry,'worker',1800000,limits)?.state,'network')
  assert.equal(classifyInspection(retry,'worker',1801000,limits)?.state,'abnormal')
})
test('inspection explicit wait and terminal/idle have no abnormal notifications', () => {
  assert.equal(classifyInspection(evidence({waiting:'等待子任务'}),'manager',99999999,limits)?.state,'waiting')
  assert.equal(classifyInspection(evidence({terminal:true}),'worker',99999999,limits),undefined)
  assert.equal(classifyInspection(evidence({responsible:false}),'worker',99999999,limits),undefined)
})
test('fold preserves continuous retries and inspection records do not reset quiet clock', () => {
  const e=foldInspection([event('turn/start',0),event('llm/retry',1,{retry:1,delayMs:100,failure:{code:'NETWORK'}}),event('llm/retry-started',101),event('assistant/attempt',102),event('llm/retry',103,{retry:2,delayMs:200,failure:{code:'NETWORK'}}),event('plugin:hypo-collab/inspection',104)],0)
  assert.equal(e.retry?.since,1); assert.equal(e.retry?.attempt,2); assert.equal(e.lastActivity,102)
})
test('episode deduplication, escalation, recovery and restart replay', async () => {
  let now=900000
  const saved: InspectionRecord[]=[], deliveries: string[]=[]
  const clock={ now:()=>now,every:()=>()=>{} }; const sink: InspectionSink={lookup: async () => ({ state: 'unknown' }),persist:async(_id:string,r:InspectionRecord)=>{saved.push(structuredClone(r))},deliver:async(_id:string,to:string,_text:string,effect:string)=>{deliveries.push(to+':'+effect); return { state: 'accepted', messageId: effect }}}
  const inspector=new Inspector(clock,limits,sink)
  const nodes=[{id:'main',label:'Main',kind:'main' as const,evidence:evidence({responsible:false})},{id:'manager',parentId:'main',label:'Manager',kind:'manager' as const,evidence:evidence()},{id:'worker',parentId:'manager',label:'Worker',kind:'worker' as const,evidence:evidence()}]
  await inspector.tick(nodes); await inspector.tick(nodes)
  assert.equal(deliveries.length,1); assert.ok(deliveries[0].startsWith('manager:'))
  now=1800000; await inspector.tick(nodes)
  assert.equal(deliveries.filter(x=>x.startsWith('main:')).length,2)
  const restarted=new Inspector(clock,limits,sink)
  for (const n of nodes) restarted.restore(n.id,saved.filter(r=>r.nodeId===n.id).map(r=>event('plugin:hypo-collab/inspection',r.at,r)))
  assert.equal(restarted.health('worker')?.state,'recovering')
  now+=100; await restarted.tick(nodes); assert.equal(deliveries.length,3)
  nodes[2].evidence=evidence({waiting:'等用户'}); await restarted.tick(nodes)
  nodes[2].evidence=evidence(); await restarted.tick(nodes)
  assert.equal(deliveries.length,4); assert.ok(deliveries.at(-1)?.includes(':2:'))
})
test('parent question requires accepted metadata and only a matching reply closes it', () => {
  const question={content:[{type:'text',text:'Need a decision'}],source:{kind:'agent-message',senderSessionId:'worker',message:{messageId:'q-1',source:'worker',target:'manager',kind:'question'}}}
  const parent=[event('agent/inbox/spliced',1,{inserted:[question]})]
  assert.deepEqual(parentQuestionFromLogs('worker','manager',[],parent),{text:'Need a decision',at:1})
  const answer=(replyTo:string)=>event('user/message',2,{source:{kind:'agent-message',senderSessionId:'manager',message:{kind:'answer',replyTo}}})
  assert.ok(parentQuestionFromLogs('worker','manager',[answer('wrong')],parent))
  assert.equal(parentQuestionFromLogs('worker','manager',[answer('q-1')],parent),undefined)
})
test('foreground waits require a live pending tool; partial retains its durable foreground/continued phase', () => {
  const batch={sessionId:SessionId('manager'),asker:SessionId('manager'),callId:'call' as import('@deepseek-ai/dsh-llm').ToolCallId,createdAt:1,revision:2,status:'partial' as const,questions:[{id:'q',question:'Q'}],answers:[{id:'q',selected:[]}]}
  const rows=mapQuestions([batch]),base=[event('tool/call',1,{callId:'call'}),event('user-question/batch',2,{callId:'call',status:'open'})]
  assert.equal(rows[0].revision,2);assert.deepEqual(rows[0].staged,{selected:[],skipped:true})
  assert.equal(foregroundQuestionWait('manager',[...base,event('user-question/batch',3,{callId:'call',status:'partial'})],rows,true),true)
  assert.equal(foregroundQuestionWait('manager',[...base,event('user-question/batch',3,{callId:'call',status:'continued'}),event('user-question/batch',4,{callId:'call',status:'partial'})],rows,true),false)
  assert.equal(foregroundQuestionWait('manager',[...base,event('tool/result',4,{message:{toolCallId:'call'}})],rows,true),false)
  assert.equal(foregroundQuestionWait('manager',base,rows,false),false)
})
test('question rows preserve per-question skip, multi-select and durable acceptance status', () => {
  const rows=mapQuestions([{sessionId:SessionId('main'),asker:SessionId('main'),callId:'call' as import('@deepseek-ai/dsh-llm').ToolCallId,createdAt:1,revision:2,status:'answer-queued',acceptedAt:2,deliveredAt:3,questions:[{id:'a',question:'A',options:[{label:'X'}],multiSelect:true},{id:'b',question:'B'}],answers:[{id:'a',selected:['X']},{id:'b',selected:[]}]}])
  assert.equal(rows[0].status,'answered'); assert.equal(rows[1].status,'skipped'); assert.equal(rows[0].originId,undefined)
})

test('unthreaded accepted parent answers and returned results clear earlier pending questions', () => {
  const question = event('agent/inbox/spliced', 1, { inserted: [{ content: [{ type: 'text', text: 'Decision?' }], source: { kind: 'agent-message', senderSessionId: 'worker', message: { messageId: 'q', target: 'manager', kind: 'question' } } }] });
  const answer = event('user/message', 3, { source: { kind: 'agent-message', senderSessionId: 'manager', message: { kind: 'answer' } } });
  assert.equal(parentQuestionFromLogs('worker', 'manager', [answer], [question]), undefined);
  const accepted = [question, event('tool/call', 2, { name: 'send_message', callId: 'a', arguments: JSON.stringify({ to: 'worker', kind: 'answer', message: 'Yes' }) }), event('tool/result', 3, { message: { toolCallId: 'a' } })];
  assert.equal(parentQuestionFromLogs('worker', 'manager', [], accepted), undefined);
  const returned = event('agent/inbox/spliced', 4, { inserted: [{ source: { kind: 'agent-message', senderSessionId: 'worker', message: { target: 'manager', kind: 'result', resultStatus: 'completed' } } }] });
  assert.equal(parentQuestionFromLogs('worker', 'manager', [], [question, returned]), undefined);
});
test('descendant waiting state propagates from leaf through completed Manager to idle Main', () => {
  const ctx = new Context(), store = new SessionStore(ctx);
  const make = (id: string, parentSession?: string) => foldNode({ header: store.create(SessionId(id), { meta: parentSession ? { origin: 'subagent' as const, parentSession: SessionId(parentSession) } : {} }).header, events: [], viewer: 'root', questions: [], agentStatus: id === 'worker' ? 'running' : 'idle', parentEvents: [] });
  const nodes: Record<string, ReturnType<typeof foldNode>> = { root: make('root'), manager: { ...make('manager', 'root'), state: 'done' }, worker: { ...make('worker', 'manager'), state: 'running' } };
  summarizeChildWaits(nodes); assert.equal(nodes.root.state, 'waiting-children'); assert.equal(nodes.manager.state, 'waiting-children');
});

for (const kind of ['answer', 'result'] as const) test(`${kind} replay cannot clear a newer unanswered question`, () => {
  const ask = (id: string, at: number) => event('user/message', at, { content: [{ type: 'text', text: id }], source: { kind: 'agent-message', senderSessionId: 'worker', message: { messageId: id, target: 'manager', kind: 'question' } } });
  const message = { source: { kind: 'agent-message', senderSessionId: kind === 'answer' ? 'manager' : 'worker', message: { messageId: 'reply-1', target: kind === 'answer' ? 'worker' : 'manager', kind, resultStatus: 'completed' } } };
  const replies = [event('agent/inbox/spliced', 2, { inserted: [message] }), event('user/message', 4, message)];
  const pending = parentQuestionFromLogs('worker', 'manager', kind === 'answer' ? replies : [], kind === 'answer' ? [ask('q1', 1), ask('q2', 3)] : [ask('q1', 1), replies[0], ask('q2', 3), replies[1]]);
  assert.equal(pending?.text, 'q2');
});

test('late admission of an accepted result preserves its original time and does not settle a new turn', () => {
  const message = { source: { kind: 'agent-message', senderSessionId: 'worker', message: { messageId: 'r', target: 'root', kind: 'result', resultStatus: 'completed' } } };
  const parentEvents = [event('agent/inbox/spliced', 2, { inserted: [message] }), event('user/message', 4, message)];
  const outcome = taskOutcomeFromLogs(parentEvents, 'worker', 'root');
  assert.deepEqual(outcome, [{ status: 'completed', at: 2, explicit: true, index: 0, messageId: 'r' }]);
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('worker'), { meta: { origin: 'subagent', parentSession: SessionId('root') } });
  assert.equal(foldNode({ header: session.header, events: [event('turn/start', 3)], viewer: 'root', questions: [], parentEvents, agentStatus: 'running' }).state, 'running');
});
test('completed Manager acknowledgement after message wake does not become a quiet-task alarm', () => {
  const base = [event('turn/start', 1), event('turn/end', 3, { reason: { kind: 'completed' } }), event('turn/start', 4), event('tool/call', 5, { name: 'send_message', callId: 'ack', arguments: JSON.stringify({ to: 'sibling', kind: 'message', message: 'Received, thanks.' }) }), event('tool/result', 6, { message: { toolCallId: 'ack' } }), event('assistant/message', 7, { message: { content: [{ type: 'text', text: 'Received.' }] } })];
  for (const kind of ['completed', 'end_turn']) {
    const folded = foldInspection([...base, event('turn/end', 8, { reason: { kind } })], 0, true, 2);
    assert.equal(folded.responsible, false); assert.equal(classifyInspection(folded, 'manager', 8 + 32 * 60000, limits), undefined);
  }
  for (const [name, args] of [['delegate', {}], ['send_message', { kind: 'question' }]] as const) {
    const fresh = foldInspection([...base, event('tool/call', 9, { name, arguments: JSON.stringify(args) }), event('turn/end', 10, { reason: { kind: 'interrupted' } })], 0, true, 2);
    assert.equal(fresh.responsible, true, `${name} opens fresh responsibility`);
  }
});

for (const receiptFormat of ['json-message-id', 'native-effect-id'] as const) test(`late parent answer receipt preserves a newer question (${receiptFormat})`, () => {
  const ask = (id: string, at: number) => event('user/message', at, { content: [{ type: 'text', text: id }], source: { kind: 'agent-message', senderSessionId: 'worker', message: { messageId: id, target: 'manager', kind: 'question' } } });
  const answer = { source: { kind: 'agent-message', senderSessionId: 'manager', ...(receiptFormat === 'native-effect-id' ? { effectId: 'agent-message:manager:send-a' } : {}), message: { messageId: 'answer-a', target: 'worker', kind: 'answer' } } };
  const call = event('tool/call', 1.5, { name: 'send_message', callId: 'send-a', arguments: JSON.stringify({ to: 'worker', kind: 'answer', message: 'q1 answer' }) });
  const receipt = event('tool/result', 4, { message: { toolCallId: 'send-a', content: [{ type: 'text', text: receiptFormat === 'json-message-id' ? JSON.stringify({ messageId: 'answer-a' }) : 'message delivered to agent worker' }] } });
  assert.equal(parentQuestionFromLogs('worker', 'manager', [event('agent/inbox/spliced', 2, { inserted: [answer] })], [ask('q1', 1), call, ask('q2', 3), receipt])?.text, 'q2');
  assert.equal(parentQuestionFromLogs('worker', 'manager', [], [ask('q1', 1), call, ask('q2', 3), receipt])?.text, 'q2', 'without inbox, receipt answers the question present when sending');
});
test('abnormal tool-free wake endings do not inherit an old completed-task exemption', () => {
  const base = [event('turn/start', 1), event('turn/end', 3, { reason: { kind: 'completed' } }), event('turn/start', 4), event('step/start', 5), event('assistant/message', 6, { message: { content: [{ type: 'text', text: 'Unfinished output…' }] } })];
  for (const kind of ['max-tokens', 'refusal', 'blocked', 'interrupted']) {
    const folded = foldInspection([...base, event('turn/end', 7, { reason: { kind } })], 0, true, 2);
    assert.equal(folded.terminal, false, kind); assert.equal(folded.responsible, true, kind);
    assert.equal(classifyInspection(folded, 'manager', 7 + 32 * 60000, limits)?.state, 'abnormal', kind);
  }
});

test('ordinary fork snapshots expose a root, not a child address or parent stop permission', () => {
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('fork'), { seed: [], inheritedEventCount: SessionLogOffset(0), meta: { parentSession: SessionId('source'), isSeeded: true, agentPreset: 'standard' } })
  const node = foldNode({ header: session.header, events: [event('turn/end', 1, { reason: { kind: 'completed' } })], viewer: 'source', questions: [] })
  assert.equal(node.kind, 'main'); assert.equal(node.parentId, undefined); assert.equal(node.childAddress, undefined)
  assert.equal(node.capabilities.interrupt, false); assert.equal(node.state, 'idle')
})
