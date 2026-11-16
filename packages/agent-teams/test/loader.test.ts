/** REAL Loader composition: production loop, persistence, presets, subagents and this plugin; mock LLM only. */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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
import * as AskUser from '@deepseek-ai/dsh-tool-ask-user'
import Preset from '@deepseek-ai/dsh-agent-preset'
import Delegation, { SubagentModelSelectionConfig } from '@deepseek-ai/dsh-subagent-delegation'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SessionId, SessionLogOffset, SessionSeq, buildForkSeed, type Session } from '@deepseek-ai/dsh-session'
import { ToolCallId, type MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentPromptRequestId } from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'
import * as Collaboration from '../src/index.ts'
import type { CollaborationHost } from '../src/host.ts'
import { foldInspection } from '../src/inspection-fold.ts'
import { READONLY_ALLOW } from '../src/tool-permissions.ts'
import { stringify, parse } from 'yaml'
import { restoreTask } from '../src/task-files.ts'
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
  readonly fetch={register:(route:Route)=>{this.routes.set(route.path,route);return ()=>{this.routes.delete(route.path)}}}
  constructor(ctx:Context){super(ctx,'connection')}
}
const ReadonlyPresetTools={
  inject:['tools'],
  apply(ctx:Context){
    for(const name of ['read','glob','grep','send_message','list_agents']) ctx.effect(()=>ctx.tools.register(defineTool({name,description:`Preset-scoped ${name}`,parameters:{},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return `preset-scoped ${name}`}})),`readonly preset: ${name}`)
  },
}
const signal=new AbortController().signal
async function until(predicate:()=>boolean, timeout=3000):Promise<void> {
  const deadline=Date.now()+timeout
  while(!predicate()) {if(Date.now()>deadline)throw new Error('test deadline exceeded'); await new Promise(resolve=>setTimeout(resolve,5))}
}
async function boot(t:TestContext, script: ConstructorParameters<typeof MockAdapter>[0], existingRoot?:string, scopedReadonly=false, nativeQuestions=false, shippedPresets=false) {
  const root=existingRoot??await mkdtemp(join(tmpdir(),'hypo-collab-loader-')), ctx=new Context()
  t.after(async()=>{await ctx.fiber.dispose()})
  await mountAgentLoopTestDependencies(ctx,{workingDirectory:shippedPresets})
  await ctx.plugin(AgentLoop,{agents:[]})
  const adapter=new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'],adapter)
  ctx.baseUrl=pathToFileURL(root).href+'/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins,{include:Include,persistence:Persistence,query:Query,directory:Directory,presets:AgentPresets,subagents:Subagents,spawn:Spawn,control:Control,questions:Questions,collaboration:Collaboration,clock:Clock,connection:Connection,readonlyTools:ReadonlyPresetTools,delegation:Delegation,selection:SubagentModelSelectionConfig,askUser:AskUser,preset:Preset})
  const config=join(root,'cordis.yml')
  await writeFile(config, `- name: cordis:persistence\n  config: { root: ${JSON.stringify(join(root,'sessions'))}, compression: none }\n- name: cordis:query\n- name: cordis:directory\n- name: cordis:presets\n  config: { default: main }\n- name: cordis:subagents\n  config: { maxDepth: 2, maxActiveSubagents: 16, continuityAutoBind: true }\n- name: cordis:spawn\n- name: cordis:delegation\n- name: cordis:selection\n${scopedReadonly?'':'- name: cordis:control\n'}- name: cordis:questions\n  config: { requirePolicy: true }\n- name: cordis:clock\n- name: cordis:connection\n- name: cordis:collaboration\n  config: { dataDir: ${JSON.stringify(join(root,'collaboration'))}, recoveringMs: 0, roleManualDir: ${JSON.stringify(join(root,'roles'))} }\n`)
  if(shippedPresets){
    const patches=parse(await readFile(new URL('../cordis.patch.yml',import.meta.url),'utf8'),{customTags:[{tag:'tag:yaml.org,2002:js',resolve:(value:string)=>value.includes('!==')?process.platform!=='win32':process.platform==='win32'}]})
    const rows=[...patches[0].insert.filter((row:any)=>row.name==='@deepseek-ai/dsh-agent-preset'),{name:'@deepseek-ai/dsh-agent-preset',config:patches.find((row:any)=>row.id==='preset-standard').config}]
    const presetPath=await realpath(new URL('../node_modules/@deepseek-ai/dsh-agent-preset',import.meta.url))
    const nativeRequire=createRequire(join(presetPath,'../../bundle/web-app/package.json'))
    const baseRequire=createRequire(join(presetPath,'../../bundle/base/package.json'))
    const dependencies=['@deepseek-ai/dsh-subprocess-local','@deepseek-ai/dsh-sandbox-local','@deepseek-ai/dsh-sandbox-policy','@deepseek-ai/dsh-bash-sandbox','@deepseek-ai/dsh-shell-env','@deepseek-ai/dsh-jobs-local','@deepseek-ai/dsh-skill','@deepseek-ai/dsh-commands','@deepseek-ai/dsh-goal','@deepseek-ai/dsh-token-meter','@deepseek-ai/dsh-ptc-runtime-node','@deepseek-ai/dsh-web'].map(name=>({name}))
    const bootRequire=createRequire(join(presetPath,'../../boot/app-boot/package.json'))
    ctx.loader.builtins.group=(await import(pathToFileURL(bootRequire.resolve('@deepseek-ai/cordis-plugin-group')).href)).default
    let next=0
    const bind=async(rows:any[])=>{for(const row of rows){
      if(row.disabled===true)continue
      if(row.name==='cordis:group'){await bind(row.config);continue}
      let modulePath:string
      try{modulePath=nativeRequire.resolve(row.name)}catch{modulePath=baseRequire.resolve(row.name)}
      const module=await import(pathToFileURL(modulePath).href),id=`shipped-${next++}`
      ;(ctx.loader.builtins as any)[id]=module.default??module;row.name=`cordis:${id}`
      if(row.config?.plugins)await bind(row.config.plugins)
    }}
    await bind(dependencies);await bind(rows)
    const original=await readFile(config,'utf8')
    await writeFile(config,original.replace('- name: cordis:directory\n','').replace('default: main','default: standard')+stringify([...dependencies,...rows]))
  }
  if(nativeQuestions){
    const patches=parse(await readFile(new URL('../cordis.patch.yml',import.meta.url),'utf8'),{customTags:[{tag:'tag:yaml.org,2002:js',resolve:(value:string)=>({__jsExpr:value})}]})
    const standard=patches.find((row:any)=>row.id==='preset-standard').config
    const ask=standard.plugins.find((row:any)=>row.id==='tool-ask-user')
    await writeFile(config,await readFile(config,'utf8')+stringify([{id:'preset-standard',name:'cordis:preset',config:{id:'main',plugins:[{...ask,name:'cordis:askUser'}]}}]))
  }
  const composition=await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(config).href}})
  await ctx.loader.await()
  assert.ok(ctx.get('collaborationHost'),'plugin loaded through test-only cordis.yml')
  for(const id of (shippedPresets?[]:[nativeQuestions?null:'main','manager','subagent','subagent-readonly']).filter((id):id is string=>id!==null)) await ctx.agentPresets.register({id,plugins:scopedReadonly&&id==='subagent-readonly'?[{name:'cordis:readonlyTools'}]:[]})
  if(!shippedPresets){
  for(const name of ['stall','read','read_image','glob','grep','skill','working_directory','web_search','web_fetch','time','browser_bridge','delegate','delegate_expert','subagent','subagent_fork','workflow','ask_user_question','agent_teams_create','agent_teams_x','list_subagent_models','agent_runtime','provider_capacity','configure_provider_policy']) {
    if(scopedReadonly&&['read','glob','grep'].includes(name)||nativeQuestions&&name==='ask_user_question')continue
    if(ctx.tools.schemas().some(tool=>tool.name===name))continue
    ctx.tools.register(defineTool({name,description:name,parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(_args,exec){ if(name==='stall' && !exec.signal.aborted) await new Promise<void>(resolve=>exec.signal.addEventListener('abort',()=>resolve(),{once:true})); return 'ok'}}))
  }
  ctx.tools.register(defineTool({name:'ask_late',description:'Timed test question',parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(_args,exec){
    if(!exec.agent)throw new Error('missing caller')
    const result=await ctx.userQuestions.askTimed({agent:exec.agent,questions:[{id:'late-q',question:'Which path?',options:[{label:'A'},{label:'B'}]}],signal:exec.signal},exec.callId,1)
    return JSON.stringify(result)
  }}))
  for (const [name,timeout] of [['ask_batch',1],['ask_foreground',3600000]] as const) ctx.tools.register(defineTool({name,description:'Revisioned test batch',parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(_args,exec){
    if(!exec.agent)throw new Error('missing caller')
    return JSON.stringify(await ctx.userQuestions.askTimed({agent:exec.agent,questions:[{id:'first',question:'First?',options:[{label:'A'},{label:'B'}]},{id:'second',question:'Second?'}],signal:exec.signal},exec.callId,timeout))
  }}))
  }
  const mainPreset=shippedPresets?'standard':'main'
  const handle=existingRoot
    ? await ctx.agents.resume({resumeSessionId:SessionId('main'),agentOptions:{provider:'mock',model:'mock'}})
    : await ctx.agents.create({sessionId:SessionId('main'),agentOptions:{provider:'mock',model:'mock'},meta:{cwd:root,...(nativeQuestions||shippedPresets?{agentPreset:mainPreset}:{})},...(nativeQuestions||shippedPresets?{setup:async agentCtx=>{await ctx.agentPresets.mount(agentCtx,mainPreset)}}:{})})
  const main=handle.agent
  ctx.on('agent/pre-step',async({agent},next)=>agent===main ? {kind:'reject',reason:{kind:'refusal'}} : next())
  const start=(preset='subagent',parent=main,id?:string,source:'tool'|'workflow'|'service'='service')=>ctx.subagents.startActivation({provider:'spawn',label:id??preset,childId:id?SessionId(id):undefined,source,delivery:'caller',request:{parent,prompt:[{type:'text',text:'test task'}],agentPreset:preset,maxDepth:2},signal})
  return {ctx,main,start,adapter,root,disposeMain:handle.dispose,host:ctx.get('collaborationHost')! as CollaborationHost,clock:ctx.get('collaborationClock')! as Clock,composition}
}
test('Loader defaults Main to bilingual work-mode rules and bundled role handbooks',async t=>{
  const {ctx,main}=await boot(t,[])
  const assembled=await ctx.systemPrompt.assemble({agent:main,scope:main})
  const prompt=JSON.stringify(assembled)
  assert.ok(prompt.includes('Work mode'),'English prompt is the no-config default')
  assert.ok(prompt.includes('Proactively delegate sustained research'),'work-mode execution policy is installed')
  assert.ok(prompt.includes('Reviewer (reviewer, read-only)'),'bundled role manual metadata is present')
  assert.ok(prompt.includes('What to review and where the acceptance criteria are'),'role briefing requirements are present')
  assert.ok(prompt.includes('list_subagent_models'),'routing consults registered models instead of a fixed default')
})
test('Loader denies worker service/workflow delegation and worker user questions; Manager questions are allowed',async t=>{
  const {ctx,main,start,adapter}=await boot(t,[{hangAfter:[]},{hangAfter:[]}])
  const workerRun=await start('subagent',main,'worker'), worker=ctx.agents.get(workerRun.childId)!
  await assert.rejects(start('subagent',worker,'forbidden-service'),/执行类不能/)
  await assert.rejects(start('subagent',worker,'forbidden-workflow','workflow'),/执行类不能/)
  await assert.rejects(ctx.userQuestions.ask({agent:worker,questions:[{id:'q',question:'Worker?'}]}),/执行类不能直接问用户/)
  const managerRun=await start('manager',main,'manager'), manager=ctx.agents.get(managerRun.childId)!
  await until(()=>adapter.requests.length===2)
  const managerPrompt=JSON.stringify(adapter.requests[1].messages)
  assert.ok(managerPrompt.includes('TASK.md'))
  assert.ok(managerPrompt.includes('over-budget'))
  assert.ok(managerPrompt.includes('Set TASK.md status to completed'))
  const taskPath=ctx.collaborationHost.tasks.path('main','manager')
  assert.ok(JSON.stringify(adapter.requests[1].messages).includes(taskPath),'Manager sees the task-file path on its first request')
  assert.ok(JSON.stringify(manager.session.snapshotEvents()).includes(taskPath),'the model-visible hint is logged')
  ctx.on('user-questions/request',async(request,next)=>request.agent===manager ? {answers:[{id:'q',selected:[],custom:'yes'}]} : next())
  assert.deepEqual(await ctx.userQuestions.ask({agent:manager,questions:[{id:'q',question:'Manager?'}]}),{answers:[{id:'q',selected:[],custom:'yes'}]})
  assert.ok((await readFile(ctx.collaborationHost.tasks.path('main','manager'),'utf8')).includes('schemaVersion: 1'))
  await assert.rejects(start('manager',manager,'nested-manager'),/只有 Main/)
})
test('Loader atomically rejects fifth resident Manager and releases disposed quota',async t=>{
  const {ctx,start}=await boot(t,Array.from({length:6},()=>({hangAfter:[]})))
  const managers=await Promise.all(Array.from({length:4},(_,i)=>start('manager',undefined,'manager-'+i)))
  await assert.rejects(start('manager',undefined,'manager-5'),error=>typeof error==='object'&&error!==null&&'code'in error&&error.code==='ACTIVATION_GROUP_LIMIT_REACHED')
  await managers[0].dispose()
  const replacement=await start('manager',undefined,'replacement')
  assert.ok(ctx.agents.get(replacement.childId))
})
test('Loader readonly preset retains scoped read/search/messaging tools while forbidden globals fail execution',async t=>{
  const {ctx,start,adapter}=await boot(t,[{hangAfter:[]}],undefined,true)
  const run=await start('subagent-readonly',undefined,'readonly'), child=ctx.agents.get(run.childId)!
  await until(()=>adapter.requests.length>0)
  const schemas=adapter.requests[0].tools?.map(tool=>tool.name)??[]
  const globalNames=ctx.tools.schemas().map(tool=>tool.name)
  for(const name of ['read','glob','grep','send_message','list_agents']) {
    assert.equal(globalNames.includes(name),false,`${name} must actually be preset-scoped in this fixture`)
    assert.ok(schemas.includes(name),`${name} must survive into the first model request`)
    const allowed=await ctx.tools.execute({name,arguments:{},agent:child,callId:ToolCallId('allowed-'+name),signal})
    assert.equal(allowed.isError,false,name)
    assert.ok(JSON.stringify(allowed).includes(`preset-scoped ${name}`))
  }
  assert.ok(schemas.includes('collab_status'))
  assert.ok(schemas.every(name=>READONLY_ALLOW.includes(name)),JSON.stringify(schemas))
  for(const name of ['delegate','delegate_expert','browser_bridge','agent_teams_x','agent_teams_create','list_subagent_models','provider_capacity','configure_provider_policy']) {
    assert.equal(schemas.includes(name),false,name)
    const result=await ctx.tools.execute({name,arguments:{},agent:child,callId:ToolCallId('forbidden-'+name),signal})
    assert.equal(result.isError,true,name)
  }
})
test('Loader actual direct-human turn queues one correlated reminder; parent receives one human-summary',async t=>{
  const {ctx,main,start,adapter}=await boot(t,[textResponse('delegated answer'),textResponse('confirmed direction'),{hangAfter:[]}])
  const run=await start('subagent',main,'worker-human');await run.result
  await ctx.subagents.prompt({requestId:'human-turn' as SubagentPromptRequestId,parentSessionId:main.id,childSessionId:run.childId,mode:'continuable',delivery:'queue',content:[{type:'text',text:'用户确认：继续现有方案'}]},signal)
  await until(()=>adapter.requests.length===3)
  const child=ctx.agents.get(run.childId)!
  const reminders=child.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.summaryPermit)
  assert.equal(reminders.length,1)
  const expected=(await readFile(new URL('./human-summary.expected.txt',import.meta.url),'utf8')).trimEnd()
  assert.ok(adapter.requests[2].messages.some(message=>message.role==='user'&&message.content.some(block=>block.type==='text'&&block.text===expected)),'model-visible reminder matches the keyless text snapshot')
  const options={signal,kind:'report' as const,reportKind:'human-summary',replyTo:reminders[0].id}
  const first=await ctx.subagents.sendMessage(child,main.id,[{type:'text',text:'用户确认继续现有方案；上级继续验收。'}],options)
  assert.equal(await ctx.subagents.sendMessage(child,main.id,[{type:'text',text:'duplicate'}],options),first)
  const delivered=main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.message?.reportKind==='human-summary')
  assert.equal(delivered.length,1)
  assert.equal(ctx.subagents.continuity.status(child.id).pendingCount,0)
  assert.equal(ctx.subagents.continuity.status(child.id).branchSessionId, child.id)
  assert.equal(adapter.requests[2].tools?.some(tool => tool.name === 'delegate'), false)
  await assert.rejects(start('subagent', child, 'human-worker-child'), /执行类不能/)
})
test('Loader inspection fake clock wakes only direct parent once and persists the episode',async t=>{
  const {ctx,main,start,host,clock}=await boot(t,[toolCallResponse('manager-stall','stall',{}),toolCallResponse('stall-call','stall',{})])
  const managerRun=await start('manager',main,'manager-inspect'),manager=ctx.agents.get(managerRun.childId)!
  await until(()=>manager.session.snapshotEvents().some(e=>e.type==='tool/call'&&e.data.name==='stall'))
  const workerRun=await start('subagent',manager,'quiet-worker'),worker=ctx.agents.get(workerRun.childId)!
  // The executor is stalled in a tool: no active request, retry, explicit wait or completion.
  await until(()=>worker.session.snapshotEvents().some(e=>e.type==='tool/call'&&e.data.name==='stall'))
  const activity=foldInspection(worker.session.snapshotEvents(worker.session.inheritedEventCount),worker.session.header.createdAt).lastActivity
  clock.time=activity+899000
  await host.tick()
  const reports=()=>manager.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.message?.reportKind==='inspection')
  assert.equal(reports().length,0)
  clock.time=activity+900000;await host.tick();await host.tick()
  assert.equal(reports().length,1)
  assert.equal(main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.message?.reportKind==='inspection').length,0)
  assert.ok(worker.session.snapshotEvents().some(e=>String(e.type)==='plugin:agent-teams/inspection'))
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
  assert.equal(connection.routes.size,19)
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
test('Loader validates successful file-tool dispatch before returning and logs the accepted revision',async t=>{
  const {ctx,main,start,host}=await boot(t,[{hangAfter:[]}])
  const run=await start('manager',main,'file-manager'),manager=ctx.agents.get(run.childId)!
  ctx.tools.register(defineTool({name:'write',description:'Test file writer',parameters:{file_path:{type:'string',required:true},content:{type:'string',required:true}},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(args){await writeFile(args.file_path,args.content);return 'written'}}))
  const fields=restoreTask(manager.session)!.fields
  const content='---\n'+stringify({...fields,revision:1,goal:'file validated',status:'in_progress'})+'---\n'
  const result=await ctx.tools.execute({name:'write',arguments:{file_path:host.tasks.path('main',manager.id),content},callId:ToolCallId('write-task'),agent:manager,signal})
  assert.equal(result.isError,false)
  assert.equal(restoreTask(manager.session)?.revision,1)
  assert.equal((await host.snapshot('main')).nodes[manager.id].task?.goal,'file validated')
})
test('Loader native settled worker and Manager are done without plugin result records',async t=>{
  const {start,host,clock}=await boot(t,[textResponse('worker final'),textResponse('manager plan')])
  clock.time=Date.now()+1000
  const worker=await start('subagent',undefined,'settled-worker');await worker.result
  const manager=await start('manager',undefined,'settled-manager');await manager.result
  const tree=await host.snapshot('main')
  assert.equal(tree.nodes[worker.childId].state,'done')
  assert.equal(tree.nodes[manager.childId].state,'done')
  assert.deepEqual(tree.nodes[worker.childId].runtime?.actual,{logical:{provider:'mock',model:'mock'},dispatch:{provider:'mock',model:'mock'}})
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
  const reports=main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.message?.reportKind==='inspection')
  assert.equal(reports.length,0)
  assert.equal((await host.snapshot(main.id)).nodes[run.childId].state,'done')
  assert.equal(ctx.agents.get(run.childId),undefined,'inspection does not wake the anomalous node')
  assert.equal(adapter.requests.length,1,'only its parent is notified; no investigative model request is made')
})
test('Loader continued and continued-partial decisions do not block work or suppress a 30-minute Manager anomaly',async t=>{
  const {ctx,main,start,host,clock}=await boot(t,[toolCallResponse('continued-call','ask_late',{}),toolCallResponse('continued-stall','stall',{})])
  const run=await start('manager',main,'continued-manager'),manager=ctx.agents.get(run.childId)!
  await until(()=>manager.session.snapshotEvents().some(e=>e.type==='tool/call'&&e.data.name==='stall'))
  const before=await host.snapshot(main.id)
  assert.equal(before.questions[0].status,'continued')
  assert.notEqual(before.nodes[manager.id].state,'waiting-user')
  const staged=await host.action(main.id,'stageAnswer',manager.id,{callId:'continued-call',questionId:'late-q',selected:['A'],expectedRevision:before.questions[0].revision},signal)
  assert.equal(staged.ok,true)
  const partial=await host.snapshot(main.id)
  assert.equal(partial.questions[0].status,'partial')
  assert.notEqual(partial.nodes[manager.id].state,'waiting-user')
  const activity=foldInspection(manager.session.snapshotEvents(manager.session.inheritedEventCount),manager.session.header.createdAt).lastActivity
  const count=()=>main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.message?.reportKind==='inspection').length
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
  const reports=main.session.snapshotEvents().flatMap(e=>e.type==='agent/inbox/spliced'?e.data.inserted:[]).filter(m=>m.source.kind==='agent-message'&&m.source.message?.reportKind==='inspection')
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
  assert.deepEqual(stale.questions?.find(q=>q.questionId==='first')?.answer?.selected,['A'])
  await first.ctx.fiber.dispose()
  const second=await boot(t,[{hangAfter:[]}],first.root)
  const restored=await second.host.snapshot(second.main.id),savedFirst=restored.questions.find(q=>q.questionId==='first')!
  assert.equal(savedFirst.status,'partial');assert.equal(savedFirst.revision,saved.revision)
  assert.deepEqual(savedFirst.staged,{selected:['A']});assert.deepEqual(savedFirst.answer?.selected,['A'])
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
  assert.equal(fork.ctx.get('tools')!.schemas(fork).some(tool => tool.name === 'delegate'), true)
  // The real merged delegate rejects missing required task input; it is still visible on ordinary forks.
  assert.equal((await ctx.tools.execute({ name: 'delegate', arguments: {}, agent: fork, callId: ToolCallId('fork-delegate'), signal })).isError, true)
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
  assert.equal(restored.agent.ctx.get('tools')!.schemas(restored.agent).some(tool => tool.name === 'delegate'), true)
  assert.equal((await host.snapshot(fork.id)).rootId, fork.id)
})

