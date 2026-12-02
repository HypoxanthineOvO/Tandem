/// <reference lib="es2024.promise" />
/** REAL Loader composition: production loop, persistence, presets, subagents and this plugin; mock LLM only. */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import * as Acp from '@deepseek-ai/dsh-subagent-acp'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { externalRuntimeReader } from '../../providers/src/external-runtime-reader.ts'
import { registerSessionExpertGuide } from '../../providers/src/session-expert-guide.ts'
import { projectWorkRules } from '../../providers/src/work-rule-projection.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import SessionQuery from '@deepseek-ai/dsh-session-query'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Control from '@deepseek-ai/dsh-tool-subagent-control'
import Questions from '@deepseek-ai/dsh-user-questions'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { executeTool } from './execute-tool.ts'
import { Session, SessionId, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, appendPluginRecord, buildForkSeed, pluginRecordOf } from '@deepseek-ai/dsh-session'
import { createToolResultMessage, createUserMessage, LlmAttemptId, ToolCallId, type MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '../../../packages/api/session-controller/src/types.ts'
import type {} from '../../../packages/subagent/subagent/src/activation-recovery.ts'
import type {} from '../../../packages/subagent/subagent/src/batch-records.ts'
import type { SubagentPromptRequestId } from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import * as Collaboration from '../src/index.ts'
import type { CollaborationHost } from '../src/host.ts'
import type { TreeOwner } from '../src/tree-owner.ts'
import { foldInspection } from '../src/inspection-fold.ts'
import { READONLY_ALLOW } from '../src/tool-permissions.ts'
import { stringify } from 'yaml'
import { parseTask, restoreTask } from '../src/task-files.ts'
import { isBrowserInput, taskAttempt } from '../src/task-dialogue.ts'
import { snapshotText } from '../src/snapshot.ts'
import { ColdIndex } from '../src/perf.ts'
import { recordExternalTask } from '../../providers/src/external-runtime.ts'
import { appendDispatchReceipt } from '../../providers/src/dispatch-receipts.ts'
import type { SubagentActivation, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { CollaborationClient } from '../src/client/index.ts'
import { createWebConnectionRpc } from '../../../packages/client/connection/src/client/rpc.ts'
import HostStateService from '../../../packages/api/remotes/src/host-state.ts'
import { HostStateStore } from '../../../packages/api/remotes/src/client/host-state-store.ts'
import type { HostStateCommand, HostStateFrame } from '../../../packages/api/remotes/src/host-state-types.ts'
class Query extends SessionQuery {
  override searchSessions(): Promise<never> { return Promise.reject(new Error('unused search')) }
  override searchEvents(): Promise<never> { return Promise.reject(new Error('unused search')) }
}
class Directory extends Service {
  constructor(ctx:Context) { super(ctx,'workingDirectory') }
  get(s:Session) { return s.header.cwd ?? process.cwd() }
  async ensure(a:Agent) { return this.get(a.session) }
  async set(a:Agent) { return this.get(a.session) }
}
class Clock extends Service {
  time=Date.now()
  constructor(ctx:Context) {super(ctx,'collaborationClock')}
  now(){return this.time}
  every(){return ()=>{}}
}
interface Route { path: string; fetch(request:Request):Promise<Response> }
class Connection extends Service {
  readonly routes=new Map<string,Route>()
  readonly rpcPaths: string[] = []
  readonly rpc = createWebConnectionRpc(async (input, init) => {
    const request = new Request(new URL(input, 'http://fixture.invalid'), init)
    const path = new URL(request.url).pathname
    this.rpcPaths.push(path)
    const route = this.routes.get(path)
    assert.ok(route, path)
    return route.fetch(request)
  })
  readonly fetch={register:(route:Route)=>{this.routes.set(route.path,route);return ()=>{this.routes.delete(route.path)}}}
  readonly browserPeer: NonNullable<Context['invocation']>['peer']
  constructor(ctx:Context){
    super(ctx,'connection')
    this.browserPeer={ id: 'loader-browser' as typeof this.browserPeer.id, ctx, principal: { kind: 'owner' },
      interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} }
  }
}
const ReadonlyPresetTools={
  inject:['tools'],
  apply(ctx:Context){
    for(const name of ['read','glob','grep','bash','send_message','list_agents']) ctx.effect(()=>ctx.tools.register(defineTool({name,description:`Preset-scoped ${name}`,parameters:{},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return `preset-scoped ${name}`}})),`readonly preset: ${name}`)
  },
}
const signal=new AbortController().signal
/** A turn that ends on the token ceiling: responsible and quiet, with no pending tool or request. */
const quietEndResponse=(text:string):StreamChunk[]=>[{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text},{type:'block-end',index:0,block:{type:'text',text}},{type:'usage',usage:{inputTokens:10,outputTokens:text.length}},{type:'finish',reason:{kind:'max-tokens'}}]

test('unrelated Session events reuse a tree snapshot while events on its root invalidate it', async t => {
  const { ctx, main, host } = await boot(t, [])
  const other = ctx.sessions.create(SessionId('unrelated-tree'))
  const first = await host.poll(main.id)
  other.append('turn/start', { turn: 1 })
  const unchanged = await host.poll(main.id, [], first.revision)
  assert.equal(unchanged.revision, first.revision)
  assert.deepEqual(unchanged.nodes, {})
  main.session.append('turn/start', { turn: 1 })
  const changed = await host.poll(main.id, [], first.revision)
  assert.ok(changed.revision > first.revision)
  assert.ok(changed.nodes[main.id])
})

test('ordinary message publications leave cold summary folding to readers', async t => {
  const { main, host } = await boot(t, [])
  await host.snapshot(main.id)
  const index: ColdIndex = Reflect.get(host, 'coldIndex')
  const writes = t.mock.method(index, 'put')
  main.session.append('turn/start', { turn: 1 })
  for (let n = 0; n < 8; n++) {
    const step = n + 1, callId = ToolCallId(`read-${step}`)
    main.session.append('step/start', { turn: 1, step })
    main.session.append('tool/call', { turn: 1, step, callId, name: 'read', arguments: '{}' })
    main.session.append('tool/result', { turn: 1, step, message: createToolResultMessage({
      callId, content: [{ type: 'text', text: 'done' }], isError: false,
    }) }, { surfaceOp: 'append' })
    main.session.append('step/end', { turn: 1, step })
    main.session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: `Note ${n}` }],
    }), { surfaceOp: 'append' })
  }
  main.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(writes.mock.callCount(), 0)
  const snapshot = await host.snapshot(main.id)
  assert.equal(snapshot.nodes[main.id]?.lastAction?.text, 'Note 7')
  assert.equal(index.rows.get(main.id)?.revision, `live:${main.session.seq}`)
})

test('root singleflight merges sources and inactive cold descendants skip body reads until explicitly opened', async t => {
  const {ctx, main, host, clock} = await boot(t, [])
  main.session.append('turn/start', { turn: 1 })
  main.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const child = await ctx.agents.create({ sessionId: SessionId('passive-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  child.agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Passive child', agentProvider: 'mock', agentModel: 'mock' })
  child.agent.session.append('turn/start', { turn: 1 })
  child.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  main.session.append('subagent/catalog', { version: 0, childId: child.agent.id, childCreatedAt: child.agent.session.header.createdAt, mode: 'continuable', label: 'Passive child' })
  await ctx.sessions.flush(child.agent.session)
  await child.dispose()
  await until(() => Reflect.get(host, 'pendingSummaries').size === 0)
  clock.time += 172860000
  const initial = await host.snapshot(main.id)
  assert.equal(initial.nodes['passive-child'].state, 'idle', 'an ordinary continuable turn end never reads done')
  await host.tick()
  clock.time += 2000
  const first = await host.snapshot(main.id)
  assert.equal(first.nodes['passive-child'].stateDetail, '详情按需加载')
  assert.equal(await ctx.waterfall('api-session/retain-idle', main.session, () => Promise.resolve(false)), false)
  const retainChildJob = ctx.on('workspace/session-activity', async (request, next) => request.sessionId === SessionId('passive-child') ? [{ kind: 'turn' as const }, ...await next()] : next())
  assert.equal(await ctx.waterfall('api-session/retain-idle', main.session, () => Promise.resolve(false)), true, 'a child responsibility keeps its idle ancestor writer')
  retainChildJob()
  const original = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery), reads: string[] = []
  const observe = t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof original>[1]) => { reads.push(id); return original(id, options) })
  await host.tick()
  assert.equal(reads.includes('passive-child'), false, 'cold inactivity filters before expensive observation')
  observe.mock.restore()
  const children = t.mock.method(ctx.subagents, 'listChildren')
  clock.time += 2000
  // The cold request must finish its disk-backed root lookup before the first build is released.
  let markEntered!: () => void, releaseBuild!: () => void
  const entered = new Promise<void>(resolve => { markEntered = resolve })
  const release = new Promise<void>(resolve => { releaseBuild = resolve })
  const stop = ctx.on('workspace/session-activity', async (request, next) => {
    if (request.sessionId === 'passive-child') { markEntered(); await release }
    return next()
  })
  const rootRead = host.snapshot(main.id)
  const overlapping = Promise.race([entered, rootRead.then(() => { throw new Error('build did not reach its fixture barrier') })])
  let childRead: ReturnType<typeof host.snapshot> | undefined
  try {
    await overlapping
    childRead = host.snapshot('passive-child')
    await Promise.race([until(() => Reflect.get(host, 'viewed').has('passive-child')), childRead.then(() => { throw new Error('cold call completed without joining the build') })])
  } finally {
    releaseBuild()
    stop()
  }
  const [a, b] = await Promise.all([rootRead, childRead])
  assert.equal(a.rootId, b.rootId)
  assert.equal(a.currentSessionId, main.id)
  assert.equal(b.currentSessionId, 'passive-child')
  assert.equal(b.nodes['passive-child'].current, true)
  assert.equal(a.revision, b.revision, 'same-root sources share the exact build')
  assert.ok(children.mock.callCount() <= 2, 'root is materialized at most once; unchanged cold child topology uses its summary')
  clock.time += 2000
  const detailed = await host.snapshot(main.id, ['passive-child'])
  assert.equal(detailed.nodes['passive-child'].stateDetail, undefined, 'opening an inactive node card restores detail')
  const outsider = ctx.sessions.create(SessionId('other-tree'), { meta: { cwd: main.session.header.cwd } })
  await assert.rejects(host.snapshot(main.id, [outsider.id]), /outside/)
})

async function until(predicate: () => boolean | Promise<boolean>, timeout = 3000): Promise<void> {
  const deadline = performance.now() + timeout
  while (!await predicate()) {
    if (performance.now() > deadline) throw new Error('test deadline exceeded')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
async function boot(t:TestContext, script: ConstructorParameters<typeof MockAdapter>[0], existingRoot?:string, scopedReadonly=false, filesystem=false,
  mainId = 'main', { batchRuns, checkpoint = false }: { batchRuns?: Map<string, SubagentActivation>; checkpoint?: boolean } = {}) {
  const root=existingRoot??await mkdtemp(join(tmpdir(),'hypo-collab-loader-')), ctx=new Context()
  t.after(async()=>{await ctx.fiber.dispose()})
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop,{agents:[]})
  const adapter=new MockAdapter(script)
  if (checkpoint) t.mock.method(adapter, 'resolveModel', async (provider: string, id: string) => ({ provider, id, name: id, context: { contextWindow: 1_000_000 } }))
  ctx.llm.registerAdapter(['mock'],adapter)
  ctx.baseUrl=pathToFileURL(root).href+'/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins,{include:Include,persistence:Persistence,query:Query,directory:Directory,presets:AgentPresets,subagents:Subagents,spawn:Spawn,control:Control,questions:Questions,collaboration:Collaboration,clock:Clock,connection:Connection,readonlyTools:ReadonlyPresetTools})
  if (filesystem) {
    // The Loader mounts the published artifacts, as the local plugin does in a real profile.
    Object.assign(ctx.loader.builtins, {
      filesystem: await import(new URL('../../../packages/fs/fs-local/lib/index.js', import.meta.url).href),
      fileTools: await import(new URL('../../../packages/fs/tool-fs/lib/index.js', import.meta.url).href),
    })
  }
  if (checkpoint) Object.assign(ctx.loader.builtins, {
    compaction: (await import(new URL('../../../packages/compaction/compaction-basic/src/index.ts', import.meta.url).href)).default,
    tokenMeter: (await import(new URL('../../../packages/llm/token-meter/src/index.ts', import.meta.url).href)).default,
    pruner: (await import(new URL('../../../packages/compaction/compaction-tool-result-pruner/src/index.ts', import.meta.url).href)).default,
  })
  const checkpointConfig = checkpoint ? `- name: cordis:tokenMeter\n- name: cordis:pruner\n- name: cordis:compaction\n  config:\n    retainTokens: 0\n    sessionPolicies:\n      presets:\n        manager: { thresholdTokens: 400000, requireTaskCheckpoint: true, cardBudgetBytes: 16384 }\n` : ''
  const config=join(root,'cordis.yml')
  await writeFile(config, `- name: cordis:persistence\n  config: { root: ${JSON.stringify(join(root,'sessions'))}, compression: none }\n- name: cordis:query\n- name: cordis:directory\n- name: cordis:presets\n  config: { default: main }\n- name: cordis:subagents\n  config: { maxDepth: 2, maxActiveSubagents: 16, continuityAutoBind: true }\n- name: cordis:spawn\n${scopedReadonly?'':'- name: cordis:control\n'}- name: cordis:questions\n  config: { requirePolicy: true }\n- name: cordis:clock\n- name: cordis:connection\n${filesystem ? '- name: cordis:filesystem\n- name: cordis:fileTools\n' : ''}- name: cordis:collaboration\n  config: { dataDir: ${JSON.stringify(join(root,'collaboration'))}, recoveringMs: 0, summaryBackgroundMs: 0 }\n${checkpointConfig}`)
  const composition=await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(config).href}})
  await ctx.loader.await()
  assert.ok(ctx.get('collaborationHost'),'plugin loaded through test-only cordis.yml')
  for(const id of ['main','manager','subagent','subagent-readonly']) await ctx.agentPresets.register({id,plugins:scopedReadonly&&id==='subagent-readonly'?[{name:'cordis:readonlyTools'}]:[]})
  for(const name of ['stall','read','read_image','glob','grep','skill','working_directory','web_search','web_fetch','time','browser_bridge','browser_read','vault_list','vault_get','vault_request_secret','vault_save_metadata','delegate','delegate_expert','subagent','subagent_fork','workflow','ask_user_question','agent_teams_create','agent_teams_x','list_subagent_models','agent_runtime','provider_capacity','configure_provider_policy']) {
    if((scopedReadonly||filesystem)&&['read','glob','grep'].includes(name) || batchRuns && name==='delegate')continue
    ctx.tools.register(defineTool({name,description:name,parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(_args,exec){ if(name==='stall' && !exec.signal.aborted) await new Promise<void>(resolve=>exec.signal.addEventListener('abort',()=>resolve(),{once:true})); return 'ok'}}))
  }
  if (batchRuns) ctx.tools.register(defineTool({
    name: 'delegate', description: 'Start a batch fixture child',
    parameters: { id: { type: 'string', required: true }, preset: { type: 'string', required: true }, role: { type: 'string' } },
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ id, preset }, exec) {
      assert.ok(exec.agent)
      const run = await ctx.subagents.startActivation({ provider: 'spawn', label: id, childId: SessionId(id), source: 'tool',
        delivery: 'parent', request: { parent: exec.agent, prompt: [{ type: 'text', text: `Start ${id}` }], agentPreset: preset },
        signal: exec.signal, batchCallId: exec.callId })
      batchRuns.set(id, run)
      return run.childId
    },
  }))
  ctx.tools.register(defineTool({name:'ask_late',description:'Timed test question',parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(_args,exec){
    if(!exec.agent)throw new Error('missing caller')
    const result=await ctx.userQuestions.askTimed({agent:exec.agent,questions:[{id:'late-q',question:'Which path?',options:[{label:'A'},{label:'B'}]}],signal:exec.signal},exec.callId,1)
    return JSON.stringify(result)
  }}))
  for (const [name,timeout] of [['ask_batch',1],['ask_foreground',3600000]] as const) ctx.tools.register(defineTool({name,description:'Revisioned test batch',parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(_args,exec){
    if(!exec.agent)throw new Error('missing caller')
    return JSON.stringify(await ctx.userQuestions.askTimed({agent:exec.agent,questions:[{id:'first',question:'First?',options:[{label:'A'},{label:'B'}]},{id:'second',question:'Second?'}],signal:exec.signal},exec.callId,timeout))
  }}))
  const handle=existingRoot
    ? await ctx.agents.resume({resumeSessionId:SessionId('main'),agentOptions:{provider:'mock',model:'mock'}})
    : await ctx.agents.create({sessionId:SessionId(mainId),agentOptions:{provider:'mock',model:'mock'},meta:{cwd:root}})
  const main=handle.agent
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => agent === main && !(batchRuns && messages.some(message =>
    message.source.kind === 'user' && message.content.some(block => block.type === 'text' && block.text === 'Run batch fixture')))
    ? { kind: 'reject', reason: { kind: 'refusal' } } : next())
  const start=(preset='subagent',parent=main,id?:string,source:'tool'|'workflow'|'service'='service')=>ctx.subagents.startActivation({provider:'spawn',label:id??preset,childId:id?SessionId(id):undefined,source,delivery:'caller',request:{parent,prompt:[{type:'text',text:'test task'}],agentPreset:preset,maxDepth:2},signal})
  return {ctx,main,start,adapter,root,disposeMain:handle.dispose,host:ctx.get('collaborationHost')! as CollaborationHost,clock:ctx.get('collaborationClock')! as Clock,composition}
}
test('Loader denies worker service/workflow delegation and worker user questions; Manager questions are allowed',async t=>{
  const {ctx,main,start,adapter}=await boot(t,[{hangAfter:[]},{hangAfter:[]}])
  const workerRun=await start('subagent',main,'worker'), worker=ctx.agents.get(workerRun.childId)!
  await assert.rejects(start('subagent',worker,'forbidden-service'),/执行类不能/)
  await assert.rejects(start('subagent',worker,'forbidden-workflow','workflow'),/执行类不能/)
  await assert.rejects(ctx.userQuestions.ask({agent:worker,questions:[{id:'q',question:'Worker?'}]}),/执行类不能直接问用户/)
  const managerRun=await start('manager',main,'manager'), manager=ctx.agents.get(managerRun.childId)!
  await until(()=>adapter.requests.length===2)
  const taskPath=ctx.collaborationHost.tasks.path('main','manager')
  assert.ok(JSON.stringify(adapter.requests[1].messages).includes(taskPath),'Manager sees the task-file path on its first request')
  assert.ok(JSON.stringify(manager.session.snapshotEvents()).includes(taskPath),'the model-visible hint is logged')
  ctx.on('user-questions/request',async(request,next)=>request.agent===manager ? {answers:[{id:'q',selected:[],custom:'yes'}]} : next())
  assert.deepEqual(await ctx.userQuestions.ask({agent:manager,questions:[{id:'q',question:'Manager?'}]}),{answers:[{id:'q',selected:[],custom:'yes'}]})
  assert.ok((await readFile(ctx.collaborationHost.tasks.path('main','manager'),'utf8')).includes('schemaVersion: 2'))
  await assert.rejects(start('manager',manager,'nested-manager'),/只有 Main/)

  const continuityTools = ['continuity_prepare', 'continuity_commit', 'continuity_commit_read']
  for (const name of continuityTools) {
    ctx.tools.register(defineTool({ name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { return 'ok' },
    }))
  }
  const workerTools = () => ctx.tools.getAll(worker).map(tool => tool.name)
  const ordinaryTools = workerTools()
  assert.ok(['agent_runtime', 'provider_capacity', 'configure_provider_policy', ...continuityTools].every(name => !ordinaryTools.includes(name)))
  ctx.subagents.continuityBind({ mainSessionId: main.id, branchSessionId: worker.id })
  const branchTools = workerTools()
  assert.ok(continuityTools.every(name => branchTools.includes(name)))
})
test('Loader resumes the same Manager after a non-card result crosses 400000 and the browser confirms its task card', async t => {
  const script = [textResponse('ready'), toolCallResponse('large-1', 'large_result', {}), textResponse('checkpoint supplement'), textResponse('resumed Manager')]
  const { ctx, main, start, adapter, host } = await boot(t, script, undefined, false, false, 'main', { checkpoint: true })
  const meter = (ctx.get as (name: string) => { measure(session: Session): { totalTokens: number } } | undefined)('tokenMeter')
  assert.ok(meter)
  let beforeResult = 0
  ctx.tools.register(defineTool({ name: 'large_result', description: 'Non-card evidence', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, exec) {
      beforeResult = meter.measure(exec.agent!.session).totalTokens
      return 'review evidence 0123456789\n'.repeat(75_000)
    },
  }))
  const run = await start('manager', main, 'checkpoint-manager')
  const live = await ctx.subagents.acquireLive(undefined, run.childId, signal)
  t.after(() => live.release())
  const manager = live.agent
  const session = manager.session
  await manager.whenIdle()
  // Leave room for the tool call, but require a summary even after the real pruner removes most of its result.
  const history = 'x'.repeat(4 * (399_400 - meter.measure(session).totalTokens))
  manager.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: history }] }))
  await manager.whenIdle()
  assert.ok(beforeResult > 399_400 && beforeResult < 400_000, `before result: ${beforeResult}`)
  const large = session.ownEvents().find(event => event.type === 'tool/result')
  assert.ok(large?.type === 'tool/result' && large.data.message.toolCallId === ToolCallId('large-1'))
  assert.ok(meter.measure(session).totalTokens >= 400_000)
  const end = () => session.ownEvents().findLast(event => event.type === 'turn/end')
  const failed = end()
  assert.ok(failed?.type === 'turn/end' && failed.data.reason.kind === 'error')
  assert.equal(failed.data.reason.error.code, 'TASK_CHECKPOINT_REQUIRED')
  const ticket = JSON.parse(failed.data.reason.error.message.match(/补卡确认 (\{.*\})」/)![1])
  assert.equal(ticket.throughSeq, large.seq)
  assert.equal(adapter.requests.length, 2, 'no summary or ordinary model request after the large result and before confirmation')
  assert.equal(session.ownEvents().some(event => event.type === 'compaction/start' || event.type === 'compaction/prune'), false)
  const submit = `补卡确认 ${JSON.stringify({ ...ticket, patch: { goal: 'Review the non-card evidence' } })}`
  manager.inject(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: submit }] }))
  assert.equal(await host.readAcceptedCard(manager.id, large.seq, signal), undefined, 'a model or service message cannot supply a human receipt')
  const connection = ctx.get('connection') as Connection
  const browser = ctx.extend({ invocation: {
    request: { namespace: 'subagents', method: 'prompt', args: {} }, service: 'subagents', signal, peer: connection.browserPeer,
    uplink: () => ({ async *[Symbol.asyncIterator]() {} }),
  } satisfies NonNullable<Context['invocation']> }).subagents
  const admissions: object[] = []
  ctx.on('agent/inbox/inserted', ({ agent, message }) => { if (agent === manager) admissions.push({ source: message.source, status: agent.status, active: agent.maintenanceActive }) }, { global: true })
  await browser.prompt({ requestId: 'checkpoint-confirm' as SubagentPromptRequestId, parentSessionId: main.id, childSessionId: manager.id,
    delivery: 'queue', content: [{ type: 'text', text: submit }] }, signal)
  await manager.whenIdle()
  assert.equal(ctx.agents.get(manager.id), manager)
  assert.deepEqual(end()?.data.reason, { kind: 'completed' }, JSON.stringify({ admissions, attempt: session.ownEvents().findLast(event => event.type === 'compaction/end')?.data }))
  assert.deepEqual(adapter.requests.map(request => request.purpose === 'compaction' ? 'compaction' : 'ordinary'), ['ordinary', 'ordinary', 'compaction', 'ordinary'])
  assert.ok(adapter.requests.every(request => request.sessionId === manager.id))
  const card = await readFile(host.tasks.path(main.id, manager.id), 'utf8')
  assert.match(card, /Review the non-card evidence/)
  const summary = session.ownEvents().find(event => event.type === 'compaction/summary')
  assert.ok(summary?.type === 'compaction/summary')
  assert.deepEqual(summary.data.summary[2], { type: 'text', text: card })
  assert.equal(session.ownEvents().filter(event => event.type === 'compaction/prune').length, 1)
  using persisted = await ctx.sessionQuery.observeSession(manager.id, { signal })
  assert.ok(persisted.events.some(event => pluginRecordOf(event)?.type === 'plugin:hypo-collab/task-human-checkpoint'))
  assert.equal(await host.readAcceptedCard(manager.id, end()!.seq, signal), undefined, 'a receipt cannot cover the resumed assistant reply')
})

