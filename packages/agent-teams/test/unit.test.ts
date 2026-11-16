import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { stringify } from 'yaml'
import { admission, position } from '../src/authority.ts'
import { manual, expertGuide } from '../src/manuals.ts'
import { inheritedRouting } from '../src/routing.ts'
import { sessionGuide } from '../src/prompt-guides.ts'
import { parseTask, TaskFiles, restoreTask, taskCard, type TaskFields } from '../src/task-files.ts'
import { summarizeChildWaits, inferState, foldNode, ownTokens } from '../src/snapshot.ts'
import { classifyInspection, foldInspection, type InspectionEvidence } from '../src/inspection-fold.ts'
import { Inspector, type InspectionRecord } from '../src/inspection.ts'
import { mapQuestions, parentQuestionFromLogs, foregroundQuestionWait, taskOutcomeFromLogs } from '../src/questions.ts'
import type { ObservedEvent } from '../src/util.ts'
const limits = { executorQuietMs: 900000, managerQuietMs: 1800000, streamSilentMs: 600000, retryContinuousMs: 1800000, recoveringMs: 100 }
const evidence = (extra: Partial<InspectionEvidence> = {}): InspectionEvidence => ({ lastActivity: 0, lastAction: '读 run.ts', responsible: true, terminal: false, ...extra })
const event = (type: string, time: number, data: unknown = {}): ObservedEvent => ({ type, time, data })
test('bundled role handbooks include role-selection metadata and complete bilingual guidance', () => {
  const guide = expertGuide(inheritedRouting(), 'en', [], 'main', '/__agentteams-no-user-overrides__')
  for (const role of ['executor-light','executor','mentor','reviewer','consultant','writer','frontend','media','computer'] as const) {
    const handbook = manual(role, '/__agentteams-no-user-overrides__')
    assert.ok(handbook.length > 80, `${role} handbook is shipped in full`)
    assert.match(handbook,/[\u4e00-\u9fff]/u, `${role} handbook has Chinese guidance`)
    assert.ok(guide.includes(`(${role},`), `${role} is listed with its runtime route`)
  }
  assert.ok(guide.includes('Brief: What to review and where the acceptance criteria are'))
})
test('built-in prompts separate Main, Manager and specialist responsibilities', () => {
  assert.ok(sessionGuide('main','en').includes('Proactively delegate sustained research'))
  const manager = sessionGuide('manager','en')
  assert.ok(manager.includes('TASK.md'))
  assert.ok(manager.includes('over-budget'))
  assert.ok(manager.includes('never create another Manager'))
  const reviewer = sessionGuide('worker','en','reviewer')
  assert.ok(reviewer.includes('Reviewer handbook'))
  assert.ok(reviewer.includes('Do not create subagents'))
})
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
  assert.throws(() => parseTask(written.replace('status: pending', 'status: nope'), 'root', 'manager'), /invalid subtask/)
})
test('task file emits initial snapshot, keeps last valid value stale, recovers with higher revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hypo-task-test-')), ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    const s = ctx.sessions.create(SessionId('manager'), { meta: { origin: 'subagent', parentSession: SessionId('root'), agentPreset: 'manager' } })
    const files = new TaskFiles(root, () => 123)
    await files.initialize(s,'root')
    assert.equal(restoreTask(s)?.revision,0)
    await writeFile(files.path('root','manager'), markdown({ ...fields, revision: 1 }))
    const accepted = await files.refresh(s,'root')
    assert.deepEqual(taskCard(accepted!).progress,{ done: 1, total: 2, source: 'task-card' })
    await writeFile(files.path('root','manager'), 'broken')
    const stale = await files.refresh(s,'root')
    assert.equal(stale?.stale,true); assert.equal(stale?.fields.goal, '目标')
    await files.refresh(s,'root')
    assert.equal(s.snapshotEvents().length,3)
    await writeFile(files.path('root','manager'), markdown({ ...fields, revision: 2 }))
    assert.equal((await files.refresh(s,'root'))?.stale,false)
    assert.ok((await readFile(files.path('root','manager'),'utf8')).includes('revision: 2'))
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
  const actual = foldNode({ header: s.header, events:[event('request/context',3,{provider:'real',model:'real'})], viewer:'x', questions:[] })
  assert.deepEqual(actual.runtime?.actual,{logical:{provider:'real',model:'real'},dispatch:{provider:'real',model:'real'}})
})
test('pre-plugin completed and settled native children finish without result records and never alert', () => {
  const ctx = new Context(), s = new SessionStore(ctx).create(SessionId('old-child'), { meta: { origin: 'subagent', parentSession: SessionId('root') } })
  for (const kind of ['completed', 'settled']) {
    const events = [event('turn/start', 1), event('turn/end', 2, { reason: { kind } })]
    assert.equal(foldNode({ header: s.header, events, viewer: 'root', questions: [] }).state, 'done')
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
  const e=foldInspection([event('turn/start',0),event('llm/retry',1,{retry:1,delayMs:100,failure:{code:'NETWORK'}}),event('llm/retry-started',101),event('assistant/attempt',102),event('llm/retry',103,{retry:2,delayMs:200,failure:{code:'NETWORK'}}),event('plugin:agent-teams/inspection',104)],0)
  assert.equal(e.retry?.since,1); assert.equal(e.retry?.attempt,2); assert.equal(e.lastActivity,102)
})
test('episode deduplication, escalation, recovery and restart replay', async () => {
  let now=900000
  const saved: InspectionRecord[]=[], deliveries: string[]=[]
  const clock={ now:()=>now,every:()=>()=>{} }, sink={persist:async(_id:string,r:InspectionRecord)=>{saved.push(structuredClone(r))},deliver:async(_id:string,to:string,_text:string,effect:string)=>{deliveries.push(to+':'+effect)}}
  const inspector=new Inspector(clock,limits,sink)
  const nodes=[{id:'main',label:'Main',kind:'main' as const,evidence:evidence({responsible:false})},{id:'manager',parentId:'main',label:'Manager',kind:'manager' as const,evidence:evidence()},{id:'worker',parentId:'manager',label:'Worker',kind:'worker' as const,evidence:evidence()}]
  await inspector.tick(nodes); await inspector.tick(nodes)
  assert.equal(deliveries.length,1); assert.ok(deliveries[0].startsWith('manager:'))
  now=1800000; await inspector.tick(nodes)
  assert.equal(deliveries.filter(x=>x.startsWith('main:')).length,2)
  const restarted=new Inspector(clock,limits,sink)
  for (const n of nodes) restarted.restore(n.id,saved.filter(r=>r.nodeId===n.id).map(r=>event('plugin:agent-teams/inspection',r.at,r)))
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
test('accepted result settles a running delegated turn immediately and a later turn reopens it', () => {
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('result-child'), { meta: { origin: 'subagent', parentSession: SessionId('root') } });
  const events = [event('turn/start', 1), event('tool/call', 2, { name: 'send_message', callId: 'r', arguments: JSON.stringify({ to: 'parent', kind: 'result', result_status: 'completed' }) }), event('tool/result', 3, { message: { toolCallId: 'r' } })];
  const input = { header: session.header, events, viewer: 'root', questions: [], parentQuestionsKnown: true, acceptedParentQuestion: { text: 'old question', at: 1 }, agentStatus: 'running' as const };
  assert.equal(foldNode(input).state, 'done'); assert.equal(foldNode(input).parentQuestion, undefined);
  assert.equal(foldNode({ ...input, events: [...events, event('turn/start', 4)], acceptedParentQuestion: undefined }).state, 'running');
});
test('descendant waiting state propagates from leaf through completed Manager to idle Main', () => {
  const ctx = new Context(), store = new SessionStore(ctx);
  const make = (id: string, parentSession?: string) => foldNode({ header: store.create(SessionId(id), { meta: parentSession ? { origin: 'subagent' as const, parentSession: SessionId(parentSession) } : {} }).header, events: [], viewer: 'root', questions: [] });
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
  const message = { source: { kind: 'agent-message', senderSessionId: 'worker', message: { messageId: 'r', kind: 'result', resultStatus: 'completed' } } };
  const outcome = taskOutcomeFromLogs([event('agent/inbox/spliced', 2, { inserted: [message] }), event('user/message', 4, message)], 'worker');
  assert.deepEqual(outcome, { status: 'completed', at: 2 });
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('worker'), { meta: { origin: 'subagent', parentSession: SessionId('root') } });
  assert.equal(foldNode({ header: session.header, events: [event('turn/start', 3)], viewer: 'root', questions: [], outcome: outcome?.status, outcomeAt: outcome?.at, agentStatus: 'running' }).state, 'running');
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