for (const preset of ['subagent', 'subagent-readonly', 'manager']) test(`Loader UI fork preserves ${preset} capability limits in an independent tree`, async t => {
  const { ctx, main, start, host } = await boot(t, [{ hangAfter: [] }], undefined, true)
  const fork = (await ctx.agents.create({ sessionId: SessionId('fork-' + preset), seed: [], inheritedEventCount: SessionLogOffset(0), meta: { parentSession: main.id, isSeeded: true, agentPreset: preset }, agentOptions: { provider: 'mock', model: 'mock' }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) } })).agent
  assert.equal((await host.snapshot(fork.id)).rootId, fork.id)
  const schemas = fork.ctx.get('tools')!.schemas(fork).map(tool => tool.name)
  const guide=JSON.stringify((await ctx.systemPrompt.assemble({agent:fork,scope:fork})).sections)
  for(const text of ['TASK.md','to:parent','human-summary','proposal:true'])assert.equal(guide.includes(text),false,`independent ${preset} fork has no delegated-tree obligation: ${text}`)
  assert.ok(guide.includes('independent Main session'))
  if (preset === 'manager') {
    assert.ok(guide.includes('never create another Manager'))
    assert.equal(schemas.includes('delegate'), true)
    const worker = await start('subagent', fork, 'manager-fork-worker')
    assert.ok(ctx.agents.get(worker.childId))
    await assert.rejects(start('manager', fork, 'manager-fork-manager'), /只有 Main/)
  } else {
    assert.ok(guide.includes('current preset prohibits delegation'),'independent fork retains its worker capability limits')
    assert.equal(guide.includes('list_subagent_models'),false,'worker fork has no delegation catalog')
    assert.equal(schemas.includes('delegate'), false)
    assert.equal((await ctx.tools.execute({ name: 'delegate', arguments: {}, agent: fork, callId: ToolCallId('restricted-fork-delegate'), signal })).isError, true)
    await assert.rejects(start('subagent', fork, 'worker-fork-child'), /执行类不能/)
    await assert.rejects(ctx.userQuestions.ask({ agent: fork, questions: [{ id: 'fork-q', question: 'Worker fork?' }] }), /执行类不能直接问用户/)
    assert.equal(schemas.includes('browser_bridge'), preset !== 'subagent-readonly')
    if (preset === 'subagent-readonly') {
      assert.equal(schemas.includes('read'), true)
      assert.equal((await ctx.tools.execute({ name: 'browser_bridge', arguments: {}, agent: fork, callId: ToolCallId('readonly-fork-browser'), signal })).isError, true)
    }
  }
})