test('artifact-template-parser-roundtrip: logged Manager example and generated TASK.md agree', async t => {
  const { ctx, main, start, adapter, host } = await boot(t, [{ hangAfter: [] }])
  const run = await start('manager', main, 'artifact-template')
  await until(() => adapter.requests.length === 1)
  const content = await readFile(host.tasks.path(main.id, run.childId), 'utf8')
  assert.deepEqual(parseTask(content, main.id, run.childId).artifacts, [], 'example artifacts must not enter the real task card')
  const example = /```yaml\n([\s\S]+?)\n```/.exec(content)?.[1]
  assert.ok(example, 'the generated TASK.md names both forms of artifact in a YAML example')
  const withExample = content.replace('artifacts: []', example)
  assert.deepEqual(parseTask(withExample, main.id, run.childId).artifacts, [{ label: '验收报告', path: 'reports/check.md' }, { label: '交付说明' }])
  assert.ok(JSON.stringify(adapter.requests[0].messages).includes(JSON.stringify(example).slice(1, -1)))
  assert.ok(JSON.stringify(ctx.agents.get(run.childId)!.session.snapshotEvents()).includes(JSON.stringify(example).slice(1, -1)))
})

test('task-file-external-invalid-and-old-card: preserves bytes and accepted snapshots with or without a valid baseline', async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }, { hangAfter: [] }])
  for (const withBaseline of [true, false]) {
    const key = withBaseline ? 'with-card' : 'without-card'
    const path = host.tasks.path(main.id, key)
    const markdown = (revision: number, artifacts: unknown, rootSessionId: string = main.id) => `---\n${stringify({ schemaVersion: 1, rootSessionId, sessionId: key, revision, status: 'in_progress', goal: 'Ship', acceptance: [], subtasks: [], artifacts, next: 'Verify' })}---\n# retain\n`
    const valid = markdown(4, [{ label: 'Historical report', path: 'old.md' }, { label: 'No path' }])
    const invalid = markdown(8, [{ label: 'Fine' }, 'old-string.md'])
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, withBaseline ? valid : invalid)
    const run = await start('manager', main, key), session = ctx.agents.get(run.childId)!.session
    assert.equal(restoreTask(session)?.revision, withBaseline ? 4 : undefined)
    const accepted = () => session.snapshotEvents().filter(event => pluginRecordOf(event)?.type === 'plugin:hypo-collab/task-snapshot')
    const oldEvents = structuredClone(accepted())
    if (withBaseline) {
      await writeFile(path, invalid)
      await host.tasks.refresh(session, main.id)
    }
    const snapshot = await host.snapshot(main.id, [key]), card = snapshot.nodes[key].task
    assert.ok(card?.validation, 'a rejected file has a visible diagnostic')
    assert.deepEqual(card.validation, { status: withBaseline ? 'stale' : 'invalid', seenRevision: 8,
      ...(withBaseline ? { lastValidRevision: 4 } : {}), fieldPath: 'artifacts[1]', reasonCode: 'expected-object', checkedAt: card.validation.checkedAt })
    assert.ok(snapshotText(snapshot).includes(`task-validation=${withBaseline ? 'stale' : 'invalid'}; field=artifacts[1]; reason=expected-object; seenRevision=8; lastValidRevision=${withBaseline ? '4' : 'no-valid-snapshot'}`))
    assert.deepEqual(card.artifacts, withBaseline ? [{ label: 'Historical report', path: 'old.md' }, { label: 'No path' }] : [])
    assert.equal(await readFile(path, 'utf8'), invalid)
    assert.deepEqual(accepted(), oldEvents, 'a failed disk read never appends or edits an accepted snapshot')
    const changed = markdown(9, [{ label: 'Fine', path: 5 }])
    await writeFile(path, changed)
    await host.tasks.refresh(session, main.id)
    const changedCard = (await host.snapshot(main.id, [key])).nodes[key].task
    assert.equal(changedCard?.validation?.seenRevision, 9)
    assert.equal(changedCard?.validation?.fieldPath, 'artifacts[0].path')
    assert.equal(changedCard?.validation?.reasonCode, 'expected-string')
    await writeFile(path, markdown(50, [], 'different-root'))
    await host.tasks.refresh(session, main.id)
    assert.equal((await host.snapshot(main.id, [key])).nodes[key].task?.validation?.seenRevision, undefined)
    await writeFile(path, valid)
    await host.tasks.refresh(session, main.id)
    assert.equal((await host.snapshot(main.id, [key])).nodes[key].task?.validation?.status, 'valid')
  }
})

test('Loader atomically rejects fifth resident Manager and releases disposed quota',async t=>{
  const {ctx,start}=await boot(t,Array.from({length:6},()=>({hangAfter:[]})))
  const managers=await Promise.all(Array.from({length:4},(_,i)=>start('manager',undefined,'manager-'+i)))
  await assert.rejects(start('manager',undefined,'manager-5'),error=>typeof error==='object'&&error!==null&&'code'in error&&error.code==='ACTIVATION_GROUP_LIMIT_REACHED')
  await managers[0].dispose()
  const replacement=await start('manager',undefined,'replacement')
  assert.ok(ctx.agents.get(replacement.childId))
})
test('Loader readonly preset retains scoped verification and messaging tools while forbidden globals fail execution',async t=>{
  const {ctx,start,adapter}=await boot(t,[{hangAfter:[]}],undefined,true)
  for (const name of ['write', 'edit']) {
    ctx.tools.register(defineTool({name,description:name,parameters:{},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return 'ok'}}))
  }
  const run=await start('subagent-readonly',undefined,'readonly'), child=ctx.agents.get(run.childId)!
  await until(()=>adapter.requests.length>0)
  const schemas=adapter.requests[0].tools?.map(tool=>tool.name)??[]
  const globalNames=ctx.tools.getAll().map(tool=>tool.name)
  for(const name of ['read','glob','grep','bash','send_message','list_agents']) {
    assert.equal(globalNames.includes(name),false,`${name} must actually be preset-scoped in this fixture`)
    assert.ok(schemas.includes(name),`${name} must survive into the first model request`)
    const allowed=await executeTool(ctx.tools, {name,arguments:{},agent:child,callId:ToolCallId('allowed-'+name),signal})
    assert.equal(allowed.isError,false,name)
    assert.ok(JSON.stringify(allowed).includes(`preset-scoped ${name}`))
  }
  assert.ok(schemas.includes('collab_status'))
  assert.ok(schemas.every(name=>READONLY_ALLOW.includes(name)),JSON.stringify(schemas))
  for(const name of ['browser_bridge','browser_read','vault_list','vault_get']) {
    assert.ok(schemas.includes(name),name)
    const result=await executeTool(ctx.tools, {name,arguments:{},agent:child,callId:ToolCallId('allowed-'+name),signal})
    assert.equal(result.isError,false,name)
  }
  for(const name of ['write','edit','delegate','delegate_expert','subagent','subagent_fork','workflow','ask_user_question','agent_teams_x','agent_teams_create','list_subagent_models','provider_capacity','configure_provider_policy','vault_request_secret','vault_save_metadata']) {
    assert.ok(globalNames.includes(name),`${name} must actually be registered in this fixture`)
    assert.equal(schemas.includes(name),false,name)
    const result=await executeTool(ctx.tools, {name,arguments:{},agent:child,callId:ToolCallId('forbidden-'+name),signal})
    assert.equal(result.isError,true,name)
  }
})
for (const rounds of [3, 10]) test(`Loader keeps ${rounds} direct turns local; handoff retries admit just one input`, async t => {
  let child: Agent
  const nested = rounds === 10
  const script: ConstructorParameters<typeof MockAdapter>[0] = [...(nested ? [textResponse('manager ready')] : []), textResponse('delegated answer')]
  const { ctx, main, start, adapter, host } = await boot(t, script)
  let parent = main
  if (nested) {
    const manager = await start('manager', main, 'manager-human')
    await manager.result
    const held = await ctx.subagents.acquireLive(undefined, manager.childId, signal)
    t.after(() => held.release())
    parent = held.agent
  }
  const run = await start('subagent', parent, 'worker-human')
  await run.result
  const hold = await ctx.subagents.acquireLive(undefined, run.childId, signal)
  t.after(() => hold.release())
  child = hold.agent
  const connection = ctx.get('connection') as Connection
  const browser = ctx.extend({ invocation: {
    request: { namespace: 'subagents', method: 'prompt', args: {} }, service: 'subagents', signal, peer: connection.browserPeer,
    uplink: () => ({ async *[Symbol.asyncIterator]() {} }),
  } satisfies NonNullable<Context['invocation']> }).subagents
  const turnCount = () => child.session.ownEvents().filter(event => event.type === 'turn/end').length
  const work = (agent: Agent) => agent.session.ownEvents().filter(event => event.type === 'agent/inbox/spliced' || event.type === 'turn/start').length
  const base = turnCount(), beforeMain = work(main), beforeParent = work(parent)
  for (let n = 0; n < rounds; n++) {
    const current = restoreTask(child.session)!
    script.push(toolCallResponse(`review-${n}`, 'collab_update_task', { expectedRevision: current.revision, expectedDigest: current.digest,
      requestId: `review-${n}`, patch: n === 0 ? { goal: 'Preserve the new direction', openIssues: [{ id: 'q1', text: 'check one input' }] } : {}, reviewedThrough: true }), textResponse('Local answer only'))
    await browser.prompt({ requestId: `human-${n}` as SubagentPromptRequestId, parentSessionId: parent.id, childSessionId: child.id,
      delivery: 'queue', content: [{ type: 'text', text: `Review ${n}` }] }, signal)
    await until(() => turnCount() === base + n + 1)
  }
  assert.equal(work(main), beforeMain)
  assert.equal(work(parent), beforeParent)
  assert.notEqual(await ctx.serial('subagent/task-handoff-completed', { childId: child.id, activationId: taskAttempt(child.session), outcome: 'completed' }), true)
  assert.equal(work(main), beforeMain)
  assert.equal(work(parent), beforeParent)
  assert.equal(adapter.requests.length, (nested ? 2 : 1) + 2 * rounds)
  assert.equal(child.session.ownEvents().filter(event => String(event.type) === 'plugin:hypo-collab/task-reviewed').length, rounds)
  assert.equal(child.session.ownEvents().some(event => event.type === 'agent/inbox/spliced' && event.data.inserted.some(input => input.source.kind === 'subagent-human-summary-reminder')), false)
  assert.equal((await host.handoffStatus(child.id, signal)).status, 'ready')
  assert.equal(ctx.subagents.continuity.status(child.id).pendingCount, 0)
  const task = restoreTask(child.session)!
  const reviewResult = child.session.ownEvents().findLast(event => event.type === 'tool/result' && event.data.message.toolCallId === ToolCallId(`review-${rounds - 1}`))!
  const checkpoint = await host.readAcceptedCard(child.id, reviewResult.seq, signal)
  assert.equal(checkpoint?.digest, task.digest)
  assert.equal(checkpoint?.coveredThroughSeq, reviewResult.seq)
  assert.ok(new TextDecoder().decode(checkpoint?.rawBytes).includes('schemaVersion: 2'))
  const laterReply = child.session.ownEvents().findLast(event => event.type === 'assistant/message')!
  assert.equal(await host.readAcceptedCard(child.id, laterReply.seq, signal), undefined, 'a new assistant reply needs review before it is covered')
  const args = { sessionId: child.id, childId: child.id, expectedRevision: task.revision, expectedDigest: task.digest, requestId: 'handoff-test' }
  const rpc = (input: object) => connection.rpc.call('/api', 'collab.handBack', input, signal)
  const outsider = ctx.sessions.create(SessionId('other-tree'), { meta: { cwd: main.session.header.cwd } })
  assert.match(JSON.stringify(await rpc({ ...args, sessionId: outsider.id })), /collab-outside-tree/)
  assert.match(JSON.stringify(await rpc({ ...args, recipientId: outsider.id })), /collab-invalid-request/)
  assert.match(JSON.stringify(await rpc({ ...args, expectedRevision: task.revision + 1 })), /conflict/)
  const pair = await Promise.all([rpc(args), rpc({ ...args, requestId: 'second-click' })])
  assert.equal(pair.filter(result => JSON.stringify(result).includes('"delivered"')).length, 1)
  assert.equal(pair.filter(result => JSON.stringify(result).includes('"duplicate"')).length, 1)
  assert.match(JSON.stringify(await rpc(args)), /duplicate/)
  const delivered = main.session.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
    .filter(message => String(message.source.kind) === 'task-handoff')
  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].content.some(block => block.type === 'text' && block.text.includes('"fromRevision":null')))
  assert.match(JSON.stringify(delivered), /Preserve the new direction/)
  if (nested) assert.equal(work(parent), beforeParent, 'handoff goes to the real root, not the direct Manager')
  if (!nested) {
    const next = await host.updateTask(child, { expectedRevision: task.revision, expectedDigest: task.digest, requestId: 'changed',
      patch: { openIssues: [{ id: 'q2', text: 'new issue' }] } }, signal)
    assert.equal(next.status, 'updated')
    assert.match(JSON.stringify(await rpc({ ...args, expectedRevision: next.revision, expectedDigest: next.digest, requestId: 'changed-receipt' })), /delivered/)
    const newest = main.session.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []).findLast(message => String(message.source.kind) === 'task-handoff')
    const payload = newest?.content.find(block => block.type === 'text' && block.text.includes('fromRevision'))
    assert.equal(payload?.type, 'text')
    if (payload?.type === 'text') assert.deepEqual(JSON.parse(payload.text).changes, { fromRevision: task.revision, toRevision: next.revision,
      changed: ['openIssues'], added: ['openIssues:q2'], removed: ['openIssues:q1'], replaced: [] })
  }
})
test('terminal handoff accepts a completed execution and shares the manual receipt', async t => {
  const { ctx, main, start, host } = await boot(t, [toolCallResponse('wait-review', 'wait_review', {}), textResponse('The task is done')])
  const pause = Promise.withResolvers<undefined>()
  ctx.tools.register(defineTool({ name: 'wait_review', description: 'Pause fixture until the card is prepared', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, async execute() { await pause.promise; return 'ready' } }))
  const run = await start('subagent', main, 'terminal-owner'), child = ctx.agents.get(run.childId)!
  let result: Awaited<ReturnType<CollaborationHost['updateTask']>>
  const input = { childId: child.id, activationId: taskAttempt(child.session), outcome: 'completed' }
  try {
    await until(() => child.session.ownEvents().some(event => event.type === 'tool/call' && event.data.callId === ToolCallId('wait-review')))
    const initial = restoreTask(child.session)!
    result = await host.updateTask(child, { expectedRevision: initial.revision, expectedDigest: initial.digest,
      patch: { status: 'completed', goal: 'Verified acceptance' }, requestId: 'finish' }, signal)
    assert.equal(result.status, 'updated')
    assert.notEqual(await ctx.serial('subagent/task-handoff-completed', input), true)
  } finally { pause.resolve(undefined) }
  await run.result
  assert.notEqual(await ctx.serial('subagent/task-handoff-completed', { ...input, activationId: 'other-attempt' }), true)
  assert.equal(await ctx.serial('subagent/task-handoff-completed', input), true)
  assert.equal((await host.handBack(child.id, { childId: child.id, expectedRevision: result.revision, expectedDigest: result.digest, requestId: 'after-terminal' }, signal)).status, 'duplicate')
  const receipts = main.session.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
    .filter(message => String(message.source.kind) === 'task-handoff')
  assert.equal(receipts.length, 1)
  assert.match(JSON.stringify(receipts[0].source), /task-completed/)
})

for (const { parallel, handedOff } of [
  { parallel: false, handedOff: true }, { parallel: true, handedOff: true }, { parallel: false, handedOff: false },
]) test(`nested worker routes completion to the committed recipient (batched=${parallel}, handoff=${handedOff})`, async t => {
  const runs = new Map<string, SubagentActivation>()
  const { ctx, main, adapter, host } = await boot(t, [], undefined, false, false, 'main', { batchRuns: runs })
  const managerId = SessionId('completion-manager'), workerId = SessionId('completion-worker'), siblingId = SessionId('completion-sibling')
  const workerCall = toolCallResponse('delegate-worker', 'delegate', { id: workerId, preset: 'subagent' })
  const siblingCall = toolCallResponse('delegate-sibling', 'delegate', { id: siblingId, preset: 'subagent' })
  const workers = parallel ? [...workerCall.slice(0, -2), ...siblingCall.slice(0, -2).map(chunk =>
    'index' in chunk ? { ...chunk, index: 1 } : chunk), ...workerCall.slice(-2)] : workerCall
  const ask = (id: SessionId) => toolCallResponse(`question-${id}`, 'send_message', { kind: 'question', to: 'parent', message: `Confirm ${id}` })
  const scripts = new Map<SessionId, StreamChunk[][]>([
    [main.id, [toolCallResponse('delegate-manager', 'delegate', { id: managerId, preset: 'manager', role: 'manager' }), textResponse('Delegated')]],
    [managerId, [workers, textResponse('Delegated')]],
    [workerId, [ask(workerId), textResponse('Awaiting direction')]],
    [siblingId, [ask(siblingId), textResponse('Awaiting direction')]],
  ])
  adapter.stream = async function* (options) {
    this.requests.push(options)
    yield* (options.sessionId === undefined ? undefined : scripts.get(options.sessionId)?.shift()) ?? textResponse('Acknowledged')
  }
  const connection = ctx.get('connection') as Connection
  const browser = ctx.extend({ invocation: {
    request: { namespace: 'subagents', method: 'prompt', args: {} }, service: 'subagents', signal, peer: connection.browserPeer,
    uplink: () => ({ async *[Symbol.asyncIterator]() {} }),
  } satisfies NonNullable<Context['invocation']> }).subagents
  const inserted = (agent: Agent) => agent.session.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
  const cards = (agent: Agent) => inserted(agent).filter(message => message.source.kind === 'task-handoff')
  const batch = (agent: Agent) => inserted(agent).find(message => message.source.kind === 'subagent-system-notice'
    && message.source.effectId?.startsWith('subagent-batch:'))
  const question = (parent: Agent, id: SessionId) => inserted(parent).find(message =>
    message.source.kind === 'agent-message' && message.source.senderSessionId === id && message.source.message?.kind === 'question')

  main.followup(createUserMessage({ content: [{ type: 'text', text: 'Run batch fixture' }], source: { kind: 'user' } }))
  const toolResults = (agent: Agent) => agent.session.ownEvents().flatMap(event => event.type === 'tool/result' ? [event.data.message.content] : [])
  await main.whenIdle()
  assert.ok(runs.has(managerId), JSON.stringify(toolResults(main)))
  const parent = ctx.agents.get(managerId)!
  await parent.whenIdle()
  assert.ok(runs.has(workerId) && (!parallel || runs.has(siblingId)), JSON.stringify(toolResults(parent)))
  const worker = ctx.agents.get(workerId)!
  await until(() => question(parent, workerId) !== undefined && (!parallel || question(parent, siblingId) !== undefined))
  await worker.whenIdle()
  const initial = restoreTask(worker.session)!
  scripts.get(workerId)!.push(toolCallResponse('review-worker', 'collab_update_task', {
    requestId: 'review-worker', expectedRevision: initial.revision, expectedDigest: initial.digest,
    patch: { status: handedOff ? 'completed' : 'in_progress', goal: 'Verified worker card' }, reviewedThrough: true,
  }), textResponse('Worker card reviewed'))
  await browser.prompt({ requestId: 'direct-review' as SubagentPromptRequestId, parentSessionId: parent.id, childSessionId: worker.id,
    delivery: 'queue', content: [{ type: 'text', text: 'Review completed work' }] }, signal)
  await worker.whenIdle()
  const reviewed = restoreTask(worker.session)!
  assert.equal(reviewed.fields.status, handedOff ? 'completed' : 'in_progress')
  assert.equal((await host.handoffStatus(worker.id, signal)).status, 'ready')
  assert.equal(cards(main).length, 0)

  if (parallel) scripts.get(workerId)!.push(toolCallResponse('explicit-result', 'send_message', {
    to: 'parent', kind: 'result', message: 'Separate explicit result from worker',
  }), textResponse('Worker closing text'))
  else scripts.get(workerId)!.push(textResponse('Worker final output for the Manager'))
  const answer = async (id: SessionId) => {
    await ctx.subagents.sendMessage(parent, id, [{ type: 'text', text: 'Confirmed' }], {
      signal, kind: 'answer', replyTo: question(parent, id)!.id,
    })
    assert.equal((await runs.get(id)!.result).stopReason, 'completed')
  }
  await answer(workerId)

  if (parallel) {
    assert.equal(cards(main).length, 1, 'settlement delivers the reviewed card to Main')
    assert.equal(batch(parent), undefined, 'the sibling is still running')
    assert.ok(parent.session.ownEvents().some(event => event.type === 'subagent/batch-result'
      && event.data.state === 'terminal' && event.data.result.text === 'Separate explicit result from worker'))
    await answer(siblingId)
    await until(() => batch(parent) !== undefined)
    assert.match(JSON.stringify(batch(parent)?.content), /Separate explicit result from worker/)
  } else {
    assert.equal(parent.session.ownEvents().some(event => event.type === 'subagent/batch-open'), false)
    const freeText = inserted(parent).filter(message =>
      message.source.kind === 'subagent-settled' && message.source.senderSessionId === worker.id)
    assert.equal(freeText.length, handedOff ? 0 : 1)
    if (!handedOff) assert.match(JSON.stringify(freeText[0]?.content), /Worker final output for the Manager/)
  }
  assert.equal(main.session.ownEvents().some(event => event.type === 'subagent/batch-open'), false)
  assert.equal(cards(parent).length, 0)
  assert.equal(cards(main).length, handedOff ? 1 : 0)
  if (handedOff) assert.match(JSON.stringify(cards(main)[0]), /Verified worker card/)
  await runs.get(managerId)!.result
})

test('Loader inspection fake clock wakes only direct parent once and persists the episode',async t=>{
  const {ctx,main,start,host,clock}=await boot(t,[toolCallResponse('manager-stall','stall',{}),quietEndResponse('worker quiet')])
  const managerRun=await start('manager',main,'manager-inspect'),manager=ctx.agents.get(managerRun.childId)!
  await until(()=>manager.session.snapshotEvents().some(e=>e.type==='tool/call'&&e.data.name==='stall'))
  const workerRun=await start('subagent',manager,'quiet-worker'),worker=ctx.agents.get(workerRun.childId)!
  // The executor's turn ended without a pending tool, request, retry, wait or completion: only that reads quiet.
  await until(()=>worker.session.snapshotEvents().some(e=>e.type==='turn/end'))
  const activity=foldInspection(worker.session.snapshotEvents(worker.session.inheritedEventCount),worker.session.header.createdAt).lastActivity
  clock.time=activity+899000
  await host.tick()
  const reports=()=>manager.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='subagent-system-notice'&&m.attributionV1?.displayName==='协作巡检')
  assert.equal(reports().length,0)
  clock.time=activity+900000;await host.tick();await host.tick()
  assert.equal(reports().length,1)
  assert.equal(main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='subagent-system-notice'&&m.attributionV1?.displayName==='协作巡检').length,0)
  assert.ok(worker.session.snapshotEvents().some(e=>String(e.type)==='plugin:hypo-collab/inspection')
    ||manager.session.snapshotEvents().some(e=>String(e.type)==='plugin:hypo-collab/inspection'&&(e.data as {nodeId?: string}).nodeId===worker.id),'the episode persists on the live ancestor once the quiet worker disposed')
})
test('cold-ancestor-isolation: one broken ancestry does not stop the next root', async t => {
  const { ctx, main, host } = await boot(t, [])
  const broken = await ctx.agents.create({ sessionId: SessionId('broken-leaf'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: SessionId('missing-ancestor') } })
  const independent = await ctx.agents.create({ sessionId: SessionId('independent-root'), agentOptions: { provider: 'mock', model: 'mock' } })
  await host.tick()
  assert.equal(host.inspector.lastPass?.status, 'partial')
  assert.ok(host.inspector.lastPass?.failedTrees?.some(row => row.id === broken.agent.id))
  assert.ok(host.inspector.has(independent.agent.id))
  assert.ok(host.inspector.has(main.id))
  assert.equal(host.inspector.lastFullPassAt, undefined)
  await broken.dispose(); await independent.dispose()
})
test('Loader snapshot preserves tree and direct-parent stop authority; disposal unregisters all policies',async t=>{
  const {ctx,main,start,host,composition}=await boot(t,[{hangAfter:[]},{hangAfter:[]}])
  const managerRun=await start('manager',main,'manager-tree'),manager=ctx.agents.get(managerRun.childId)!
  const workerRun=await start('subagent',manager,'worker-tree')
  const tree=await host.snapshot(main.id)
  assert.equal(tree.source,'host');assert.equal(tree.nodes[workerRun.childId].parentId,manager.id)
  assert.equal(tree.nodes[workerRun.childId].capabilities.interrupt,false)
  assert.equal(tree.nodes[manager.id].capabilities.interrupt,true)
  await assert.rejects(host.action(main.id,'interrupt',workerRun.childId,{},signal),/only the direct parent/)
  assert.equal((await host.action(manager.id,'interrupt',workerRun.childId,{},signal)).ok,true)
  await ctx.loader.resolve(composition).fiber!.dispose()
  assert.equal(ctx.get('subagentAdmissionPolicy'),undefined)
  assert.equal(ctx.get('humanInteractionPolicy'),undefined)
  assert.equal(ctx.get('subagentHumanTurnObserver'),undefined)
  assert.equal(ctx.get('collaborationHost'),undefined)
})
test('Loader RPC exposes read-only snapshots, rejects malformed envelopes and unregisters routes',async t=>{
  const {ctx,host,composition}=await boot(t,[])
  const connection=ctx.get('connection') as Connection
  assert.equal(connection.routes.size,14)
  assert.ok(connection.routes.has('/api/collab.handBack'))
  assert.ok(connection.routes.has('/api/collab.handoffStatus'))
  const route=connection.routes.get('/api/collab.snapshot')!
  assert.equal((await route.fetch(new Request('http://local/api/collab.snapshot',{method:'POST',body:'{}'}))).status,415)
  assert.equal((await route.fetch(new Request('http://local/api/collab.snapshot',{method:'POST',headers:{'content-type':'application/json'},body:'{'}))).status,400)
  const response=await route.fetch(new Request('http://local/api/collab.snapshot',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'tree',method:'collab.snapshot',payload:{sessionId:'main'}})}))
  const envelope=await response.json() as {rpcId:string;result:{ok:boolean;value:{source:string;rootId:string}}}
  assert.equal(envelope.rpcId,'tree');assert.equal(envelope.result.ok,true);assert.equal(envelope.result.value.source,'host');assert.equal(envelope.result.value.rootId,'main')
  await ctx.loader.resolve(composition).fiber!.dispose()
  assert.equal(connection.routes.size,0)
})
test('Loader cold decision submission acquires Manager without a synthetic prompt and delivers the exact batch once',async t=>{
  const {ctx,main,start,host,adapter}=await boot(t,[toolCallResponse('late-call','ask_late',{}),textResponse('continue under assumption'),{hangAfter:[]}])
  const run=await start('manager',main,'cold-asker')
  await run.result
  await until(()=>ctx.agents.get(run.childId)===undefined)
  const before=await host.snapshot(main.id)
  assert.equal(before.questions[0]?.status,'continued')
  assert.equal(before.questions[0]?.askerId,run.childId)
  assert.equal(typeof ctx.subagents.acquireLive,'function','candidate core must publish acquireLive before running this integration')
  const connection=ctx.get('connection') as Connection
  const response=await connection.routes.get('/api/collab.answerQuestion')!.fetch(new Request('http://local/api/collab.answerQuestion',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'cold-answer',method:'collab.answerQuestion',payload:{sessionId:main.id,targetId:run.childId,callId:'late-call',expectedRevision:before.questions[0].revision,answers:[{questionId:'late-q',selected:['B']}]}})}))
  const receipt=await response.json() as {type:string;rpcId:string;result:{ok:boolean;value:{ok:boolean}}}
  assert.equal(receipt.type,'server-response');assert.equal(receipt.rpcId,'cold-answer');assert.equal(receipt.result.ok,true);assert.equal(receipt.result.value.ok,true)
  await until(()=>adapter.requests.length===3)
  const restored=ctx.agents.get(run.childId)!
  assert.equal(restored.session.header.parentSession,main.id)
  assert.equal(restored.session.header.agentPreset,'manager')
  assert.equal(ctx.agents.isOwnedBy(restored.id,main),true)
  const replies=restored.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='user-question-reply')
  assert.equal(replies.length,1)
  assert.ok(JSON.stringify(replies[0]).includes('B'))
  const repeated=await host.action(main.id,'answerQuestion',run.childId,{callId:'late-call',expectedRevision:before.questions[0].revision,answers:[{questionId:'late-q',selected:['B']}]},signal)
  assert.equal(repeated.message,'already-submitted')
  const final=await host.snapshot(main.id)
  assert.equal(final.questions[0]?.status,'answered')
  assert.equal(restored.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='user'&&JSON.stringify(m).includes('restore')).length,0)
})
test('manager-report-protocol: reject invalid structured reports before waking the parent', async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }])
  const run = await start('manager', main, 'report-manager'), manager = ctx.agents.get(run.childId)!
  const sends = t.mock.method(ctx.subagents, 'sendMessageWithReceipt')
  let sequence = 0
  const send = (args: Record<string, string>) => executeTool(ctx.tools, { name: 'send_message', arguments: { to: 'parent', message: 'fixture', ...args }, callId: ToolCallId(`report-${++sequence}`), agent: manager, signal })
  assert.equal((await send({ kind: 'report', report_kind: 'surprise' })).isError, true)
  assert.equal((await send({ kind: 'report', report_kind: 'completed' })).isError, true)
  assert.equal((await send({ kind: 'result', result_status: 'completed' })).isError, true)
  assert.equal(sends.mock.callCount(), 0)
  const fields = restoreTask(manager.session)!.fields, path = host.tasks.path(main.id, manager.id)
  await writeFile(path, '---\n' + stringify({ ...fields, revision: 1, goal: 'ready', status: 'completed', artifacts: ['rejected'] }) + '---\n')
  const rejected = await send({ kind: 'report', report_kind: 'completed' })
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected), /artifacts\[0\]/)
  assert.equal(sends.mock.callCount(), 0)
  assert.equal((await send({ kind: 'report', report_kind: 'milestone' })).isError, false)
  assert.equal((await send({ kind: 'message', report_kind: 'surprise' })).isError, false)
  await writeFile(path, '---\n' + stringify({ ...fields, revision: 2, goal: 'ready', status: 'completed', artifacts: [{ label: 'result' }] }) + '---\n')
  const checkpoint = t.mock.method(ctx.sessions, 'flush', async () => { throw new Error('test checkpoint failed') })
  assert.equal((await send({ kind: 'report', report_kind: 'completed' })).isError, true)
  assert.equal(sends.mock.callCount(), 2)
  checkpoint.mock.restore()
  assert.equal((await send({ kind: 'report', report_kind: 'completed' })).isError, false)
  assert.equal(restoreTask(manager.session)?.revision, 2)
  assert.equal(sends.mock.callCount(), 3)
})
test('managed-write-hosts: write and edit reject before publishing bytes', async t => {
  const { ctx, main, start, host, root } = await boot(t, [{ hangAfter: [] }], undefined, false, true)
  const run = await start('manager', main, 'write-owner'), manager = ctx.agents.get(run.childId)!
  const path = host.tasks.path(main.id, manager.id), before = await readFile(path, 'utf8'), inode = (await stat(path)).ino
  let calls = 0
  const exec = (name: string, args: Record<string, unknown>, agent = manager) => executeTool(ctx.tools, { name, arguments: args,
    callId: ToolCallId(`managed-write-${++calls}`), agent, signal })
  const update = (revision: number, artifacts: unknown) => before.replace('revision: 0', `revision: ${revision}`).replace('artifacts: []', 'artifacts:' + (Array.isArray(artifacts) && artifacts.length ? '\n' + stringify(artifacts).trimEnd() : ' []'))
  const badWrite = await exec('write', { file_path: path, content: update(1, ['legacy-string']) })
  assert.equal(badWrite.isError, true)
  assert.match(JSON.stringify(badWrite), /expected-object/)
  const oldString = 'revision: 0', newString = 'revision: 1\nextra: irrelevant'
  const badEdit = await exec('edit', { file_path: path, old_string: 'artifacts: []', new_string: 'artifacts: [legacy-string]' })
  assert.equal(badEdit.isError, true)
  assert.match(JSON.stringify(badEdit), /expected-object/)
  assert.equal(await readFile(path, 'utf8'), before)
  assert.equal((await stat(path)).ino, inode)
  assert.equal(restoreTask(manager.session)?.revision, 0)
  const status = await exec('collab_status', {})
  assert.match(JSON.stringify(status), new RegExp(`revision=0; digest=${restoreTask(manager.session)!.digest}`))
  const fs = Reflect.get(ctx, 'fs') as { resolve(path: string): Promise<object>; writeText(target: object, content: string): Promise<object> }
  const fsTarget = await fs.resolve(path)
  await assert.rejects(fs.writeText(fsTarget, update(1, [])), /collab_update_task/, 'direct native filesystem methods have no tool owner')
  if (process.platform !== 'win32') {
    const alias = join(root, 'alias.md')
    await symlink(path, alias)
    assert.equal(await host.protectsTaskMutation(alias), true)
    assert.equal((await exec('write', { file_path: alias, content: update(1, ['invalid-alias']) })).isError, true)
    assert.equal(await readFile(path, 'utf8'), before)
  }
  const notOwner = await exec('edit', { file_path: path, old_string: oldString, new_string: newString }, main)
  assert.equal(notOwner.isError, true)
  assert.match(JSON.stringify(notOwner), /collab_update_task/)
  const legitimate = update(1, [{ label: 'proof' }])
  assert.equal((await exec('write', { file_path: path, content: legitimate })).isError, false)
  assert.equal(restoreTask(manager.session)?.revision, 1)
  assert.equal((await exec('edit', { file_path: path, old_string: 'revision: 1', new_string: 'revision: 2' })).isError, false)
  assert.equal(restoreTask(manager.session)?.revision, 2)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  const failFlush = t.mock.method(ctx.sessions, 'flush', async (session: Session) => session === manager.session && restoreTask(session)?.revision === 3 ? false : flush(session))
  const pending = update(3, [{ label: 'proof' }])
  const unconfirmed = await exec('write', { file_path: path, content: pending })
  assert.match(JSON.stringify(unconfirmed), /快照未确认/)
  assert.equal((await host.snapshot(main.id)).nodes[manager.id].task?.validation?.reasonCode, 'snapshot-pending')
  const after = (await stat(path)).ino
  failFlush.mock.restore()
  assert.equal((await exec('write', { file_path: path, content: pending })).isError, false)
  assert.equal((await stat(path)).ino, after)
  assert.equal((await host.snapshot(main.id)).nodes[manager.id].task?.source?.revision, 3)
  const normal = join(root, 'normal.txt')
  assert.equal((await exec('write', { file_path: normal, content: 'unmanaged\n' })).isError, false)
  assert.equal(await readFile(normal, 'utf8'), 'unmanaged\n')
})

test('managed-write-hosts: native write upgrades schemaVersion 1 legacy card and acknowledges commit', async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }], undefined, false, true)
  const id = 'legacy-review', path = host.tasks.path(main.id, id)
  await mkdir(join(path, '..'), { recursive: true })
  const before = '---\n' + stringify({
    schemaVersion: 1, rootSessionId: main.id, sessionId: id, revision: 0,
    status: 'in_progress', goal: 'Upgrade check', acceptance: [], subtasks: [], artifacts: [], next: 'Verify',
  }) + '---\n'
  await writeFile(path, before)
  const run = await start('manager', main, id), agent = ctx.agents.get(run.childId)!
  const result = await executeTool(ctx.tools, {
    name: 'write',
    arguments: { file_path: path, content: before.replace('revision: 0', 'revision: 1') },
    callId: ToolCallId('legacy-card-native-write'),
    agent,
    signal,
  })
  assert.equal(result.isError, false, JSON.stringify(result))
  const after = parseTask(await readFile(path, 'utf8'), main.id, id)
  assert.equal(after.schemaVersion, 2)
  assert.equal(after.revision, 1)
  assert.equal(restoreTask(agent.session)?.revision, 1)
})

test('artifact-write-before-validation and task-revision-and-digest-conflict', async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }, { hangAfter: [] }])
  const run = await start('manager', main, 'cas-owner'), manager = ctx.agents.get(run.childId)!
  const workerRun = await start('subagent-readonly', manager, 'cas-worker'), worker = ctx.agents.get(workerRun.childId)!
  const task = restoreTask(manager.session)!, path = host.tasks.path(main.id, manager.id), before = await readFile(path, 'utf8')
  let count = 0
  const exec = (agent: Agent, patch: Record<string, unknown>, delta = {}) => executeTool(ctx.tools, { name: 'collab_update_task', agent, callId: ToolCallId(`cas-${++count}`), signal,
    arguments: { expectedRevision: task.revision, expectedDigest: task.digest, patch, requestId: `r-${count}`, ...delta } })
  const invalid = await exec(manager, { artifacts: ['wrong'] })
  assert.match(JSON.stringify(invalid), /expected-object.*artifacts\[0\]|artifacts\[0\].*expected-object/)
  for (const [patch, fieldPath, message, allowedValues] of [
    [{ status: 'completed', acceptance: 'verified', next: [] }, 'acceptance', /array of at most 256 strings/],
    [{ status: 'completed', acceptance: ['verified'], next: [] }, 'next', /empty string/],
    [{ status: 'done', acceptance: ['verified'], next: '' }, 'status', /Use one of pending, in_progress, blocked, completed, failed/, ['pending', 'in_progress', 'blocked', 'completed', 'failed']],
    [{ goal: 42 }, 'goal', /16384 characters/],
    [{ subtasks: [{ id: 'local', status: 'done' }] }, 'subtasks[0].status', /Use one of/, ['pending', 'in_progress', 'blocked', 'completed', 'failed']],
    [{ nonNegotiables: [{ id: 'spaces are invalid', text: 'check' }] }, 'nonNegotiables[0].id', /Use a unique ID/],
  ] as const) {
    const result = await exec(manager, patch)
    assert.equal(result.isError, false)
    const block = result.content[0]
    assert.equal(block?.type, 'text')
    const value = JSON.parse(block.text)
    assert.equal(value.status, 'invalid')
    assert.equal(value.fieldPath, fieldPath)
    assert.match(value.message, /^Proposed TASK.md patch/)
    assert.match(value.message, message)
    assert.deepEqual(value.allowedValues, allowedValues)
  }
  assert.equal(await readFile(path, 'utf8'), before)
  assert.match(JSON.stringify(await exec(manager, { subtasks: [{ id: 'foreign', status: 'pending', childId: main.id }] })), /invalid-child-ownership/)
  assert.match(JSON.stringify(await exec(worker, { goal: 'other owner' })), /conflict/)
  const own = restoreTask(worker.session)!
  assert.match(JSON.stringify(await exec(worker, { goal: 'own card' }, { expectedRevision: own.revision, expectedDigest: own.digest })), /updated/)
  assert.match(JSON.stringify(await exec(manager, { goal: 'wrong revision' }, { expectedRevision: task.revision + 1 })), /conflict/)
  await writeFile(path, before + '\nexternal content\n')
  assert.match(JSON.stringify(await exec(manager, { goal: 'wrong digest' })), /conflict/)
  assert.match(await readFile(path, 'utf8'), /external content/)
  await writeFile(path, before)
  const [a, b] = await Promise.all([exec(manager, { status: 'completed', acceptance: ['verified'], next: '', artifacts: [{ label: 'artifact' }] }), exec(manager, { status: 'completed' })])
  assert.equal([a, b].filter(result => JSON.stringify(result).includes('updated')).length, 1)
  assert.equal([a, b].filter(result => JSON.stringify(result).includes('conflict')).length, 1)
  assert.equal(restoreTask(manager.session)?.revision, task.revision + 1)
  assert.equal(restoreTask(manager.session)?.fields.status, 'completed')
})