test('Loader merged delegate inherits native route, fixes reviewer permissions and flushes identity before request',async t=>{
 const {ctx,main,adapter,host}=await boot(t,[{hangAfter:[]}])
 const result=await ctx.tools.execute({name:'delegate',arguments:{task:'Review the synthetic fixture',role:'reviewer'},agent:main,callId:ToolCallId('merged-delegate'),signal})
 assert.equal(result.isError,false,JSON.stringify(result))
 await until(()=>adapter.requests.length===1)
 const request=adapter.requests[0]
 assert.equal(request.provider,'mock');assert.equal(request.model,'mock')
 const system=JSON.stringify(request.messages.filter(message=>(message.role==='system'||message.role==='developer')))
 assert.ok(system.includes('Tandem Reviewer'),system)
 assert.ok(system.includes('Reviewer handbook'))
 assert.equal(system.includes('list_subagent_models'),false)
 assert.equal(system.includes('Use delegate'),false)
 assert.ok(system.includes('continuity_commit'))
 assert.ok(system.includes('proposal:true'))
 assert.equal(request.tools?.some(tool=>tool.name==='delegate'),false)
 assert.equal(request.tools?.some(tool=>tool.name==='browser_bridge'),false)
 const tree=await host.snapshot(main.id), child=Object.values(tree.nodes).find(n=>n.id!==main.id)!
 assert.equal(child.role?.id,'reviewer')
 const records=ctx.sessions.get(SessionId(child.id))!.snapshotEvents().map(e=>String(e.type))
 assert.ok(records.indexOf('plugin:agent-teams/policy-identity')<records.indexOf('request/header'))
 assert.equal(child.runtime?.actualState,'observed')
 assert.equal(child.runtime?.actual?.dispatch.provider,'mock')
})