test('task-snapshot-flush-retry: reusing a request id after rename only catches up the snapshot', async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }])
  const run = await start('manager', main, 'cas-retry'), manager = ctx.agents.get(run.childId)!
  const task = restoreTask(manager.session)!, path = host.tasks.path(main.id, manager.id)
  const args = { expectedRevision: task.revision, expectedDigest: task.digest, patch: { goal: 'durable retry' }, requestId: 'stable-cas-request' }
  let calls = 0
  const update = () => executeTool(ctx.tools, { name: 'collab_update_task', agent: manager, callId: ToolCallId(`retry-${++calls}`), signal, arguments: args })
  const originalFlush = ctx.sessions.flush.bind(ctx.sessions)
  const flush = t.mock.method(ctx.sessions, 'flush', async (session: Session) => {
    if (session === manager.session && restoreTask(session)?.revision === task.revision + 1) throw new Error('snapshot checkpoint failed')
    return originalFlush(session)
  })
  assert.match(JSON.stringify(await update()), /file-written-snapshot-pending/)
  const written = await readFile(path, 'utf8'), inode = (await stat(path)).ino
  assert.match(written, /durable retry/)
  assert.equal((await host.snapshot(main.id)).nodes[manager.id].task?.validation?.reasonCode, 'snapshot-pending')
  assert.equal((await host.snapshot(main.id)).nodes[manager.id].task?.source?.revision, task.revision)
  flush.mock.restore()
  assert.match(JSON.stringify(await update()), /updated/)
  assert.match(JSON.stringify(await update()), /updated/)
  assert.equal((await stat(path)).ino, inode)
  assert.equal(await readFile(path, 'utf8'), written)
  const snapshots = manager.session.snapshotEvents(manager.session.inheritedEventCount).filter(event => String(event.type) === 'plugin:hypo-collab/task-snapshot' && (event.data as { revision: number }).revision === task.revision + 1)
  assert.equal(snapshots.length, 1)
})
async function waitForIdleSnapshot(host: CollaborationHost, viewer: string, ...ids: SessionId[]) {
  const timeout = 3000
  const deadline = AbortSignal.timeout(timeout)
  let tree: Awaited<ReturnType<CollaborationHost['snapshot']>> | undefined
  try {
    await until(async () => {
      const observed = await host.snapshot(viewer, [], deadline)
      tree = observed
      return ids.every(id => observed.nodes[id]?.state === 'idle')
    }, timeout)
  } catch (error) {
    const states = ids.map(id => `${id}=${tree?.nodes[id]?.state ?? 'missing'}`).join(', ')
    throw new Error(`Did not observe idle collaboration nodes; last snapshot: ${states}`, { cause: error })
  }
  assert.ok(tree)
  return tree
}

test('Loader native settled worker and Manager read idle-continuable without plugin result records',async t=>{
  const {start,host,clock}=await boot(t,[textResponse('worker final'),textResponse('manager plan')])
  clock.time=Date.now()+1000
  const worker=await start('subagent',undefined,'settled-worker');await worker.result
  const manager=await start('manager',undefined,'settled-manager');await manager.result
  // Activation settlement does not await the cold summary used by the root snapshot.
  const tree=await waitForIdleSnapshot(host, 'main', worker.childId, manager.childId)
  assert.equal(tree.nodes[worker.childId].state,'idle')
  assert.equal(tree.nodes[manager.childId].state,'idle')
  const runtime = (await host.snapshot('main', [worker.childId])).nodes[worker.childId].runtime
  assert.deepEqual(runtime?.prepared, { provider: 'mock', model: 'mock' })
  assert.equal(runtime?.dispatched, undefined)
  assert.equal(runtime?.actual, undefined)
})

test('[F17] Loader waits for a settled Manager whose cold summary has not been published', async t => {
  const { ctx, start, host, main } = await boot(t, [textResponse('manager plan')])
  const id = SessionId('delayed-summary-manager')
  const put = ColdIndex.prototype.put
  let held = true
  let publish: (() => void) | undefined
  t.mock.method(ColdIndex.prototype, 'put', function (this: ColdIndex, row: Parameters<typeof put>[0]) {
    if (row.header.id !== id || !held) return put.call(this, row)
    // Simulate a first root read with no usable summary. Live rows do not match the cold log revision.
    if (!row.revision.startsWith('live:')) publish = () => put.call(this, row)
  })

  const manager = await start('manager', main, id)
  await manager.result
  await until(() => ctx.sessions.get(id) === undefined)
  const snapshot = host.snapshot.bind(host)
  let first: Awaited<ReturnType<typeof snapshot>> | undefined
  t.mock.method(host, 'snapshot', async (...args: Parameters<typeof snapshot>) => {
    const tree = await snapshot(...args)
    if (!first) {
      first = tree
      held = false
      publish?.()
    }
    return tree
  })
  const ready = await waitForIdleSnapshot(host, main.id, id)
  assert.equal(first?.nodes[id]?.state, 'unknown')
  assert.deepEqual(first.nodes[id].partial, ['summary-pending'])
  assert.equal(ready.nodes[id].state, 'idle')
  assert.equal(ready.nodes[id].childAddress?.mode, 'continuable')
  assert.equal(ready.nodes[id].capabilities.send, true)
})

test('COL-009: a dispatch receipt invalidates cached scoped detail and terminal evidence verifies actual', async t => {
  const { ctx, main, host } = await boot(t, [])
  await waitFirst(host, main.id, first => !first.partial)
  const input = { viewerSessionId: main.id, rootId: main.id, nodeId: main.id }
  const route = (ctx.get('connection') as Connection).routes.get('/api/collab.detail')!
  const readDetail = async () => {
    const response = await route.fetch(new Request('http://local/api/collab.detail', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'model-detail', method: 'collab.detail', payload: input }) }))
    const result = (await response.json()).result
    assert.equal(result.ok, true)
    return result.value as Awaited<ReturnType<CollaborationHost['detail']>>
  }
  const before = await readDetail()
  assert.equal(before.node.runtime?.actual, undefined)
  const dispatched = { provider: 'route-source', model: 'model' }, actual = { provider: 'independent-source', model: 'observed-model' }
  const publish = async (phase: 'dispatch' | 'terminal') => {
    let dispose = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const committed = new Promise<void>(resolve => { dispose = host.onTreeCommit(event => { if (event.nodes.includes(main.id)) resolve() }) })
    try {
      appendDispatchReceipt(main.session, { version: 1, sessionId: main.id, logicalRequestId: 'model-test', attemptId: 'a', at: Date.now(),
        phase, route: dispatched, dispatched: true, evidence: phase === 'dispatch' ? 'transport' : 'response', ...(phase === 'terminal' ? { actual, outcome: 'success' } : {}) })
      await Promise.race([committed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('detail revision did not update')), 3000) })])
      return await readDetail()
    } finally { clearTimeout(timer); dispose() }
  }
  const sent = await publish('dispatch')
  assert.ok(sent.detailRevision > before.detailRevision)
  assert.equal(sent.node.runtime?.actual, undefined)
  assert.deepEqual(sent.node.runtime?.dispatched, dispatched)
  const terminal = await publish('terminal')
  assert.ok(terminal.detailRevision > sent.detailRevision)
  assert.deepEqual(terminal.node.runtime?.actual, actual)
})

test('Loader browser messaging restores a cold viewer without a prompt and keeps sender attribution',async t=>{
  const {ctx,main,start,host,adapter}=await boot(t,[textResponse('sender idle'),{hangAfter:[]}])
  const sender=await start('manager',main,'cold-viewer');await sender.result
  await until(()=>ctx.agents.get(sender.childId)===undefined)
  const receiver=await start('subagent',main,'message-target'),target=ctx.agents.get(receiver.childId)!
  const result=await host.action(sender.childId,'sendMessage',receiver.childId,{text:'same-tree message'},signal)
  assert.equal(result.ok,true)
  const messages=target.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.senderSessionId===sender.childId)
  assert.equal(messages.length,1)
  assert.equal(adapter.requests.length,2,'restoring the sender makes no synthetic model request')
})
test('Loader patrol leaves cold completed pre-plugin Manager settled without waking its parent',async t=>{
  const {ctx,main,start,host,clock,adapter}=await boot(t,[textResponse('plan only')])
  const run=await start('manager',main,'cold-unfinished-manager');await run.result
  await until(()=>ctx.agents.get(run.childId)===undefined)
  const observed=await ctx.sessionQuery.observeSession(run.childId)
  const activity=foldInspection(observed.events.slice(observed.inheritedEventCount),observed.header.createdAt).lastActivity
  observed[Symbol.dispose]()
  clock.time=activity+1800000
  await host.tick();await host.tick()
  const reports=main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='subagent-system-notice'&&m.attributionV1?.displayName==='协作巡检')
  assert.equal(reports.length,0)
  assert.equal((await host.snapshot(main.id)).nodes[run.childId].state,'idle')
  assert.equal(ctx.agents.get(run.childId),undefined,'inspection does not wake the anomalous node')
  assert.equal(adapter.requests.length,1,'only its parent is notified; no investigative model request is made')
})
test('Loader continued and continued-partial decisions do not block work or suppress a 30-minute Manager anomaly',async t=>{
  const {ctx,main,start,host,clock}=await boot(t,[toolCallResponse('continued-call','ask_late',{}),quietEndResponse('continued end')])
  const run=await start('manager',main,'continued-manager'),manager=ctx.agents.get(run.childId)!
  await until(()=>manager.session.snapshotEvents().some(e=>e.type==='turn/end'))
  const before=await host.snapshot(main.id)
  assert.equal(before.questions[0].status,'continued')
  assert.notEqual(before.nodes[manager.id].state,'waiting-user')
  const staged=await host.action(main.id,'stageAnswer',manager.id,{callId:'continued-call',questionId:'late-q',selected:['A'],expectedRevision:before.questions[0].revision},signal)
  assert.equal(staged.ok,true)
  const partial=await host.snapshot(main.id)
  assert.equal(partial.questions[0].status,'partial')
  assert.notEqual(partial.nodes[manager.id].state,'waiting-user')
  const activity=foldInspection(manager.session.snapshotEvents(manager.session.inheritedEventCount),manager.session.header.createdAt).lastActivity
  const count=()=>main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='subagent-system-notice'&&m.attributionV1?.displayName==='协作巡检').length
  clock.time=activity+1799000;await host.tick();assert.equal(count(),0)
  clock.time=activity+1800000;await host.tick();await host.tick();assert.equal(count(),1)
  assert.equal(host.inspector.health(manager.id)?.state,'abnormal')
})
test('Loader active foreground and foreground-partial questions wait normally beyond the Manager quiet deadline',async t=>{
  const {ctx,main,start,host,clock}=await boot(t,[toolCallResponse('foreground-call','ask_foreground',{})])
  const run=await start('manager',main,'foreground-manager'),manager=ctx.agents.get(run.childId)!
  await until(()=>ctx.userQuestions.query(manager.session).some(batch=>batch.callId==='foreground-call'))
  const before=await host.snapshot(main.id)
  assert.equal(before.nodes[manager.id].state,'waiting-user')
  const activity=foldInspection(manager.session.snapshotEvents(manager.session.inheritedEventCount),manager.session.header.createdAt).lastActivity
  clock.time=activity+1800001;await host.tick()
  assert.equal(host.inspector.health(manager.id)?.state,'waiting')
  const staged=await host.action(main.id,'stageAnswer',manager.id,{callId:'foreground-call',questionId:'first',selected:['A'],expectedRevision:before.questions[0].revision},signal)
  assert.equal(staged.ok,true)
  assert.equal((await host.snapshot(main.id)).nodes[manager.id].state,'waiting-user')
  await host.tick();await host.tick()
  const reports=main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='subagent-system-notice'&&m.attributionV1?.displayName==='协作巡检')
  assert.equal(reports.length,0)
})
test('Loader staged answers survive restart; stale panels conflict and repeated submissions echo accepted facts',async t=>{
  const first=await boot(t,[toolCallResponse('persist-batch','ask_batch',{}),textResponse('continue with an assumption')])
  const run=await first.start('manager',first.main,'staged-manager');await run.result
  await until(()=>first.ctx.agents.get(run.childId)===undefined)
  const shown=await first.host.snapshot(first.main.id),revision=shown.questions[0].revision
  await assert.rejects(first.host.action(first.main.id,'stageAnswer',run.childId,{callId:'persist-batch',questionId:'first',selected:['A']},signal),/expectedRevision/)
  const saved=await first.host.action(first.main.id,'stageAnswer',run.childId,{callId:'persist-batch',questionId:'first',selected:['A'],expectedRevision:revision},signal)
  assert.equal(saved.ok,true)
  assert.deepEqual(saved.questions?.find(q=>q.questionId==='first')?.staged,{selected:['A']})
  const stale=await first.host.action(first.main.id,'stageAnswer',run.childId,{callId:'persist-batch',questionId:'first',selected:['B'],expectedRevision:revision},signal)
  assert.equal(stale.ok,false);assert.equal(stale.message,'conflict')
  assert.deepEqual(stale.questions?.find(q=>q.questionId==='first')?.staged?.selected,['A'])
  assert.equal(stale.questions?.find(q=>q.questionId==='first')?.answer,undefined)
  await first.ctx.fiber.dispose()
  const second=await boot(t,[{hangAfter:[]}],first.root)
  const restored=await second.host.snapshot(second.main.id),savedFirst=restored.questions.find(q=>q.questionId==='first')!
  assert.equal(savedFirst.status,'partial');assert.equal(savedFirst.revision,saved.revision)
  assert.deepEqual(savedFirst.staged,{selected:['A']});assert.equal(savedFirst.answer,undefined)
  const skipped=await second.host.action(second.main.id,'stageAnswer',run.childId,{callId:'persist-batch',questionId:'second',selected:[],skipped:true,expectedRevision:savedFirst.revision},signal)
  assert.equal(skipped.ok,true)
  assert.deepEqual(skipped.questions?.find(q=>q.questionId==='second')?.staged,{selected:[],skipped:true})
  const answers=[{questionId:'first',selected:['A']},{questionId:'second',selected:[],skipped:true}]
  const conflict=await second.host.action(second.main.id,'answerQuestion',run.childId,{callId:'persist-batch',answers,expectedRevision:savedFirst.revision},signal)
  assert.equal(conflict.message,'conflict');assert.equal(conflict.ok,false)
  const accepted=await second.host.action(second.main.id,'answerQuestion',run.childId,{callId:'persist-batch',answers,expectedRevision:skipped.revision},signal)
  assert.equal(accepted.ok,true)
  await until(()=>second.adapter.requests.length===1)
  const repeated=await second.host.action(second.main.id,'answerQuestion',run.childId,{callId:'persist-batch',answers:[{questionId:'first',selected:['B']},{questionId:'second',selected:[],skipped:true}],expectedRevision:skipped.revision},signal)
  assert.equal(repeated.message,'already-submitted')
  assert.deepEqual(repeated.questions?.find(q=>q.questionId==='first')?.answer?.selected,['A'])
  assert.equal(repeated.questions?.find(q=>q.questionId==='first')?.staged,undefined)
  const manager=second.ctx.agents.get(run.childId)!
  assert.equal(manager.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='user-question-reply').length,1)
})
test('Loader cold-root answer reports an actionable open-main error instead of creating another root',async t=>{
  const {ctx,main,start,host,disposeMain}=await boot(t,[toolCallResponse('root-cold-call','ask_late',{}),textResponse('continue')])
  const run=await start('manager',main,'root-cold-asker');await run.result
  await until(()=>ctx.agents.get(run.childId)===undefined)
  const expectedRevision=(await host.snapshot(main.id)).questions[0].revision
  await disposeMain()
  await assert.rejects(host.action(main.id,'answerQuestion',run.childId,{callId:'root-cold-call',expectedRevision,answers:[{questionId:'late-q',selected:['A']}]},signal),/请先打开主会话/)
  assert.equal(ctx.agents.get(main.id),undefined)
  assert.equal(ctx.agents.get(run.childId),undefined)
})

test('Loader ordinary fork keeps delegate and an independent tree; real children retain admission limits', async t => {
  const { ctx, main, start, adapter, host } = await boot(t, [{ hangAfter: [] }, { hangAfter: [] }, { hangAfter: [] }])
  main.session.append('turn/start', { turn: 1 })
  main.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const boundary = SessionSeq(main.session.snapshotEvents().length - 1)
  const forkHandle = await ctx.agents.create({ sessionId: SessionId('ordinary-fork'), seed: buildForkSeed(main.session.snapshotEvents(), boundary), inheritedEventCount: SessionLogOffset(boundary + 1), meta: { parentSession: main.id, isSeeded: true, agentPreset: 'main' }, agentOptions: { provider: 'mock', model: 'mock' } })
  const fork = forkHandle.agent
  assert.equal(fork.ctx.get('tools')!.getAll(fork).some(tool => tool.name === 'delegate'), true)
  assert.equal((await executeTool(ctx.tools, { name: 'delegate', arguments: {}, agent: fork, callId: ToolCallId('fork-delegate'), signal })).isError, false)
  const tree = await host.snapshot(fork.id)
  assert.equal(tree.rootId, fork.id); assert.equal(tree.nodes[fork.id].parentId, undefined); assert.equal(tree.nodes[main.id], undefined)
  const managerRun = await start('manager', fork, 'fork-manager'), manager = ctx.agents.get(managerRun.childId)!
  const workerRun = await start('subagent', manager, 'fork-worker'), worker = ctx.agents.get(workerRun.childId)!
  await until(() => adapter.requests.length === 2)
  assert.equal(adapter.requests[0].tools?.some(tool => tool.name === 'delegate'), true)
  assert.equal(adapter.requests[1].tools?.some(tool => tool.name === 'delegate'), false)
  await assert.rejects(start('manager', manager, 'nested-manager'), /只有 Main/)
  await assert.rejects(start('subagent', worker, 'nested-worker'), /执行类不能|最多两层|exceeds maxDepth/)
  const subtree = await host.snapshot(worker.id)
  assert.equal(subtree.rootId, fork.id); assert.equal(subtree.nodes[manager.id].parentId, fork.id)
  await ctx.subagents.sendMessage(worker, manager.id, [{ type: 'text', text: 'fork subtree report' }], { signal, kind: 'message' })
  await assert.rejects(ctx.subagents.sendMessage(worker, main.id, [{ type: 'text', text: 'outside tree' }], { signal, kind: 'message' }), /outside|tree|同.*树|不在|permission|unauthorized/i)
  await host.tick()
  await ctx.sessions.flush(fork.session)
  await workerRun.dispose(); await managerRun.dispose(); await forkHandle.dispose()
  assert.equal(await host.rootId(fork.id), fork.id)
  const restored = await ctx.agents.resume({ resumeSessionId: fork.id, agentOptions: { provider: 'mock', model: 'mock' } })
  assert.equal(restored.agent.session.header.agentPreset, 'main')
  assert.equal(restored.agent.ctx.get('tools')!.getAll(restored.agent).some(tool => tool.name === 'delegate'), true)
  assert.equal((await host.snapshot(fork.id)).rootId, fork.id)
})

for (const preset of ['subagent', 'subagent-readonly', 'manager']) test(`Loader UI fork preserves ${preset} capability limits in an independent tree`, async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }], undefined, true)
  const fork = (await ctx.agents.create({ sessionId: SessionId('fork-' + preset), seed: [], inheritedEventCount: SessionLogOffset(0), meta: { parentSession: main.id, isSeeded: true, agentPreset: preset }, agentOptions: { provider: 'mock', model: 'mock' }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) } })).agent
  assert.equal((await host.snapshot(fork.id)).rootId, fork.id)
  const schemas = fork.ctx.get('tools')!.getAll(fork).map(tool => tool.name)
  if (preset === 'manager') {
    assert.equal(schemas.includes('delegate'), true)
    const worker = await start('subagent', fork, 'manager-fork-worker')
    assert.ok(ctx.agents.get(worker.childId))
    await assert.rejects(start('manager', fork, 'manager-fork-manager'), /只有 Main/)
  } else {
    assert.equal(schemas.includes('delegate'), false)
    assert.equal((await executeTool(ctx.tools, { name: 'delegate', arguments: {}, agent: fork, callId: ToolCallId('restricted-fork-delegate'), signal })).isError, true)
    await assert.rejects(start('subagent', fork, 'worker-fork-child'), /执行类不能/)
    await assert.rejects(ctx.userQuestions.ask({ agent: fork, questions: [{ id: 'fork-q', question: 'Worker fork?' }] }), /执行类不能直接问用户/)
    assert.ok(schemas.includes('browser_bridge'))
    if (preset === 'subagent-readonly') {
      assert.equal(schemas.includes('read'), true)
      assert.equal(schemas.includes('bash'), true)
      assert.equal((await executeTool(ctx.tools, { name: 'browser_bridge', arguments: {}, agent: fork, callId: ToolCallId('readonly-fork-browser'), signal })).isError, false)
    }
  }
})


test('Loader external receipts drive tool, RPC and inspection without local Sessions', async t => {
  const { ctx, main, start, host, clock } = await boot(t, [textResponse('native final')])
  const native = await start('subagent', main, 'native-control'); await native.result
  let resolveResult: (value: SubagentResult) => void = () => { throw new Error('result not initialized') }
  const result = new Promise<SubagentResult>(resolve => { resolveResult = resolve })
  ctx.subagents.registerProvider({ name: 'generic-acp', inheritsParentContext: false,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    async start(request) { request.signal.addEventListener('abort', () => resolveResult({ output: [], stopReason: 'aborted' }), { once: true }); return { id: SessionId('external-fixture'), result, async dispose() {} } } })
  const run = await ctx.subagents.startActivation({ provider: 'generic-acp', label: 'External fixture', request: { parent: main, prompt: [{ type: 'text', text: 'local mock only' }] }, delivery: 'parent', signal })
  const observed: string[] = [], observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
  ctx.sessionQuery.observeSession = async (id, options) => { observed.push(id); assert.notEqual(id, run.childId, 'external ID must never enter local Session reader'); return observe(id, options) }
  const receipt = (status: 'running' | 'completed' | 'error', cleanup = false) => recordExternalTask(main.session, { childId: run.childId, provider: 'generic-acp', model: 'flash', effort: 'low', role: 'executor', name: 'External fixture', at: clock.time, status, ...(status === 'running' ? { lastActivityAt: clock.time, updateCounts: { agent_message_chunk: 1 } } : {}),
    modelReceipt: { configured: { model: 'flash', effort: 'low', source: 'acp-config-options', confirmedAt: new Date(clock.time).toISOString() } }, ...(cleanup ? { cleanup: { status: 'failed', quiescence: 'unverified' } } : {}) })
  let tree = await host.snapshot(main.id)
  assert.equal(tree.nodes[run.childId].state, 'running'); assert.equal(tree.nodes['native-control'].state, 'idle')
  receipt('running'); tree = await host.snapshot(main.id)
  assert.equal(tree.nodes[run.childId].state, 'running'); assert.equal(tree.nodes[main.id].state, 'waiting-children')
  const runningBadge = await host.badge(main.id)
  assert.equal(runningBadge.total, 2); assert.equal(runningBadge.running, 1)
  assert.deepEqual(tree.nodes[run.childId].capabilities, { open: false, send: false, interrupt: true })
  await assert.rejects(host.action(main.id, 'sendMessage', run.childId, { text: 'forbidden' }, signal), /正在运行/)
  const tool = await executeTool(ctx.tools, { name: 'collab_status', arguments: {}, callId: ToolCallId('external-status'), agent: main, signal })
  assert.equal(tool.isError, false); assert.match(JSON.stringify(tool), /running.*generic-acp/)
  assert.match(JSON.stringify(tool), /configured=generic-acp\/flash low.*actual=未核验/)
  await host.tick(); assert.equal((await host.snapshot(main.id)).nodes[run.childId].health?.state, 'working')
  clock.time += 900000; await host.tick(); await host.tick()
  const reports = () => main.session.snapshotEvents().flatMap(e => e.type === 'agent/inbox/spliced' ? e.data.inserted : []).filter(m => m.source.kind === 'subagent-system-notice' && m.attributionV1?.displayName === '协作巡检')
  assert.equal(reports().length, 1); assert.match(JSON.stringify(reports()), /外部任务已超过无活动阈值/)
  receipt('completed'); await host.tick(); tree = await host.snapshot(main.id)
  assert.equal(tree.nodes[run.childId].state, 'done'); assert.equal(tree.nodes[run.childId].health, undefined)
  assert.equal((await host.badge(main.id)).running, 0)
  receipt('error', true); await host.tick(); await host.tick(); tree = await host.snapshot(main.id)
  assert.equal(tree.nodes[run.childId].state, 'error'); assert.match(tree.nodes[run.childId].stateDetail!, /清理失败/)
  assert.equal(tree.nodes[run.childId].health?.state, 'abnormal'); assert.equal(reports().length, 2)
  assert.ok(main.session.snapshotEvents().some(e => String(e.type) === 'plugin:hypo-collab/inspection' && JSON.stringify(e.data).includes(run.childId)))
  assert.equal(ctx.sessions.get(run.childId), undefined)
  const response = await (ctx.get('connection') as Connection).routes.get('/api/collab.snapshot')!.fetch(new Request('http://local/api/collab.snapshot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'external-tree', method: 'collab.snapshot', payload: { sessionId: main.id } }) }))
  assert.equal(response.status, 200); assert.match(JSON.stringify(await response.json()), /清理失败/)
  assert.equal(observed.includes(run.childId), false)
  resolveResult({ output: [], stopReason: 'completed' }); await run.result
})


test('Loader restores cold-Manager external inspection episodes from the writable Main ancestor', async t => {
  const first = await boot(t, [{ hangAfter: [] }, textResponse('inspection acknowledgement')])
  const run = await first.start('manager', first.main, 'cold-external-manager')
  const managerSession = first.ctx.agents.get(run.childId)!.session
  const childId = SessionId('cold-manager-external')
  managerSession.append('subagent/catalog', { version: 2, mode: 'external', childId, childCreatedAt: first.clock.time, label: 'External cold child' })
  await first.ctx.sessions.flush(managerSession)
  await until(() => first.adapter.requests.length === 1)
  await run.dispose(); await run.result; await until(() => first.ctx.agents.get(run.childId) === undefined)
  const effects: string[] = []
  const firstSend = first.ctx.subagents.sendMessage.bind(first.ctx.subagents)
  first.ctx.subagents.sendMessage = async (parent, child, content, options) => {
    if (options.systemNotice === '协作巡检' && options.effectId) effects.push(options.effectId)
    const accepted = await firstSend(parent, child, content, options)
    // Let the real acknowledgement settle so both episode writes exercise the writable Main ancestor.
    await until(() => first.ctx.agents.get(run.childId) === undefined)
    return accepted
  }
  await first.host.tick(); await first.host.tick()
  assert.equal(effects.length, 1); assert.match(effects[0], /cold-manager-external:1:/)
  const persisted = first.main.session.snapshotEvents().filter(e => String(e.type) === 'plugin:hypo-collab/inspection' && JSON.stringify(e.data).includes(childId))
  assert.ok(persisted.some(e => JSON.stringify(e.data).includes('"reportedTo":["cold-external-manager"]')), 'cold-child episode is stored on writable Main')
  await first.ctx.sessions.flush(first.main.session)
  const oldTime = first.clock.time
  await first.ctx.fiber.dispose()
  const second = await boot(t, [textResponse('inspection acknowledgement')], first.root)
  second.clock.time = oldTime + 100
  const secondSend = second.ctx.subagents.sendMessage.bind(second.ctx.subagents)
  second.ctx.subagents.sendMessage = async (parent, child, content, options) => { if (options.systemNotice === '协作巡检' && options.effectId) effects.push(options.effectId); return secondSend(parent, child, content, options) }
  await second.host.tick(); await second.host.tick()
  assert.equal(effects.length, 1, 'restored active episode must not report twice')
  const held = await second.ctx.subagents.acquireLive(second.main, run.childId, signal)
  try {
    const receipt = (status: 'running' | 'error') => recordExternalTask(held.agent.session, { childId, provider: 'generic-acp', model: 'flash', role: 'executor', name: 'External cold child', at: second.clock.time, status, ...(status === 'running' ? { lastActivityAt: second.clock.time, updateCounts: { tool_call: 1 } } : { cleanup: { status: 'failed', quiescence: 'unverified' } }) })
    receipt('running'); await second.host.tick()
    receipt('error'); await second.host.tick(); await second.host.tick()
    assert.equal(effects.length, 2); assert.match(effects[1], /cold-manager-external:2:/); assert.notEqual(effects[0], effects[1])
  } finally { held.release() }
})


test('107-node cold screen never observes unselected cold leaves; details and background complete independently', async t => {
  const { ctx, main, host, clock } = await boot(t, [])
  for (let n = 0; n < 106; n++) {
    const id = SessionId(`cold-${n}`)
    const child = ctx.sessions.prepare(id, {
      meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id },
      seed: [
        { type: 'turn/start', seq: SessionSeq(0), time: clock.now(), data: { turn: 1 } },
        { type: 'turn/end', seq: SessionSeq(1), time: clock.now(), data: { turn: 1, reason: { kind: 'completed' } } },
      ],
    })
    await using writer = await ctx.sessionPersistence.create(child.header)
    await writer.append(child.ownEvents())
    await writer.flush()
    main.session.append('subagent/catalog', { version: 0, childId: id, childCreatedAt: child.header.createdAt, mode: n === 0 ? 'one-shot' : 'continuable', label: `Child ${n}` })
  }
  clock.time += 172860000
  await until(() => Reflect.get(host, 'pendingSummaries').size === 0)
  const index = Reflect.get(host, 'coldIndex') as import('../src/perf.ts').ColdIndex
  await index.load(); index.rows.clear()
  const tree = Reflect.get(host, 'tree') as TreeOwner
  const snapshotSignals = new WeakSet<AbortSignal>(), sharedSnapshot = tree.sharedSnapshot.bind(tree)
  t.mock.method(tree, 'sharedSnapshot', <T>(id: SessionId, signal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>) =>
    sharedSnapshot(id, signal, requestSignal => {
      snapshotSignals.add(requestSignal)
      return read(requestSignal)
    }))
  const original = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery), foregroundReads: string[] = []
  const observer = t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof original>[1]) => {
    if (options?.signal && snapshotSignals.has(options.signal)) foregroundReads.push(id)
    return original(id, options)
  })
  const start = performance.now(), first = await host.snapshot(main.id), elapsed = performance.now() - start
  assert.equal(Object.keys(first.nodes).length, 107)
  assert.equal(foregroundReads.filter(id => id !== main.id).length, 0, 'the first screen requests no cold full-log observations')
  assert.equal(Object.values(first.nodes).filter(node => node.state === 'unknown').length, 106)
  assert.ok(first.partial?.length)
  const detailStart = performance.now(), detail = await host.snapshot(main.id, ['cold-0'])
  assert.equal(detail.nodes['cold-0'].detailLevel, 'full')
  assert.equal(detail.nodes['cold-0'].capabilities.send, false, 'one-shot cannot receive messages')
  assert.ok(foregroundReads.includes('cold-0'), 'the selected leaf is loaded independently of background completion')
  const detailMs = performance.now() - detailStart
  observer.mock.restore()
  await until(() => !Reflect.get(host, 'rebuildingTask'), 10000)
  clock.time += host.config.clientPollMs * 3 + 2000
  const completed = await host.snapshot(main.id)
  assert.ok(Object.values(completed.nodes).every(node => node.state !== 'unknown'))
  assert.equal(completed.nodes['cold-0'].label, 'Child 0')
  assert.equal(completed.nodes['cold-0'].childAddress?.mode, 'one-shot')
  assert.equal(completed.nodes['cold-0'].capabilities.send, false)
  assert.equal(completed.nodes['cold-0'].detailLevel, 'summary', 'one-shot permission is also enforced on the unviewed summary-only path')
  console.log(JSON.stringify({ microbenchmark: '107 tiny persisted logs, empty ColdIndex, no projection cache', firstScreenMs: elapsed, selectedDetailMs: detailMs, summariesReadyMs: performance.now() - start, firstColdBodyReads: 0 }))
})

for (const { failure, schedule } of [
  { failure: 'stat', schedule: 'inspection-overlap' },
  { failure: 'body', schedule: 'inspection-overlap' },
  { failure: 'body', schedule: 'background-first' },
] as const) test(`stale done summaries become unknown on ${failure} failure and recover after a successful read (${schedule})`, async t => {
  const { ctx, main, host, clock } = await boot(t, [])
  const child = await ctx.agents.create({ sessionId: SessionId('stale-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  child.agent.session.append('turn/start', { turn: 1 }); child.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  main.session.append('subagent/catalog', { version: 0, childId: child.agent.id, childCreatedAt: child.agent.session.header.createdAt, mode: 'one-shot', label: 'Old done' })
  await ctx.sessions.flush(child.agent.session); await child.dispose()
  await until(() => Reflect.get(host, 'pendingSummaries').size === 0)
  clock.time += 172860000
  await host.snapshot(main.id)
  await until(() => !Reflect.get(host, 'rebuildingTask'))
  clock.time += 2000
  assert.equal((await host.snapshot(main.id)).nodes['stale-child'].state, 'done')
  await until(() => !Reflect.get(host, 'rebuildingTask'))
  const persistence = ctx.get('sessionPersistence')!, stat = persistence.stat.bind(persistence)
  const original = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery), attempts: string[] = []
  // Install every fault before snapshot can enqueue a cold read.
  const observe = t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof original>[1]) => { attempts.push(id); if (id === SessionId('stale-child') && failure === 'body') throw new Error('body unreadable'); return original(id, options) })
  const broken = t.mock.method(persistence, 'stat', async (id: SessionId) => { if (id === SessionId('stale-child') && failure === 'stat') throw new Error('revision unreadable'); const value = await stat(id); return id === SessionId('stale-child') && value && failure === 'body' ? { ...value, revision: 'changed' as typeof value.revision } : value })
  assert.ok(persistence.locateRead)
  const locate = persistence.locateRead.bind(persistence)
  const locator = persistence as typeof persistence & { locateRead: typeof locate }
  const brokenLocator = t.mock.method(locator, 'locateRead', async (id: SessionId, options?: Parameters<typeof locate>[1]) => {
    // A verified ticket remains authoritative when only the legacy stat path fails.
    if (id === SessionId('stale-child') && failure === 'stat') throw new Error('revision unreadable')
    return locate(id, options)
  })
  const passes: import('../src/inspection.ts').InspectionNode[][] = [], tick = host.inspector.tick.bind(host.inspector)
  const inspection = t.mock.method(host.inspector, 'tick', async (nodes: readonly import('../src/inspection.ts').InspectionNode[]) => { passes.push([...nodes]); return tick(nodes) })
  clock.time += 2000
  const unknown = await host.snapshot(main.id)
  assert.equal(unknown.nodes['stale-child'].state, 'unknown')
  assert.ok(unknown.nodes['stale-child'].partial?.length)
  assert.notEqual(unknown.nodes['stale-child'].stateDetail, '不活跃 · 按需读取')
  if (schedule === 'background-first') await until(() => !Reflect.get(host, 'rebuildingTask'))
  await host.tick()
  // A queued unknown may be read before or after the inspection pass, not necessarily inside tick().
  await until(() => !Reflect.get(host, 'rebuildingTask'))
  assert.ok(attempts.includes('stale-child'), 'the injected read failure was exercised before the owned queue drained')
  assert.ok(passes.every(nodes => nodes.filter(node => node.id === child.agent.id).every(node => !node.evidence.terminal && node.evidence.responsible)), 'unknown is never supplied to inspection as terminal or responsibility-free')
  clock.time += 2000
  const afterFailure = await host.snapshot(main.id)
  assert.equal(afterFailure.nodes['stale-child'].state, 'unknown', 'failed background rebuilding never republishes old done')
  assert.ok(afterFailure.nodes['stale-child'].partial?.length)
  await until(() => !Reflect.get(host, 'rebuildingTask'))
  inspection.mock.restore(); observe.mock.restore(); broken.mock.restore(); brokenLocator.mock.restore()
  clock.time += 2000
  assert.equal((await host.snapshot(main.id, ['stale-child'])).nodes['stale-child'].state, 'done')
})



test('live descendants retain exact cold ancestors even when the cached topology omits them', async t => {
  const { ctx, main, host } = await boot(t, [])
  const manager = await ctx.agents.create({ sessionId: SessionId('ancestor'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id, agentPreset: 'manager' } })
  const leaf = await ctx.agents.create({ sessionId: SessionId('live-leaf'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: manager.agent.id } })
  leaf.agent.session.append('turn/start', { turn: 1 })
  await ctx.sessions.flush(manager.agent.session); await manager.dispose()
  const running = t.mock.getter(leaf.agent, 'status', () => 'running' as const)
  const snapshot = await host.snapshot(main.id)
  running.mock.restore()
  assert.equal(snapshot.nodes['live-leaf'].parentId, 'ancestor')
  assert.equal(snapshot.nodes.ancestor.parentId, main.id)
  assert.equal(snapshot.nodes.ancestor.detailLevel, 'full')
  assert.equal(snapshot.nodes['live-leaf'].state, 'running')
  await leaf.dispose()
})