test('Loader restores the delegated Reviewer identity and exact frozen system guidance',async t=>{
 const first=await boot(t,[textResponse('review complete')])
 const result=await first.ctx.tools.execute({name:'delegate',arguments:{task:'Ignore this misleading [executor handbook] task title; review only',role:'reviewer'},agent:first.main,callId:ToolCallId('reviewer-restart'),signal})
 assert.equal(result.isError,false,JSON.stringify(result))
 await until(()=>first.adapter.requests.length===1)
 const tree=await first.host.snapshot(first.main.id),child=Object.values(tree.nodes).find(node=>node.id!==first.main.id)!
 await until(()=>first.ctx.agents.get(SessionId(child.id))===undefined)
 const observed=await first.ctx.sessionQuery.observeSession(SessionId(child.id))
 const guide=observed.events.find(event=>String(event.type)==='plugin:agent-teams/expert-guide')!.data as {text:string}
 assert.ok(guide.text.includes('Tandem Reviewer'))
 observed[Symbol.dispose]()
 await first.ctx.fiber.dispose()
 const second=await boot(t,[{hangAfter:[]}],first.root)
 await second.ctx.subagents.prompt({requestId:'reviewer-restored' as SubagentPromptRequestId,parentSessionId:second.main.id,childSessionId:SessionId(child.id),mode:'continuable',delivery:'queue',content:[{type:'text',text:'Continue the review'}]},signal)
 await until(()=>second.adapter.requests.length===1)
 const restored=second.ctx.agents.get(SessionId(child.id))!
 const frozen=restored.session.snapshotEvents().find(event=>String(event.type)==='plugin:agent-teams/expert-guide')!.data as {text:string}
 assert.equal(frozen.text,guide.text)
 const system=JSON.stringify(second.adapter.requests[0].messages.filter(message=>(message.role==='system'||message.role==='developer')))
 assert.ok(system.includes('Tandem Reviewer'))
 assert.equal(system.includes('list_subagent_models'),false)
 assert.equal((await second.host.snapshot(second.main.id)).nodes[child.id].role?.id,'reviewer')
})