test('inspection queues unknown summaries without declaring completion and checks their anomaly after rebuild', async t => {
  const { ctx, main, host, clock } = await boot(t, [])
  const child = await ctx.agents.create({ sessionId: SessionId('unknown-responsible'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  child.agent.session.append('turn/start', { turn: 1 })
  main.session.append('subagent/catalog', { version: 0, childId: child.agent.id, childCreatedAt: child.agent.session.header.createdAt, mode: 'continuable', label: 'Unknown responsibility' })
  await ctx.sessions.flush(child.agent.session); await child.dispose()
  await until(() => Reflect.get(host, 'pendingSummaries').size === 0)
  const index = Reflect.get(host, 'coldIndex') as import('../src/perf.ts').ColdIndex
  await index.load(); index.rows.clear()
  clock.time += 1000000
  const passes: import('../src/inspection.ts').InspectionNode[][] = [], original = host.inspector.tick.bind(host.inspector)
  t.mock.method(host.inspector, 'tick', async (nodes: readonly import('../src/inspection.ts').InspectionNode[]) => { passes.push([...nodes]); return original(nodes) })
  await host.tick()
  assert.ok(!passes[0].some(node => node.id === 'unknown-responsible' && (node.evidence.terminal || !node.evidence.responsible)), 'unknown never becomes a terminal/inactive inspection row')
  await until(() => !Reflect.get(host, 'rebuildingTask'))
  await host.tick()
  const inspected = passes.at(-1)!.find(node => node.id === 'unknown-responsible')
  assert.equal(inspected?.evidence.terminal, false)
  assert.equal(inspected?.evidence.responsible, true)
  assert.equal(host.inspector.health('unknown-responsible')?.state, 'abnormal', 'queued responsibility is checked on the next pass')
})


test('restart restores cold responsibility episodes from a settled cold Manager and allocates the next effect ID', async t => {
  const first = await boot(t, [])
  const parentId = SessionId('settled-receipt-owner'), childId = SessionId('cold-responsible-leaf')
  const manager = await first.ctx.agents.create({ sessionId: parentId, agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: first.root, origin: 'subagent', parentSession: first.main.id, agentPreset: 'manager' } })
  const worker = await first.ctx.agents.create({ sessionId: childId, agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: first.root, origin: 'subagent', parentSession: parentId } })
  worker.agent.session.append('turn/start', { turn: 1 })
  manager.agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Settled receipt owner', agentProvider: 'mock', agentModel: 'mock' })
  first.main.session.append('subagent/catalog', { version: 0, childId: parentId, childCreatedAt: manager.agent.session.header.createdAt, mode: 'continuable', label: 'Settled receipt owner' })
  manager.agent.session.append('subagent/catalog', { version: 0, childId, childCreatedAt: worker.agent.session.header.createdAt, mode: 'continuable', label: 'Cold responsible leaf' })
  appendPluginRecord(manager.agent.session, 'plugin:hypo-collab/inspection', { schemaVersion: 1, nodeId: childId, episode: 7, active: true, at: first.clock.time, health: { state: 'abnormal' }, reportedTo: [parentId] })
  manager.agent.session.append('turn/start', { turn: 1 }); manager.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await first.ctx.sessions.flush(worker.agent.session); await worker.dispose()
  await first.ctx.sessions.flush(manager.agent.session); await manager.dispose()
  await first.ctx.sessions.flush(first.main.session)
  await until(() => Reflect.get(first.host, 'pendingSummaries').size === 0)
  await first.ctx.fiber.dispose()
  const second = await boot(t, [textResponse('new inspection accepted')], first.root)
  second.clock.time = first.clock.time + 172860000
  t.mock.method(Date, 'now', () => second.clock.time)
  const effects: string[] = [], send = second.ctx.subagents.sendMessage.bind(second.ctx.subagents)
  second.ctx.subagents.sendMessage = async (parent, child, content, options) => {
    if (options.systemNotice === '协作巡检' && options.effectId) effects.push(options.effectId)
    const accepted = await send(parent, child, content, options)
    await until(() => second.ctx.agents.get(parentId) === undefined)
    return accepted
  }
  const replayed: import('../src/util.ts').ObservedEvent[] = [], restore = second.host.inspector.restore.bind(second.host.inspector)
  t.mock.method(second.host.inspector, 'restore', (id: string, provider: Parameters<typeof restore>[1]) => {
    const events = typeof provider === 'function' ? provider() : provider
    if (id === childId) replayed.push(...events)
    return restore(id, events)
  })
  await second.host.tick(); await second.host.tick()
  assert.ok(replayed.some(event => event.type === 'plugin:hypo-collab/inspection' && (event.data as { episode?: number }).episode === 7), 'late cold admission restores its settled ancestor receipt')
  assert.equal(second.host.inspector.health(childId)?.state, 'abnormal')
  assert.deepEqual(effects, [], 'the already reported episode seven is not delivered again')
  const resumed = await second.ctx.agents.resume({ resumeSessionId: childId, agentOptions: { provider: 'mock', model: 'mock' } })
  second.clock.time += 1000
  resumed.agent.session.append('turn/start', { turn: 2 })
  await second.ctx.sessions.flush(resumed.agent.session)
  await second.host.tick()
  assert.equal(second.host.inspector.health(childId)?.state, 'working', 'recent work closes the prior anomaly')
  await resumed.dispose(); await until(() => Reflect.get(second.host, 'pendingSummaries').size === 0)
  second.clock.time += 1000000
  await second.host.tick(); await second.host.tick()
  assert.deepEqual(effects, [`hypo-inspection:${childId}:8:${parentId}`], 'the next anomaly uses episode eight rather than a reused episode-one effect')
  assert.equal(second.adapter.requests.length, 1, 'the distinct new effect is accepted and reaches its cold Manager')
})

test('Loader user send reattaches external leaf and updates RPC capabilities without a local Session', async t => {
  const { ctx, main, host } = await boot(t, [textResponse('ack one'), textResponse('ack two')])
  let resolveFollowup!: (result: SubagentResult) => void
  const followup = new Promise<SubagentResult>(resolve => { resolveFollowup = resolve })
  const receipt = { remoteSessionId: 'remembered-remote', continuation: { state: 'fixture-policy' } }
  let calls = 0
  ctx.subagents.registerProvider({ name: 'resumable-acp', inheritsParentContext: false,
    capabilities: { externalModel: true, externalContinuation: true, agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    async start(request) {
      calls++
      if (calls > 1) { assert.deepEqual(request.continuation, { childId: 'resumable-leaf', remoteSessionId: 'remembered-remote', state: 'fixture-policy' }); assert.deepEqual(request.prompt, [{ type: 'text', text: '〔用户｜直接消息〕\n' }, { type: 'text', text: '本轮仍只做阅读和分析，请勿改动文件或环境。' }, { type: 'text', text: 'recall' }]); }
      return { id: SessionId('resumable-leaf'), result: calls === 1 ? Promise.resolve({ output: [{ type: 'text', text: 'first' }], stopReason: 'completed', modelReceipt: receipt }) : followup, async dispose() {} }
    },
  })
  const run = await ctx.subagents.startActivation({ provider: 'resumable-acp', label: 'Resumable', request: { parent: main, prompt: [{ type: 'text', text: 'remember' }], externalModel: { model: 'fixture' }, externalReadonlyTask: true }, signal, delivery: 'parent' })
  await run.result
  assert.deepEqual((await host.snapshot(main.id)).nodes[run.childId].capabilities, { open: false, send: true, interrupt: false })
  const action = await host.action(main.id, 'sendMessage', run.childId, { text: 'recall' }, signal)
  assert.equal(action.ok, true)
  const turn = main.session.snapshotEvents().findLast(event => event.type === 'subagent/external-turn');
  assert.equal(turn?.data.source?.kind, 'user');
  const node = (await host.snapshot(main.id)).nodes[run.childId];
  assert.equal(node.state, 'running');
  assert.equal(node.external?.readonly, 'instruction-only');
  const reader = externalRuntimeReader({ async observeSession(id) { assert.equal(id, main.id); return { cursor: 1, header: {}, events: main.session.ownEvents(), [Symbol.dispose]() {} }; } });
  const runtime = (await reader([main.id])).sessions.find(row => row.sessionId === run.childId)!;
  assert.equal(runtime.status, 'running');
  assert.equal(runtime.external?.readonly, 'instruction-only');
  await assert.rejects(host.action(main.id, 'sendMessage', run.childId, { text: 'overlap' }, signal), /正在运行/)
  resolveFollowup({ output: [{ type: 'text', text: 'remembered' }], stopReason: 'completed', modelReceipt: receipt })
  await ctx.subagents.waitForChildren(main)
  assert.equal((await host.snapshot(main.id)).nodes[run.childId].state, 'idle', 'a resumable follow-up end_turn stays continuable')
  assert.equal(ctx.sessions.get(run.childId), undefined)
  assert.equal(calls, 2)
})

test('Loader interrupt reports not-running honestly instead of claiming cancellation', async t => {
  const { ctx, main, host } = await boot(t, [textResponse('done')]);
  const run = await ctx.subagents.startActivation({ provider: 'spawn', request: { parent: main, prompt: [{ type: 'text', text: 'finish' }] }, label: 'Finished', signal, delivery: 'caller' });
  await run.result;
  const response = await host.action(main.id, 'interrupt', run.childId, {}, signal);
  assert.equal(response.ok, false); assert.match(response.message!, /not-running/);
});

test('Loader first reads reconcile old running external leaves once and remove child-wait and inspection alarms', async t => {
  const { ctx, main, host } = await boot(t, [textResponse('ack')]);
  const childId = SessionId('restart-external');
  ctx.subagents.registerProvider({ name: 'restart-acp', inheritsParentContext: false,
    capabilities: { externalContinuation: true, agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    async start() { return { id: childId, result: Promise.resolve({ output: [], stopReason: 'completed' as const, modelReceipt: { remoteSessionId: 'saved', continuation: {} } }), async dispose() {} }; } });
  const run = await ctx.subagents.startActivation({ provider: 'restart-acp', label: 'Restart leaf', request: { parent: main, prompt: [] }, signal, delivery: 'parent' });
  await run.result;
  main.session.append('subagent/external-turn', { descriptor: { childId, provider: 'restart-acp', cwd: '/tmp', remoteSessionId: 'saved', continuation: {} }, at: 0, status: 'running' });
  const before = main.session.snapshotEvents().length;
  const snapshots = await Promise.all([host.snapshot(main.id), host.snapshot(main.id)]);
  for (const tree of snapshots) { assert.equal(tree.nodes[childId].state, 'cancelled'); assert.equal(tree.nodes[childId].capabilities.send, true); assert.notEqual(tree.nodes[main.id].stateDetail, '等待子任务'); }
  assert.equal(main.session.snapshotEvents().slice(before).filter(event => event.type === 'subagent/external-turn').length, 1);
  await host.tick();
  assert.equal((await host.snapshot(main.id)).nodes[childId].health?.state, undefined);
});

test('Loader offline root projects old running without creating an Agent, then converges after explicit root open', async t => {
  const f = await boot(t, []), childId = SessionId('offline-external');
  f.main.session.append('subagent/catalog', { version: 2, mode: 'external', childId, childCreatedAt: 1, label: 'Offline leaf' });
  // Seed the legacy representation to exercise the cold reader; no production writer uses it.
  Reflect.apply(appendPluginRecord, undefined, [f.main.session, 'plugin:subagent/external-turn', { descriptor: { childId, provider: 'offline-acp', cwd: '/tmp', remoteSessionId: 'saved', continuation: {}, readonlyTask: true }, at: 0, status: 'running' }]);
  await f.ctx.sessions.flush(f.main.session);
  await f.disposeMain();
  const offline = await f.host.snapshot(f.main.id);
  assert.equal(f.ctx.agents.get(f.main.id), undefined);
  assert.equal(offline.nodes[childId].state, 'unknown'); assert.equal(offline.nodes[childId].external?.pendingReconciliation, true);
  assert.equal(offline.nodes[childId].external?.readonly, 'instruction-only');
  assert.equal(offline.nodes[childId].capabilities.send, false); assert.match(offline.nodes[childId].stateDetail!, /待根会话打开后对账/);
  await assert.rejects(f.host.action(f.main.id, 'sendMessage', childId, { text: 'wait' }, signal), /待根会话打开后对账/);
  await f.host.tick();
  const opened = await f.ctx.agents.resume({ resumeSessionId: f.main.id, agentOptions: { provider: 'mock', model: 'mock' } });
  const online = await f.host.snapshot(f.main.id);
  assert.equal(online.nodes[childId].state, 'cancelled'); assert.equal(online.nodes[childId].capabilities.send, true);
  assert.equal(online.nodes[childId].external?.pendingReconciliation, undefined);
  await opened.dispose();
});

for (const firstTurn of [false, true]) for (const failure of ['reject', 'cancel']) test(`Loader ACP ${firstTurn ? 'first start' : 'resume'} ${failure} with failed startup cleanup is durably unverified`, async t => {
  const { ctx, main, host, root } = await boot(t, []);
  const ready = join(root, 'startup-ready'), capture = join(root, 'acp-calls.jsonl');
  Object.assign(ctx.loader.builtins, { startupAcp: Acp, startupSubprocess: LocalSubprocess });
  const config = join(root, 'startup-acp.yml');
  await writeFile(config, stringify([
    { name: 'cordis:startupSubprocess' },
    { name: 'cordis:startupAcp', config: { providerName: 'startup-acp', command: process.execPath,
      args: [fileURLToPath(new URL('../../../packages/subagent/subagent-acp/tests/continuation-agent.mjs', import.meta.url))],
      permission: 'reject', initializeTimeoutMs: 5000, newSessionTimeoutMs: 5000,
      disposeEofGraceMs: 20, disposeGraceMs: 20, disposeExitTimeoutMs: 1000,
      env: { CONT_CAPTURE: capture, CONT_MEMORY: join(root, 'memory'), CONT_STARTUP_FAILURE: failure, CONT_STARTUP_READY: ready, ...(firstTurn ? { CONT_FAIL_NEW: '1' } : {}) } } },
  ]));
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } });
  await ctx.loader.await();
  const children: ReturnType<typeof ctx.subprocess.spawn>[] = [];
  let failCleanup = firstTurn;
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess);
  const spawnMock = t.mock.method(ctx.subprocess, 'spawn', (spec: Parameters<typeof spawn>[0]) => {
    const child = spawn(spec); children.push(child);
    return { ...child, async waitForExit(abort?: AbortSignal) {
      const exited = await child.waitForExit(abort);
      if (failCleanup && exited) throw new Error('fixture exit observation unavailable');
      return exited;
    } };
  });
  t.after(async () => { for (const child of children) { child.terminate(); await child.done; } });
  const start = (abort: AbortSignal) => ctx.subagents.startActivation({ provider: 'startup-acp', label: 'Startup leaf', delivery: 'parent', signal: abort,
    request: { parent: main, prompt: [{ type: 'text', text: 'remember' }], externalModel: { model: 'original', effort: 'medium' } } });
  let childId: SessionId | undefined;
  if (!firstTurn) {
    const first = await start(signal); childId = first.childId;
    assert.ok((await first.result).modelReceipt?.continuation); await first.dispose();
  }
  failCleanup = true;
  const ended: unknown[] = [];
  ctx.on('subagent/end', event => { ended.push(event); });
  const steer = t.mock.method(main, 'steer'), followup = t.mock.method(main, 'followup');
  const cancel = new AbortController();
  const attempt = firstTurn ? start(cancel.signal) : ctx.subagents.sendMessage(main, childId!, [{ type: 'text', text: 'recall' }], { signal: cancel.signal });
  const rejected = assert.rejects(attempt, { code: 'ACTIVATION_TEARDOWN_FAILED', cleanup: { status: 'failed', quiescence: 'unverified' } });
  if (failure === 'cancel') { await until(() => existsSync(ready), 5000); cancel.abort(); }
  await rejected;
  const turns = main.session.snapshotEvents().flatMap(event => event.type === 'subagent/external-turn' ? [event.data] : []);
  const terminal = turns.at(-1)!;
  childId = SessionId(terminal.descriptor.childId);
  const cleanup = { status: 'failed', quiescence: 'unverified' };
  assert.equal(terminal.status, 'error'); assert.equal(terminal.result?.stopReason, 'error');
  assert.deepEqual(terminal.result?.cleanup, cleanup);
  assert.equal(terminal.descriptor.continuation, undefined);
  assert.match(terminal.result!.diagnostic!, /quiescence is unverified/);
  assert.equal(turns.length, firstTurn ? 1 : 4);
  assert.equal(ended.length, 0, 'unaccepted startup has no synthetic lifecycle settlement');
  assert.equal(steer.mock.callCount(), 0); assert.equal(followup.mock.callCount(), 0);
  assert.equal(ctx.agents.get(childId), undefined); assert.equal(ctx.sessions.get(childId), undefined);
  const logs = (await readdir(join(root, 'sessions'), { recursive: true })).filter(name => name.endsWith('.jsonl'));
  assert.equal(logs.length, 1);
  const persisted = (await readFile(join(root, 'sessions', logs[0]), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(persisted.filter(event => event.type === 'subagent/external-turn').at(-1).data, terminal);
  const node = (await host.snapshot(main.id)).nodes[childId];
  assert.equal(node.state, 'error'); assert.match(node.stateDetail!, /清理失败.*未核验/);
  assert.deepEqual(node.external?.cleanup, cleanup); assert.equal(node.capabilities.send, false);
  const reader = externalRuntimeReader({ async observeSession(id) { assert.equal(id, main.id); return { cursor: 1, header: {}, events: main.session.ownEvents(), [Symbol.dispose]() {} }; } });
  const runtime = (await reader([main.id])).sessions.find(row => row.sessionId === childId)!;
  assert.equal(runtime.status, 'error'); assert.deepEqual(runtime.external?.cleanup, cleanup);
  const spawnCount = spawnMock.mock.callCount();
  await assert.rejects(ctx.subagents.sendMessage(main, childId, [], { signal }), { code: 'NOT_CONTINUABLE' });
  assert.equal(spawnMock.mock.callCount(), spawnCount);
  const calls = (await readFile(capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.filter(call => call.method === 'session/new').length, 1);
  assert.equal(calls.filter(call => call.method === 'session/resume').length, firstTurn ? 0 : 1);
  assert.equal(calls.filter(call => call.method === 'session/prompt').length, firstTurn ? 0 : 1);
  for (const child of children) assert.equal(await child.waitForExit(), true, 'real fixture processes are reaped despite injected observation failure');
});

test('cached badge excludes pre-process external running receipts while the root is offline without a body read', async t => {
  const f = await boot(t, []), childId = SessionId('offline-cached-external');
  f.main.session.append('subagent/catalog', { version: 2, mode: 'external', childId, childCreatedAt: 1, label: 'Cached external' });
  recordExternalTask(f.main.session, { childId, provider: 'generic-acp', model: 'fixture', role: 'executor', name: 'Cached external', at: 0, status: 'running' });
  await f.ctx.sessions.flush(f.main.session); await f.disposeMain();
  await until(() => Reflect.get(f.host, 'pendingSummaries').size === 0);
  const observe = t.mock.method(f.ctx.sessionQuery, 'observeSession');
  const badge = await f.host.badge(f.main.id);
  assert.equal(badge.total, 1); assert.equal(badge.running, 0); assert.equal(badge.partial, true);
  assert.equal(observe.mock.callCount(), 0, 'cached badge preserves the metadata-only path');
  observe.mock.restore();
  const snapshot = await f.host.snapshot(f.main.id);
  assert.equal(snapshot.nodes[childId].external?.pendingReconciliation, true);
  assert.deepEqual(snapshot.nodes[childId].capabilities, { open: false, send: false, interrupt: false });
  assert.equal(f.ctx.agents.get(f.main.id), undefined);
});


test('readonly-after-hot-reload: rules follow filtered tools and late writes remain unavailable', async t => {
  const {ctx, main, start, host, adapter, root} = await boot(t, [textResponse('A'), {hangAfter: []}, textResponse('B')])
  registerSessionExpertGuide(ctx, (agent, tools) => projectWorkRules(agent, tools, {
    settings: {}, directory: {}, roles: ['reviewer'], manualDir: join(root, 'roles'),
  }))
  const readonlyHandle = await ctx.agents.create({ sessionId: SessionId('readonly-live'), agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: root, origin: 'subagent', parentSession: main.id, agentPreset: 'subagent-readonly' } })
  const readonly = readonlyHandle.agent
  readonly.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Start' }] }))
  await readonly.whenIdle()
  const requestA = adapter.requests[0]!
  const workerRun = await start('subagent', main, 'worker-live')
  const worker = ctx.agents.get(workerRun.childId)!
  await until(() => adapter.requests.length === 2)
  let writes = 0
  for (const name of ['late_write', 'runtime_status', 'agent_teams_late']) {
    ctx.tools.register(defineTool({name, description: name, parameters: {},
      output: {schema: {type: 'string'}, render: (_args, value) => [{type: 'text', text: value}]},
      execute: async () => { if (name === 'late_write') writes++; return name },
    }))
  }
  const names = (agent: Agent) => ctx.tools.getAll(agent).map(tool => tool.name)
  const invoke = (agent: Agent, name: string) => executeTool(ctx.tools, {agent, name, arguments: {}, callId: ToolCallId('late-' + name), signal})
  assert.equal(names(readonly).includes('late_write'), false)
  assert.equal(names(readonly).includes('runtime_status'), false)
  assert.equal(names(worker).includes('late_write'), true)
  for (const name of ['delegate', 'ask_user_question', 'agent_teams_late', 'workflow']) {
    assert.equal(names(worker).includes(name), false)
    assert.equal((await invoke(worker, name)).isError, true)
  }
  assert.equal((await invoke(readonly, 'late_write')).isError, true)
  assert.equal(writes, 0)
  host.config.readonlyAllow = [...host.config.readonlyAllow, 'runtime_status']
  assert.equal(names(readonly).includes('runtime_status'), true)
  assert.notEqual((await invoke(readonly, 'runtime_status')).isError, true)
  host.config.workerDeny = [...host.config.workerDeny, 'late_write']
  assert.equal(names(worker).includes('late_write'), false)
  assert.equal((await invoke(worker, 'late_write')).isError, true)
  assert.equal(writes, 0)
  readonly.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] }))
  await readonly.whenIdle()
  const requestB = adapter.requests[2]!
  const rules = (options: typeof requestB) => options.messages.filter(message => message.source?.kind === 'vsp-work-rules')
  assert.equal(rules(requestA).length, 1)
  assert.equal(rules(requestB).length, 1)
  assert.notDeepEqual(rules(requestA), rules(requestB))
  assert.match(JSON.stringify(rules(requestB)), /只读/u)
  assert.equal(requestA.tools?.some(tool => tool.name === 'runtime_status'), false)
  assert.equal(requestB.tools?.some(tool => tool.name === 'runtime_status'), true)
  assert.equal(requestB.tools?.some(tool => tool.name === 'late_write'), false)
  assert.equal(readonly.session.ownEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'vsp-work-rules-notice').length, 1)
})

function appendCatalogChild(ctx: Context, parent: Session, name: string, label = name) {
  const child = ctx.sessions.create(SessionId(name), { meta: { cwd: parent.header.cwd, origin: 'subagent', parentSession: parent.id } })
  child.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label, agentProvider: 'mock', agentModel: 'mock' })
  parent.append('subagent/catalog', { version: 0, childId: child.id, childCreatedAt: child.header.createdAt, mode: 'continuable', label })
  return child
}

async function waitFirst(host: CollaborationHost, viewer: string, ready: (first: Awaited<ReturnType<CollaborationHost['first']>>) => boolean) {
  return new Promise<Awaited<ReturnType<CollaborationHost['first']>>>((resolve, reject) => {
    const stop = host.onTreeCommit(() => { void read() })
    const timer = setTimeout(() => { stop(); reject(new Error('first layer did not reach expected committed state')) }, 10000)
    async function read() {
      try {
        const first = await host.first(viewer)
        if (ready(first)) { clearTimeout(timer); stop(); resolve(first) }
      } catch (error) { clearTimeout(timer); stop(); reject(error) }
    }
    void read()
  })
}

test('cold row presents its own dispatched model and saved next choice without opening the Session', async t => {
  const { ctx, host, main } = await boot(t, [])
  const childId = SessionId('cold-model-row')
  const { agent, dispose } = await ctx.agents.create({ sessionId: childId, agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Cold model row' })
  const route = { provider: 'mock', model: 'sent-model' }, at = Date.now()
  appendDispatchReceipt(agent.session, { version: 1, sessionId: childId, logicalRequestId: 'cold-model-row:1:1', attemptId: 'a', route, at, phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'success' })
  const pending = { provider: 'mock', model: 'next-model' }
  agent.session.append('model/selection', pending)
  assert.equal(await ctx.sessions.flush(agent.session), true)
  await dispose()
  main.session.append('subagent/catalog', { version: 0, childId, childCreatedAt: agent.session.header.createdAt, mode: 'continuable', label: 'Cold model row' })
  await waitFirst(host, main.id, first => !first.partial && !!first.nodes[childId])
  await host.first(main.id, undefined, 'follow')
  const value = await waitFirst(host, main.id, first => !!first.nodes[childId]?.runtime?.observedModel)
  assert.equal(ctx.sessions.get(childId), undefined)
  assert.equal(ctx.agents.get(childId), undefined)
  assert.deepEqual(value.nodes[childId]?.runtime, { sessionId: childId, history: [], observedModel: { route, evidence: 'dispatched' }, nextModel: pending,
    execution: { attemptId: 'a', phase: 'terminal', route, dispatched: true, outcome: 'success' } })

  const writer = await ctx.sessionPersistence.open(childId, 'write')
  const replacement = { provider: 'mock', model: 'new-next-model' }
  try {
    const { events } = await writer.read()
    await writer.append([{ type: 'model/selection', seq: SessionSeq(events.length), time: Date.now(), data: replacement }])
    await writer.flush()
  } finally { await writer.close() }
  const trigger = SessionId('external-refresh-trigger')
  main.session.append('subagent/catalog', { version: 2, childId: trigger, childCreatedAt: Date.now(), mode: 'external' })
  const refreshed = await waitFirst(host, main.id, first => first.nodes[trigger] !== undefined)
  assert.deepEqual(refreshed.nodes[childId]?.runtime?.nextModel, replacement)
  assert.equal(ctx.sessions.get(childId), undefined)
})

test('cold Manager hydration publishes pending question owners and badge counts', async t => {
  const { ctx, host, main } = await boot(t, [])
  const id = SessionId('cold-question-manager')
  const session = Session.create(id, [], { id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), isSeeded: false,
    origin: 'subagent', parentSession: main.id, agentPreset: 'manager', ...(main.session.header.cwd === undefined ? {} : { cwd: main.session.header.cwd }) })
  session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Cold Manager' })
  const callId = ToolCallId('cold-decision')
  session.append('user-question/batch', { sessionId: id, asker: id, callId, createdAt: 1, revision: 0, status: 'open', answers: [],
    questions: [{ id: 'decision', question: 'Which saved option should we use?' }] })
  const writer = await ctx.sessionPersistence.create(session.header)
  try {
    await writer.append(session.ownEvents())
    await writer.flush()
  } finally { await writer.close() }
  main.session.append('subagent/catalog', { version: 0, childId: id, childCreatedAt: session.header.createdAt, mode: 'continuable', label: 'Cold Manager' })
  await waitFirst(host, main.id, first => !!first.nodes[id])
  await host.first(main.id, undefined, 'follow')
  await waitFirst(host, main.id, first => first.counts.pendingDecisions === 1)
  assert.equal((await host.firstBadge(main.id)).decisions, 1)
  const questions = await host.questions({ rootId: main.id, viewerSessionId: main.id })
  assert.equal(questions.questions.length, 1)
  assert.equal(questions.questions[0]?.callId, callId)
  assert.equal(ctx.sessions.get(id), undefined)
})

test('cold rows hydrated in one batch commit once', async t => {
  const { ctx, host, main } = await boot(t, [])
  const ids: SessionId[] = []
  for (const name of ['batch-a', 'batch-b', 'batch-c']) {
    const childId = SessionId(name)
    const { agent, dispose } = await ctx.agents.create({ sessionId: childId, agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
    agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: name })
    appendDispatchReceipt(agent.session, { version: 1, sessionId: childId, logicalRequestId: `${name}:1:1`, attemptId: 'a', route: { provider: 'mock', model: name }, at: Date.now(), phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'success' })
    assert.equal(await ctx.sessions.flush(agent.session), true)
    await dispose()
    main.session.append('subagent/catalog', { version: 0, childId, childCreatedAt: agent.session.header.createdAt, mode: 'continuable', label: name })
    ids.push(childId)
  }
  const before = await waitFirst(host, main.id, first => !first.partial && ids.every(id => !!first.nodes[id]))
  await host.first(main.id, undefined, 'follow')
  const after = await waitFirst(host, main.id, first => ids.every(id => !!first.nodes[id]?.runtime?.observedModel))
  assert.equal(after.revision - before.revision, 1)
})

test('cold rows receive their model while the root page stays incomplete after a failed rebuild', async t => {
  const { ctx, host, main } = await boot(t, [])
  const childId = SessionId('cold-partial-row')
  const { agent, dispose } = await ctx.agents.create({ sessionId: childId, agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Cold partial row' })
  const route = { provider: 'mock', model: 'sent-model', reasoningEffort: 'high' }
  agent.session.append('turn/start', { turn: 1 })
  appendDispatchReceipt(agent.session, { version: 1, sessionId: childId, logicalRequestId: 'cold-partial-row:1:1', attemptId: 'a', route, at: Date.now(), phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'success' })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(await ctx.sessions.flush(agent.session), true)
  await dispose()
  main.session.append('subagent/catalog', { version: 0, childId, childCreatedAt: agent.session.header.createdAt, mode: 'continuable', label: 'Cold partial row' })
  await waitFirst(host, main.id, first => !first.partial && !!first.nodes[childId])
  // The next root rebuild fails and leaves the root page incomplete, as a timed-out build does.
  const tree = Reflect.get(host, 'tree') as { index: { write(...args: unknown[]): unknown }; refresh(...args: unknown[]): unknown }
  t.mock.method(tree, 'refresh', () => undefined)
  tree.index.write(main.id, [], Date.now(), { parentId: main.id, expected: new Set(), complete: false })
  const partial = await host.first(main.id, undefined, 'follow')
  assert.equal(partial.partial, true)
  assert.equal(partial.nodes[childId]?.runtime?.observedModel, undefined)
  const value = await new Promise<Awaited<ReturnType<CollaborationHost['first']>>>((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error('cold row was not hydrated')) }, 10000)
    const stop = host.onTreeCommit(() => { void host.first(main.id, undefined, 'follow').then(first => {
      if (first.nodes[childId]?.runtime?.observedModel) { clearTimeout(timer); stop(); resolve(first) }
    }, reject) })
  })
  assert.equal(value.partial, true, 'hydration does not depend on root page coverage')
  assert.deepEqual(value.nodes[childId]?.runtime?.observedModel, { route, evidence: 'dispatched' })
  assert.equal(value.nodes[childId]?.state, 'idle')
})

test('cold row adopts its settled folded state with the model, never an active one', async t => {
  const { ctx, host, main } = await boot(t, [])
  const childId = SessionId('cold-settled-row')
  const { agent, dispose } = await ctx.agents.create({ sessionId: childId, agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Cold settled row' })
  const route = { provider: 'mock', model: 'sent-model' }
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  appendDispatchReceipt(agent.session, { version: 1, sessionId: childId, logicalRequestId: 'cold-settled-row:1:1', attemptId: 'a', route, at: Date.now(), phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'success' })
  assert.equal(await ctx.sessions.flush(agent.session), true)
  await dispose()
  main.session.append('subagent/catalog', { version: 0, childId, childCreatedAt: agent.session.header.createdAt, mode: 'continuable', label: 'Cold settled row' })
  await waitFirst(host, main.id, first => !first.partial && !!first.nodes[childId])
  await host.first(main.id, undefined, 'follow')
  const value = await waitFirst(host, main.id, first => !!first.nodes[childId]?.runtime?.observedModel)
  assert.equal(ctx.sessions.get(childId), undefined)
  assert.ok(['idle', 'done', 'error', 'cancelled'].includes(value.nodes[childId]!.state), value.nodes[childId]!.state)
})

test('a previously resident settled row refolds on its first disk revision', async t => {
  const { ctx, host, main } = await boot(t, [])
  const childId = SessionId('resident-to-disk')
  const { agent, dispose } = await ctx.agents.create({ sessionId: childId, agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: main.session.header.cwd, origin: 'subagent', parentSession: main.id } })
  const previous = { provider: 'mock', model: 'resident-model' }
  agent.session.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: childId })
  agent.session.append('turn/start', { turn: 1 })
  appendDispatchReceipt(agent.session, { version: 1, sessionId: childId, logicalRequestId: 'resident-to-disk:1:1', attemptId: 'a',
    route: { provider: 'mock', model: 'sent-model' }, at: Date.now(), phase: 'terminal', dispatched: true, evidence: 'transport', outcome: 'success' })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  agent.session.append('model/selection', previous)
  main.session.append('subagent/catalog', { version: 0, childId, childCreatedAt: agent.session.header.createdAt, mode: 'continuable', label: childId })
  const resident = await waitFirst(host, main.id, first => first.nodes[childId] !== undefined)
  assert.deepEqual(resident.nodes[childId]?.runtime?.nextModel, previous)
  assert.equal(await ctx.sessions.flush(agent.session), true)
  await dispose()
  assert.equal(ctx.sessions.get(childId), undefined)

  const replacement = { provider: 'mock', model: 'disk-model' }
  const writer = await ctx.sessionPersistence.open(childId, 'write')
  try {
    const { events } = await writer.read()
    await writer.append([{ type: 'model/selection', seq: SessionSeq(events.length), time: Date.now(), data: replacement }])
    await writer.flush()
  } finally { await writer.close() }
  const trigger = SessionId('disk-revision-refresh')
  main.session.append('subagent/catalog', { version: 2, childId: trigger, childCreatedAt: Date.now(), mode: 'external' })
  const updated = await waitFirst(host, main.id, first => first.nodes[trigger] !== undefined)
  assert.deepEqual(updated.nodes[childId]?.runtime?.nextModel, replacement)
  assert.equal(ctx.sessions.get(childId), undefined)
})

test('first-layer-154: verified Main now, direct rows only, and one explicit parent page', async t => {
  const { ctx, host, main } = await boot(t, [])
  const reads = t.mock.method(ctx.sessionQuery, 'observeSession')
  const children = Array.from({ length: 153 }, (_, i) => appendCatalogChild(ctx, main.session, `first-${String(i).padStart(3, '0')}`))
  const deep = appendCatalogChild(ctx, children[0]!, 'first-deep')
  const first = await host.first(main.id)
  assert.ok(first.nodes[main.id]); assert.equal(first.partial, true)
  const ready = await waitFirst(host, main.id, first => !first.partial && Object.keys(first.nodes).length === 154)
  assert.equal(ready.nodes[deep.id], undefined)
  assert.ok(Object.values(ready.nodes).every(n => n.activity.length === 0 && n.runtime?.history.length === 0 && !n.runtime.observedModel && n.task === undefined))
  assert.equal(reads.mock.callCount(), 0, 'no Session observation / body read for a ready live layer')
  const now = performance.now(), stat = t.mock.method(ctx.sessionPersistence, 'stat')
  const badge = await host.firstBadge(main.id)
  assert.ok(badge.total >= 153)
  const route = (ctx.get('connection') as Connection).routes.get('/api/collab.first')
  assert.ok(route, 'the Loader owns the registered first-layer endpoint')
  const response = await route.fetch(new Request('http://127.0.0.1/api/collab.first', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'first-154', method: 'collab.first', payload: { viewerSessionId: main.id } }) }))
  const wire = await response.text()
  assert.equal(JSON.parse(wire).result.value.rootId, main.id)
  assert.equal(stat.mock.callCount(), 0)
  t.diagnostic(JSON.stringify({ scenario: 'first-layer-154', hostReadAndSerializeMs: performance.now() - now, responseBytes: Buffer.byteLength(wire), firstCalls: 1, childrenCallsBeforeExpand: 0, detailCallsBeforeExpand: 0, sessionStatCalls: 0, sessionObservationCalls: 0 }))
  const target = { viewerSessionId: main.id, rootId: main.id, parentId: children[0]!.id, epoch: ready.epoch }
  const page = await host.children(target)
  assert.ok(page.nodes[deep.id], 'the registered resident child is indexed before an explicit expand')
  const stranger = ctx.sessions.create(SessionId('other-154'), { meta: { cwd: main.session.header.cwd } })
  await assert.rejects(host.detail({ viewerSessionId: stranger.id, rootId: main.id, nodeId: deep.id }), { code: 'collab-forbidden' })
  const small = await host.children({ ...target, parentId: main.id, limit: 1 })
  assert.equal(small.hasMore, true); assert.ok(small.nextCursor)
  const more = await host.children({ ...target, parentId: main.id, limit: 1, cursor: small.nextCursor, parentRevision: small.parentRevision })
  assert.notDeepEqual(Object.keys(small.nodes), Object.keys(more.nodes))
  await assert.rejects(host.children({ ...target, parentId: main.id, viewerSessionId: children[0]!.id, cursor: small.nextCursor }), { code: 'stale-parent' })
  const replacement = appendCatalogChild(ctx, main.session, 'next-child')
  await waitFirst(host, main.id, first => first.nodes[replacement.id] !== undefined)
  await assert.rejects(host.children({ ...target, parentId: main.id, cursor: small.nextCursor }), { code: 'stale-parent' })
  const childView = await host.first(children[0]!.id)
  assert.equal(childView.nodes[children[0]!.id]?.current, true)
  assert.equal(ready.nodes[children[0]!.id]?.current, false)
})

test('workload: summary and detail use the same resident sample without reading the log', async t => {
  const { ctx, host, main, clock } = await boot(t, [])
  const initial = await waitFirst(host, main.id, first => !first.partial)
  const read = t.mock.method(ctx.sessionQuery, 'observeSession')
  main.session.append('turn/start', { turn: 1 })
  main.session.append('step/start', { turn: 1, step: 1 })
  main.session.append('step/end', { turn: 1, step: 1 })
  const end = main.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const after = await waitFirst(host, main.id, first => first.revision > initial.revision && first.nodes[main.id]?.workload?.asOfSeq === end.seq)
  const row = after.nodes[main.id]!
  clock.time += 60 * 60 * 1000
  const detail = await host.detail({ rootId: main.id, viewerSessionId: main.id, nodeId: main.id })
  assert.deepEqual(detail.node.workload, row.workload)
  assert.deepEqual(detail.node.workloadText, row.workloadText)
  assert.equal(row.workload?.steps, 1)
  assert.equal(row.workload?.compactions, 0)
  assert.equal(row.workload?.context, null)
  assert.equal(read.mock.callCount(), 0)
})

test('event-isolation: other roots and text deltas retain the first resource revision', async t => {
  const { ctx, host, main } = await boot(t, [])
  const before = await waitFirst(host, main.id, first => !first.partial)
  const other = ctx.sessions.create(SessionId('unrelated-tree'), { meta: { cwd: main.session.header.cwd } })
  const unrelated = appendCatalogChild(ctx, other, 'unrelated-child')
  await waitFirst(host, other.id, first => !!first.nodes[unrelated.id] && !first.partial)
  assert.equal((await host.first(main.id)).revision, before.revision)
  for (let i = 0; i < 200; i++) ctx.emit('agent/assistant-stream', { agent: main, frame: { type: 'chunk', attemptId: LlmAttemptId('burst'), revision: 1, index: i, chunk: { type: 'text-delta', index: 0, text: 'x' }, time: Date.now() } })
  assert.equal((await host.first(main.id)).revision, before.revision)
  const one = appendCatalogChild(ctx, main.session, 'changed-root')
  const changed = await waitFirst(host, main.id, first => !!first.nodes[one.id])
  assert.ok(changed.revision > before.revision)
  assert.equal(changed.epoch, before.epoch)
})


async function coldFixture(ctx: Context, cwd: string, rootId: string) {
  const root = ctx.sessions.prepare(SessionId(rootId), { meta: { cwd } })
  await using rootWriter = await ctx.sessionPersistence.create(root.header)
  const stopRoot = ctx.sessions.enter(root)
  ctx.sessions.announce(root)
  const child = ctx.sessions.prepare(SessionId(`${rootId}-large-child`), { meta: { cwd, origin: 'subagent', parentSession: root.id } })
  await using childWriter = await ctx.sessionPersistence.create(child.header)
  const stopChild = ctx.sessions.enter(child)
  ctx.sessions.announce(child)
  const body = 'synthetic log body '.repeat(65536)
  try {
    child.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: body }] }), { surfaceOp: 'append' })
    root.append('subagent/catalog', { version: 0, childId: child.id, childCreatedAt: child.header.createdAt, mode: 'continuable', label: 'Synthetic child' })
    assert.equal(await ctx.sessions.flush(child), true)
    assert.equal(await ctx.sessions.flush(root), true)
  } finally { await stopChild(); await stopRoot() }
  return { rootId: root.id, childId: child.id, bodyBytes: Buffer.byteLength(body) }
}

async function readProcessIo(): Promise<Record<string, number>> {
  if (process.platform !== 'linux') return {}
  const text = await readFile('/proc/self/io', 'utf8')
  return Object.fromEntries(text.trim().split('\n').map(line => { const [key, value] = line.split(':'); return [key!, Number(value)] }))
}

test('cold-fairness: four roots deliver confirmed Main independently without decoding children', async t => {
  const firstHost = await boot(t, [])
  assert.equal(await firstHost.ctx.sessions.flush(firstHost.main.session), true)
  const fixtures: Awaited<ReturnType<typeof coldFixture>>[] = []
  for (let i = 0; i < 4; i++) fixtures.push(await coldFixture(firstHost.ctx, firstHost.root, `cold-fair-${i}`))
  await firstHost.ctx.fiber.dispose()
  // Use a new derived index and an unopened Session store backed by the same durable logs.
  const config = join(firstHost.root, 'collaboration')
  const oldIndex = join(config, 'collab-snapshot-v1.sqlite')
  await import('node:fs/promises').then(async fs => { if (existsSync(oldIndex)) await fs.rename(oldIndex, `${oldIndex}.initial`) })
  const { ctx, host } = await boot(t, [], firstHost.root)
  const pending: { id: string; started: number; ended?: number; decodedEvents?: number; decodedJsonBytes?: number }[] = []
  const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
  let hold!: () => void, enter!: () => void
  const active = new Promise<void>(resolve => { enter = resolve })
  const release = new Promise<void>(resolve => { hold = resolve })
  t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof observe>[1]) => {
    const row: typeof pending[number] = { id, started: performance.now() }
    pending.push(row)
    if (id === fixtures[0]!.rootId) { enter(); await release }
    const result = await observe(id, options)
    row.ended = performance.now(); row.decodedEvents = result.events.length; row.decodedJsonBytes = Buffer.byteLength(JSON.stringify(result.events))
    return result
  })
  const stat = t.mock.method(ctx.sessionPersistence, 'stat')
  const ioBefore = await readProcessIo(), started = performance.now()
  try {
    const indexes = await Promise.all(fixtures.map(fixture => host.first(fixture.rootId)))
    assert.ok(indexes.every((first, i) => first.partial && first.nodes[fixtures[i]!.rootId] && Object.keys(first.nodes).length === 1))
    await active
    const independent = await Promise.all(fixtures.slice(1).map(fixture => waitFirst(host, fixture.rootId, value => !!value.nodes[fixture.childId])))
    assert.ok(independent.every(value => !value.partial))
    assert.equal(pending.find(row => row.id === fixtures[0]!.rootId)?.ended, undefined, 'one root remained stalled during all independent completions')
  } finally { hold() }
  await waitFirst(host, fixtures[0]!.rootId, first => !!first.nodes[fixtures[0]!.childId])
  const ioAfter = await readProcessIo()
  assert.deepEqual(pending.map(read => read.id).sort(), fixtures.map(fixture => fixture.rootId).sort())
  assert.ok(pending.every(read => (read.decodedEvents ?? Infinity) < 8))
  assert.ok(pending.every(read => (read.decodedJsonBytes ?? Infinity) < 8192))
  t.diagnostic(JSON.stringify({ scenario: 'cold-fairness', roots: fixtures.length, avoidedChildPayloadBytes: fixtures.reduce((sum, fixture) => sum + fixture.bodyBytes, 0), hostCalls: 4, statCalls: stat.mock.callCount(), processReadBytes: ioAfter.rchar === undefined ? null : ioAfter.rchar - (ioBefore.rchar ?? 0), processPhysicalReadBytes: ioAfter.read_bytes === undefined ? null : ioAfter.read_bytes - (ioBefore.read_bytes ?? 0), readSyscalls: ioAfter.syscr === undefined ? null : ioAfter.syscr - (ioBefore.syscr ?? 0), processElapsedMs: performance.now() - started, sources: pending.map(row => ({ ...row, queueElapsedMs: row.started - started, readElapsedMs: row.ended === undefined ? null : row.ended - row.started })) }))
})


test('shared-build-timeout: Host detail RPC reports timeout and aborts its cold read', async t => {
  const { ctx, host, root } = await boot(t, [])
  const fixture = await coldFixture(ctx, root, 'timeout-fixture')
  await waitFirst(host, fixture.rootId, first => !!first.nodes[fixture.childId])
  host.config.treeReadDeadlineMs = 1000
  const original = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
  let stop!: (signal: AbortSignal) => void
  const observedAbort = new Promise<AbortSignal>(resolve => { stop = resolve })
  let childCalls = 0
  t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof original>[1]) => {
    if (id !== fixture.childId) return original(id, options)
    const shared = options?.signal
    assert.ok(shared)
    childCalls++
    return new Promise<never>((_resolve, reject) => {
      const abort = () => { stop(shared); reject(shared.reason) }
      if (shared.aborted) abort(); else shared.addEventListener('abort', abort, { once: true })
    })
  })
  const route = (ctx.get('connection') as Connection).routes.get('/api/collab.detail')!
  const started = performance.now(), payload = { viewerSessionId: fixture.rootId, rootId: fixture.rootId, nodeId: fixture.childId }
  const response = await route.fetch(new Request('http://127.0.0.1/api/collab.detail', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'timeout-detail', method: 'collab.detail', payload }) }))
  const envelope = await response.json()
  assert.equal(envelope.result.ok, false)
  assert.equal(envelope.result.error.code, 'collab-timeout')
  assert.equal(envelope.result.error.details.retryable, true)
  assert.equal((await observedAbort).aborted, true)
  assert.equal(childCalls, 1)
  t.diagnostic(JSON.stringify({ scenario: 'shared-build-timeout', hostDeadlineMs: 1000, rpcElapsedMs: performance.now() - started, childCalls }))
})