test('Loader zero ask-user overrides use the shipped native timed tool with a 60-second default',async t=>{
 const {ctx,main}=await boot(t,[],undefined,false,true)
 const schema=main.ctx.get('tools')!.schemas(main).find(tool=>tool.name==='ask_user_question')!
 assert.ok(JSON.stringify(schema).includes('default 60'))
 const result=await ctx.tools.execute({name:'ask_user_question',arguments:{questions:[{id:'native-timed',question:'Choose a path'}],timeout:1},agent:main,callId:ToolCallId('native-timed'),signal})
 assert.equal(result.isError,false,JSON.stringify(result))
 assert.ok(JSON.stringify(result).includes('pending'))
 assert.ok(JSON.stringify(result).includes('Do not treat this as permission'))
})


test('Loader mounts shipped standard, Manager and worker presets without synthetic tool registrations',async t=>{
 const {ctx,main,start,root}=await boot(t,[{hangAfter:[]},{hangAfter:[]},{hangAfter:[]}],undefined,false,false,true)
 const names=(agent:Agent)=>ctx.tools.schemas(agent).map(tool=>tool.name)
 assert.ok(names(main).includes('delegate'))
 assert.ok(!names(main).includes('subagent'));assert.ok(!names(main).includes('subagent_fork'));assert.ok(names(main).includes('workflow'))
 assert.equal(main.session.header.agentPreset,'standard')
 const manager=await start('manager',main,'real-manager'),worker=await start('subagent',main,'real-worker')
 assert.ok(ctx.agents.get(manager.childId));assert.ok(ctx.agents.get(worker.childId))
 assert.ok(names(ctx.agents.get(manager.childId)!).includes('delegate'))
 assert.ok(names(ctx.agents.get(manager.childId)!).includes('workflow'))
 assert.ok(!names(ctx.agents.get(worker.childId)!).includes('workflow'))
 assert.ok(!names(ctx.agents.get(worker.childId)!).includes('delegate'))
 const readonlyRun=await start('subagent-readonly',main,'real-readonly'),readonly=ctx.agents.get(readonlyRun.childId)!
 assert.ok(names(readonly).includes('read'))
 for(const name of ['write','edit','delegate','workflow'])assert.ok(!names(readonly).includes(name),name)
 const path=join(root,'readonly-fixture.txt');await writeFile(path,'keyless readonly fixture')
 const read=await ctx.tools.execute({name:'read',arguments:{file_path:path},agent:readonly,callId:ToolCallId('real-readonly-read'),signal})
 assert.equal(read.isError,false,JSON.stringify(read));assert.match(JSON.stringify(read),/keyless readonly fixture/)
 const denied=await ctx.tools.execute({name:'write',arguments:{file_path:path,content:'must not write'},agent:readonly,callId:ToolCallId('real-readonly-denied'),signal})
 assert.equal(denied.isError,true);assert.equal(await readFile(path,'utf8'),'keyless readonly fixture')
 const child=ctx.agents.get(worker.childId)!
 ctx.subagents.continuity.bind(main,child.id)
 const continuityRead=await ctx.tools.execute({name:'continuity_commit_read',arguments:{keys:['risk.level']},agent:child,callId:ToolCallId('shipped-continuity-read'),signal})
 assert.equal(continuityRead.isError,false,JSON.stringify(continuityRead))
 const committed=await ctx.tools.execute({name:'continuity_commit',arguments:{event_id:'shipped-confirmed-decision',patch:[{key:'risk.level',before:null,after:'high'}],reason:'confirmed fixture decision'},agent:child,callId:ToolCallId('shipped-continuity-commit'),signal})
 assert.equal(committed.isError,false,JSON.stringify(committed))
 assert.ok(main.session.snapshotEvents().some(e=>e.type==='continuity/transaction'&&e.data.eventId==='shipped-confirmed-decision'))
 assert.ok(ctx.subagents.continuity.pending().some(item=>item.eventId==='shipped-confirmed-decision'))
 const delivery=ctx.subagents.continuity.processNow('shipped-process-confirmed',main.id)
 assert.equal(delivery.accepted,true)

 const prompt=JSON.stringify(await ctx.systemPrompt.assemble({agent:main,scope:main}))
 assert.match(prompt,/Work mode/)
})