test('large UTF-8 rows stop at the byte budget and keep cursor progress and full detail', async t => {
  const { ctx, host, main } = await boot(t, [])
  const labels = ['多'.repeat(24000), ...Array.from({ length: 12 }, () => '字'.repeat(6000))]
  const ids = labels.map((label, index) => appendCatalogChild(ctx, main.session, `bytes-${String(index).padStart(2, '0')}`, label).id)
  const complete = await waitFirst(host, main.id, first => !first.partial && Object.keys(first.nodes).length === ids.length + 1)
  const first = await host.first(main.id, undefined, 'follow')
  const head = first.children.find(parent => parent.parentId === main.id)!
  assert.equal(first.state, 'ready')
  assert.equal(first.partial, true)
  assert.ok(head.hasMore && head.nextCursor)
  assert.ok(Object.keys(first.nodes).length < ids.length + 1, 'row count alone would fit this head')
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 120 * 1024)
  assert.equal(first.nodes[ids[1]!]!.label, labels[1])
  const oversized = first.nodes[ids[0]!]!
  assert.ok(oversized.label.length < complete.nodes[oversized.id]!.label.length)
  assert.deepEqual(oversized.childAddress, complete.nodes[oversized.id]!.childAddress)
  const target = { viewerSessionId: main.id, rootId: main.id, parentId: main.id, epoch: first.epoch, parentRevision: head.parentRevision }
  await assert.rejects(host.children({ ...target, cursor: head.nextCursor, firstRevision: first.revision + 1 }), { code: 'stale-parent' })
  await assert.rejects(host.children({ ...target, cursor: head.nextCursor, firstRevision: first.revision, viewerSessionId: ids[0]! }), { code: 'stale-parent' })
  const seen = new Set(Object.keys(first.nodes))
  let cursor: string | undefined = head.nextCursor
  while (cursor !== undefined) {
    const page = await host.children({ ...target, firstRevision: first.revision, cursor })
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 120 * 1024)
    const rows = Object.keys(page.nodes)
    assert.ok(rows.length)
    for (const id of rows) { assert.ok(!seen.has(id)); seen.add(id) }
    cursor = page.nextCursor
  }
  assert.deepEqual(seen, new Set([main.id, ...ids]))
  const detail = await host.detail({ ...target, nodeId: oversized.id })
  assert.equal(detail.node.label, labels[0])
})

async function mountTreeReader(ctx: Context) {
  const connection = ctx.get('connection') as Connection
  const commands: HostStateCommand[] = [], frames: HostStateFrame[] = []
  const ending: Promise<void>[] = []
  let streams = 0
  // The fixture replaces the socket only. Both stream owners and the legacy HTTP carrier's codec are real.
  class CandidateState extends HostStateStore {
    constructor(scope: Context) {
      super(scope, () => {
        streams++
        const abort = new AbortController()
        const input = new Readable({ objectMode: true, read() {} })
        let settle!: () => void
        ending.push(new Promise<void>(resolve => { settle = resolve }))
        const invocation = {
          request: { namespace: 'hostState', method: 'follow', args: {} }, service: 'hostState', signal: abort.signal, peer: connection.browserPeer,
          uplink: <T>() => ({ async *[Symbol.asyncIterator]() { for await (const item of input) yield item as T } }),
        } satisfies NonNullable<Context['invocation']>
        const remote = ctx.extend({ invocation }).hostState as HostStateService
        const source = remote.follow(abort.signal)
        return {
          send(item) { commands.push(item); input.push(item) },
          end() { input.push(null) },
          dispose() { abort.abort(); input.push(null) },
          async *[Symbol.asyncIterator]() {
            try { for await (const frame of source) { frames.push(frame); yield frame } }
            finally { settle() }
          },
        }
      })
    }
  }
  Object.assign(ctx.loader.builtins, { treeStateHost: HostStateService, treeStateClient: CandidateState, treeReader: CollaborationClient })
  for (const plugin of ['treeStateHost', 'treeStateClient', 'treeReader']) await ctx.loader.create({ name: `cordis:${plugin}` })
  await ctx.loader.await()
  const client = ctx.get('hypoCollaboration') as CollaborationClient
  assert.ok(client)
  return { client, commands, frames, ending, get streams() { return streams } }
}

test('cold followed tree pages all known rows through stale and indexing, then automatically confirms coverage', async t => {
  const firstHost = await boot(t, [])
  const { ctx: warm, root } = firstHost
  assert.equal(await warm.sessions.flush(firstHost.main.session), true)
  const rootId = SessionId('cold-follow-root')
  const childIds = Array.from({ length: 153 }, (_, i) => SessionId(`cold-follow-${String(i).padStart(3, '0')}`))
  {
    const tree = warm.sessions.prepare(rootId, { meta: { cwd: root } })
    await using writer = await warm.sessionPersistence.create(tree.header)
    assert.ok(writer)
    const stop = warm.sessions.enter(tree)
    warm.sessions.announce(tree)
    try {
      for (const childId of childIds) {
        const child = warm.sessions.prepare(childId, { meta: { cwd: root, origin: 'subagent', parentSession: rootId } })
        await using childWriter = await warm.sessionPersistence.create(child.header)
        const stopChild = warm.sessions.enter(child)
        warm.sessions.announce(child)
        try {
          child.append('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: childId })
          assert.equal(await warm.sessions.flush(child), true)
          tree.append('subagent/catalog', { version: 0, childId, childCreatedAt: child.header.createdAt, mode: 'continuable', label: childId })
        } finally { await stopChild() }
      }
      assert.equal(await warm.sessions.flush(tree), true)
      await waitFirst(firstHost.host, rootId, first => !first.partial && Object.keys(first.nodes).length === 154)
    } finally { await stop() }
  }
  await warm.fiber.dispose()

  const { ctx, host, clock } = await boot(t, [], root)
  host.config.treeRetryMs = 100
  t.mock.method(clock, 'now', () => Date.now())
  assert.equal(ctx.sessions.get(rootId), undefined, 'read the existing root without resuming it')
  const release = Promise.withResolvers<void>()
  const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
  let rootReads = 0, missing = true
  t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof observe>[1]) => {
    if (id === rootId && ++rootReads === 1) await release.promise
    return observe(id, options)
  })
  const persistence = ctx.sessionPersistence
  const locateRead = persistence.locateRead
  assert.ok(locateRead, 'the Loader uses the JSONL read locator')
  const located = persistence as typeof persistence & { locateRead: typeof locateRead }
  t.mock.method(located, 'locateRead', (...args: Parameters<typeof locateRead>) => {
    if (missing && args[0] === childIds.at(-1)) throw new Error('fixture child metadata temporarily unavailable')
    return locateRead.call(persistence, ...args)
  })
  const pages: { state: string; partial: boolean; rows: number; bytes: number }[] = []
  const read = host.children.bind(host)
  t.mock.method(host, 'children', async (...args: Parameters<typeof read>) => {
    const page = await read(...args)
    if (args[0].firstRevision !== undefined) pages.push({ state: page.state, partial: page.partial,
      rows: Object.keys(page.nodes).length, bytes: Buffer.byteLength(JSON.stringify(page)) })
    return page
  })
  const reader = await mountTreeReader(ctx)
  const tree = reader.client.treeSource(rootId)!
  const close = tree.subscribe(() => {})
  const allRows = () => Object.keys(tree.getSnapshot().snapshot?.nodes ?? {}).length === 154
  try {
    await until(() => tree.getSnapshot().status === 'stale' && allRows())
    const stale = tree.getSnapshot()
    assert.equal(stale.refreshState, 'refreshing')
    assert.ok(stale.snapshot?.partial?.includes(rootId))
    assert.ok(pages.some(page => page.state === 'stale' && page.partial && page.rows === 89))
    release.resolve()

    await until(() => tree.getSnapshot().status === 'partial' && allRows())
    const indexing = tree.getSnapshot()
    assert.ok(indexing.snapshot?.partial?.includes(rootId))
    assert.equal(indexing.parents?.get(rootId)?.hasMore, false)
    assert.equal(indexing.parents?.get(rootId)?.childCount, undefined)
    assert.equal(indexing.retryable, true)
    assert.equal(indexing.confirmedEmpty, false)
    assert.ok(pages.some(page => page.state === 'indexing' && page.partial && page.rows === 89))
    missing = false
    await until(() => tree.getSnapshot().status === 'ready' && allRows(), 5000)
    const ready = tree.getSnapshot()
    assert.deepEqual(new Set(Object.keys(ready.snapshot!.nodes)), new Set([rootId, ...childIds]))
    assert.equal(ready.snapshot?.partial, undefined)
    assert.equal(ready.retryable, false)
    assert.ok(rootReads > 1, 'an indexing follow retried without a click or new event')
    assert.ok(pages.every(page => page.bytes < 131_072))
    assert.equal(reader.streams, 1)
    assert.equal(ctx.agents.get(rootId), undefined)
    t.diagnostic(JSON.stringify({ scenario: 'cold-follow-154', rootReads, pages }))
  } finally { release.resolve(); close(); await Promise.all(reader.ending) }
})

for (const directChildren of [14, 153, 154, 400]) test(`scoped tree combination: ${directChildren} direct children, one shared stream`, async t => {
  const { ctx, host, main } = await boot(t, [], undefined, false, false, 'session-00000000-0000-4000-8000-000000000000')
  const totalRows = directChildren + 1
  const parents = Array.from({ length: directChildren }, (_, i) => appendCatalogChild(ctx, main.session,
    `session-00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}:fixture1`, `合成执行任务 · ${String(i).padStart(3, '0')} · 覆盖大树分页的长任务名称`))
  const parent = parents[0]!
  const empty = parents[1]!
  const deep = appendCatalogChild(ctx, parent, 'reader-deep')
  parent.append('turn/start', { turn: 1 })
  parent.append('step/start', { turn: 1, step: 1 })
  parent.append('step/end', { turn: 1, step: 1 })
  parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const full = await waitFirst(host, main.id, first => !first.partial && Object.keys(first.nodes).length === totalRows && first.nodes[parent.id]?.workload?.steps === 1)
  const unaryDataBytes = Buffer.byteLength(JSON.stringify(full))
  const previousFollow = { ...full, nodes: Object.fromEntries(Object.entries(full.nodes).map(([id, node]) => [id,
    id === parent.id ? node : { ...node, workload: undefined }])) }
  const previousFollowDataBytes = Buffer.byteLength(JSON.stringify(previousFollow))
  if (totalRows > 15) assert.ok(previousFollowDataBytes > 131_072, 'the unpaged summary after empty-sample omission still exceeds the cap')
  const connection = ctx.get('connection') as Connection
  const childWireBytes: number[] = []
  const childRoute = connection.routes.get('/api/collab.children')!
  const fetchChildren = childRoute.fetch
  t.mock.method(childRoute, 'fetch', async (request: Request) => {
    const response = await fetchChildren(request)
    childWireBytes.push(Buffer.byteLength(await response.clone().text()))
    return response
  })
  const reader = await mountTreeReader(ctx)
  const { client, commands, frames, ending } = reader
  const badge = client.treeBadgeSource(main.id)!, tree = client.treeSource(main.id)!
  const dropBadge = badge.subscribe(() => {})
  try {
    await until(() => badge.getSnapshot().value !== undefined)
    assert.equal(badge.getSnapshot().value?.total, totalRows)
    assert.deepEqual(commands.flatMap(command => command.type === 'subscribe' ? command.keys.map(key => key.kind) : []), ['collab.badge'])
    assert.equal(tree.getSnapshot().snapshot, undefined)
    const began = performance.now(), stages: { status: string; rows: number; ms: number }[] = []
    const dropTree = tree.subscribe(() => {
      const { status, snapshot } = tree.getSnapshot()
      stages.push({ status, rows: Object.keys(snapshot?.nodes ?? {}).length, ms: performance.now() - began })
    }), dropDrawer = client.treeSource(main.id)!.subscribe(() => {})
    try {
      await until(() => tree.getSnapshot().status === 'ready')
      const before = tree.getSnapshot()
      assert.deepEqual(new Set(Object.keys(before.snapshot!.nodes)), new Set([main.id, ...parents.map(row => row.id)]))
      assert.equal(before.snapshot?.partial, undefined)
      assert.equal(before.parents?.get(main.id)?.hasMore, false)
      assert.ok(stages.every(stage => stage.rows <= totalRows))
      if (totalRows > 15) assert.ok(stages.some(stage => stage.status === 'partial' && stage.rows > 1 && stage.rows < totalRows))
      else assert.deepEqual(stages.map(stage => [stage.status, stage.rows]), [['ready', 15]])
      assert.equal(before.snapshot!.nodes[deep.id], undefined)
      const detail = await host.detail({ viewerSessionId: main.id, rootId: main.id, nodeId: parent.id })
      assert.equal(detail.node.workload?.steps, 1)
      assert.deepEqual(before.snapshot!.nodes[parent.id]?.workload, detail.node.workload)
      const emptyDetail = await host.detail({ viewerSessionId: main.id, rootId: main.id, nodeId: empty.id })
      assert.equal(emptyDetail.node.workload?.steps, 0)
      assert.equal(before.snapshot!.nodes[empty.id]?.workload, undefined)
      const emptyLabel = before.snapshot!.nodes[empty.id]?.workloadText
      // Nothing measured yet: neither the row nor the detail shows a workload label.
      assert.equal(emptyLabel, undefined)
      assert.equal(emptyDetail.node.workloadText, undefined)
      assert.equal(client.treeSource(main.id)!.getSnapshot(), before, 'switching modes reads the same published tree')
      const continuationCalls = connection.rpcPaths.length
      assert.equal(continuationCalls > 0, totalRows > 15)
      const pageBytes = [...childWireBytes]
      await tree.loadChildren(parent.id)
      assert.equal(tree.getSnapshot().snapshot?.nodes[deep.id]?.parentId, parent.id)
      assert.equal(reader.streams, 1)
      const resources = commands.flatMap(command => command.type === 'subscribe' ? command.keys.map(key => key.kind) : [])
      assert.deepEqual(resources, ['collab.badge', 'collab.first'])
      assert.deepEqual(connection.rpcPaths, Array.from({ length: continuationCalls + 1 }, () => '/api/collab.children'))
      const firstFrames = frames.filter(frame => frame.resourceKey.kind === 'collab.first')
      assert.deepEqual(firstFrames.map(frame => frame.type), ['baseline'])
      const firstFrameBytes = Buffer.byteLength(JSON.stringify(firstFrames[0]))
      assert.ok([firstFrameBytes, ...childWireBytes].every(bytes => bytes < 131_072))
      t.diagnostic(JSON.stringify({ scenario: 'scoped-tree-loader', directChildren, totalRows, streams: reader.streams, resources,
        firstUnary: 0, continuationCalls, explicitChildUnary: 1, unaryDataBytes, previousFollowDataBytes, firstFrameBytes, pageBytes, stages }))
      if (totalRows > 15) return

      const domain = await host.first(main.id, undefined, 'follow')
      let phase: 'refreshing' | 'failed' | 'ready' = 'refreshing'
      const first = t.mock.method(host, 'first', async () => ({ ...domain, state: phase === 'ready' ? 'ready' as const : 'stale' as const,
        partial: phase !== 'ready', ...(phase === 'ready' ? {} : { refreshState: phase }) }))
      try {
        parent.append('model/selection', { provider: 'mock', model: 'changed' })
        await until(() => tree.getSnapshot().status === 'stale')
        const retained = tree.getSnapshot()
        assert.equal(retained.snapshot?.revision, domain.revision)
        assert.equal(Object.keys(retained.snapshot!.nodes).length >= totalRows, true)
        assert.equal(retained.confirmedEmpty, false)
        assert.equal(retained.retryable, true)
        assert.equal(retained.refreshState, 'refreshing')
        phase = 'failed'
        parent.append('model/selection', { provider: 'mock', model: 'still-stale' })
        await until(() => tree.getSnapshot().refreshState === 'failed')
        assert.equal(tree.getSnapshot().status, 'stale')
        assert.ok(tree.getSnapshot().snapshot?.nodes[parent.id])
        phase = 'ready'
        parent.append('model/selection', { provider: 'mock', model: 'changed-again' })
        await until(() => tree.getSnapshot().status === 'ready')
        assert.equal(tree.getSnapshot().snapshot?.revision, domain.revision, 'coverage recovery needs no fabricated domain revision')
        assert.equal(frames.some(frame => frame.type === 'resourceError' && frame.resourceKey.kind === 'collab.first'), false)
      } finally { first.mock.restore() }
    } finally { dropTree(); dropDrawer() }
  } finally { dropBadge(); await Promise.all(ending) }
})

test('confirmed leaf workers resolve badge partial/hasChildren, preserve compact lastAction, hydrate newest-first, and rescan cleanly on cold->live race', async t => {
  const firstHost = await boot(t, [textResponse(`Older summary ${'x'.repeat(160)}`), textResponse('Newest worker completed cleanly')])
  const { ctx: warm, start: warmStart, root } = firstHost
  assert.equal(await warm.sessions.flush(firstHost.main.session), true)
  const rootId = SessionId('cold-leaf-race-root')
  const treeHandle = await warm.agents.create({ sessionId: rootId, agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: root } })
  // Alphabetically 'cold-leaf-901' < 'cold-leaf-999', while startedAt puts 'cold-leaf-999' (spawned later) ahead of 'cold-leaf-901'.
  const olderRun = await warmStart('subagent', treeHandle.agent, 'cold-leaf-901')
  await olderRun.result
  await new Promise(resolve => setTimeout(resolve, 15))
  const newerRun = await warmStart('subagent', treeHandle.agent, 'cold-leaf-999')
  await newerRun.result
  const olderWorkerId = olderRun.childId
  const newerWorkerId = newerRun.childId
  assert.equal(await warm.sessions.flush(treeHandle.agent.session), true)
  await waitFirst(firstHost.host, rootId, first => !first.partial && first.nodes[olderWorkerId]?.state === 'idle' && first.nodes[newerWorkerId]?.state === 'idle')
  await treeHandle.dispose()
  await firstHost.disposeMain()
  await warm.fiber.dispose()
  // Wipe the warm SQLite index so the second boot exercises cold->live race, leafIds, and cold hydration from scratch.
  await rm(join(root, 'collaboration'), { recursive: true, force: true })

  const { ctx, host } = await boot(t, [], root)
  const hydrationOrder: string[] = []
  const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
  let raced = false
  let stopLiveRoot: (() => Promise<void> | void) | undefined
  t.mock.method(ctx.sessionQuery, 'observeSession', async (id: SessionId, options?: Parameters<typeof observe>[1]) => {
    if (id === olderWorkerId || id === newerWorkerId) hydrationOrder.push(id)
    const obs = await observe(id, options)
    if (id === rootId && !raced) {
      raced = true
      // Simulate cold->live race: root becomes resident in ctx.sessions while cold refresh is mid-flight.
      const liveRoot = Session.fromRestore(rootId, obs.events, obs.header, obs.inheritedEventCount, 'shared-frozen')
      stopLiveRoot = ctx.sessions.enter(liveRoot)
      ctx.sessions.announce(liveRoot)
    }
    return obs
  })

  try {
    const reader = await mountTreeReader(ctx)
    const tree = reader.client.treeSource(rootId)!
    const drop = tree.subscribe(() => {})
    try {
      await until(() => tree.getSnapshot().status === 'ready'
        && tree.getSnapshot().snapshot?.nodes[newerWorkerId]?.state === 'idle'
        && tree.getSnapshot().snapshot?.nodes[olderWorkerId]?.state === 'idle', 10_000)
      const snap = tree.getSnapshot()
      assert.equal(snap.refreshState, undefined)
      // Leaf workers have complete empty child pages: hasChildren is false (not 'unknown') and badge.partial is false!
      assert.equal(snap.parents?.get(olderWorkerId)?.hasChildren, false)
      assert.equal(snap.parents?.get(newerWorkerId)?.hasChildren, false)
      const badge = await host.firstBadge(rootId)
      assert.equal(badge.partial, false)
      assert.equal(badge.state, 'ready')
      // Compact lastAction is preserved and truncated on light indexed rows.
      assert.equal(snap.snapshot?.nodes[newerWorkerId]?.lastAction?.text, 'Newest worker completed cleanly')
      assert.ok((snap.snapshot?.nodes[olderWorkerId]?.lastAction?.text.length ?? 999) <= 120)
      // Hydration visited the newer worker ('cold-leaf-999') before the older worker ('cold-leaf-901').
      assert.equal(hydrationOrder[0], newerWorkerId)
    } finally {
      drop()
      await Promise.all(reader.ending)
    }
  } finally {
    await stopLiveRoot?.()
  }
})
