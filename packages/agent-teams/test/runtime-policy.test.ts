import {test} from 'node:test'
import assert from 'node:assert/strict'
import {CapacityGate} from '../src/capacity.ts'
import {foldRuntime,legacyRuntime,decodeEvent} from '../src/runtime.ts'
import {inheritedRouting,template,recommendation} from '../src/routing.ts'
import {validateHops,parseRoutes,parseRetry,delayFor,DEFAULT_RETRY,policy,ensurePolicy} from '../src/policy.ts'
import {runtimeReader} from '../src/api.ts'
import {LlmError} from '@deepseek-ai/dsh-llm'
import {registerRecovery,failure} from '../src/recovery.ts'
import {Context} from '@deepseek-ai/cordis'
import {SessionStore,SessionId,appendPluginRecord} from '@deepseek-ai/dsh-session'
import {createSettings} from '../src/settings.ts'
const a={provider:'official',model:'a'},b={provider:'official',model:'b'},c={provider:'official',model:'c'}
test('FIFO capacity cancels queued callers and releases only once',async()=>{
 const gate=new CapacityGate(()=>[{id:'shared',providers:['official'],maxConcurrent:1}])
 const first=await gate.acquire('official'),order:number[]=[],abort=new AbortController()
 const second=gate.acquire('official').then(release=>{order.push(2);return release})
 const cancelled=gate.acquire('official',abort.signal);abort.abort();await assert.rejects(cancelled)
 const third=gate.acquire('official').then(release=>{order.push(3);return release})
 assert.equal(gate.snapshot()[0]!.queued,2);first();first();(await second)();(await third)()
 assert.deepEqual(order,[2,3]);assert.equal(gate.snapshot()[0]!.active,0);gate.close();await assert.rejects(gate.acquire('official'))
})
test('overlapping capacity providers reject configuration',()=>{
 const gate=new CapacityGate(()=>[{id:'a',providers:['official'],maxConcurrent:1},{id:'b',providers:['official'],maxConcurrent:2}]);assert.throws(()=>gate.snapshot())
})
test('default role inheritance and templates use only registered official routes',()=>{
 const routing=inheritedRouting();assert.equal(recommendation(routing,'reviewer',[]),undefined)
 const empty=template('mixed',[]);assert.deepEqual(empty,routing)
 const preset=template('deepseek-only',[{provider:'deepseek',model:'deepseek-chat'}]);assert.equal(preset.roles.reviewer.kind,'exact')
 assert.equal(recommendation(preset,'reviewer',[]),undefined)
})
test('automatic hops are filtered per creation pool while explicit chains reject atomically',()=>{
 const session={header:{origin:'subagent'},snapshotEvents:()=>[{type:'plugin:agent-teams/policy-inherited',data:{pool:{enabled:true,routes:[a,b]}}}]}
 assert.deepEqual(validateHops(session,[b,c],[a,b,c],false),{allowed:[b],filteredHops:[{route:c,reason:'outside-child-pool'}]})
 assert.throws(()=>validateHops(session,[b,c],[a,b,c],true),/Explicit fallback/)
 assert.deepEqual(validateHops({header:{},snapshotEvents:()=>[]},[c],[c],false).allowed,[c])
 assert.deepEqual(validateHops({header:{origin:'subagent'},snapshotEvents:()=>[]},[b],[b],false).allowed,[])
})
test('fallback chains bound hops and reject effort, duplicates and unknown retry fields',()=>{
 assert.throws(()=>parseRoutes([a,a]));assert.throws(()=>parseRoutes([{...a,effort:'high'}]));assert.throws(()=>parseRoutes([a,b,c,{provider:'other',model:'d'}]))
 assert.throws(()=>parseRetry({mode:'until-cancelled',fallbackOnTransient:true}));assert.throws(()=>parseRetry({baseDelayMs:0}));assert.throws(()=>parseRetry({bogus:true}))
})
test('bounded exponential retry exhausts budget and until-cancelled has cancellable finite backoff',()=>{
 assert.equal(delayFor(DEFAULT_RETRY,0,0,0),1000);assert.equal(delayFor(DEFAULT_RETRY,1,0,1000),4000)
 assert.equal(delayFor(DEFAULT_RETRY,8,0,10000),undefined)
 assert.equal(delayFor({...DEFAULT_RETRY,mode:'until-cancelled'},100000,0,999999999),300000)
})
test('unified runtime requires own native request evidence and decodes old events without writing them',()=>{
 const row=foldRuntime('child',[{type:'plugin:vsp/policy-identity',data:{role:'reviewer'}},{type:'model/selection',data:{next:a}},{type:'request/header',time:20,data:{header:{config:b}}},{type:'plugin:agent-teams/model-route',data:{sessionId:'different',actual:c}}])
 assert.equal(row.role.id,'reviewer');assert.deepEqual(row.actual,{logical:b,dispatch:b});assert.deepEqual(row.configured,a);assert.equal(row.history.length,0)
 assert.deepEqual(legacyRuntime(row).actual,b)
 assert.equal(foldRuntime('new',[{type:'model/selection',data:{next:a}}]).actualState,'not-requested')
})
test('model runtime limits targets to descendants; authenticated human RPC supports batches without viewer',async()=>{
 const nodes:any={root:{id:'root',runtime:foldRuntime('root',[])},child:{id:'child',parentId:'root',runtime:foldRuntime('child',[])},sibling:{id:'sibling',parentId:'root'}}
 const host={snapshot:async()=>({nodes,revision:1})}
 const ctx={sessions:{list:()=>[{id:'root'}]},sessionQuery:{observeSession:async(id:string)=>({events:[{type:'request/context',data:a}],inheritedEventCount:0,[Symbol.dispose](){}})}}
 const read=runtimeReader(host,ctx)
 await assert.rejects(read({viewerSessionId:'child',sessionIds:['sibling']},undefined,true),/outside/)
 assert.equal((await read({sessionIds:['child','sibling'],limit:64})).sessions.length,2)
 const page=await read({viewerSessionId:'root',limit:1});assert.equal(page.nextOffset,1)
 await assert.rejects(read({sessionIds:['root'],limit:65}),/pagination/)
})
function settingsFixture(failPool=false){
 let routing=inheritedRouting(),pool={enabled:false,allowedModels:[a]},poolRevision=1
 const config={expertRouting:{get:()=>routing}}
 const row=()=>({ns:'subagent-model-selection-settings',revision:poolRevision,value:pool})
 const ctx:any={llm:{listProviders:()=>[{id:'official'}],listModels:async()=>[{id:'a'},{id:'b'},{id:'c'}]},get:(id:string)=>id==='configEditor'?{entries:()=>[{options:{id:'agent-teams'}}],configuration:()=>[{entry:{options:{id:'agent-teams'}},inherited:{expertRouting:routing},override:{}},{entry:{options:{id:'subagent-model-selection-settings'}},inherited:pool,override:{}}],edit:async(_entry:any,fn:any)=>{routing=fn({expertRouting:routing},{}).expertRouting}}:id==='settings'?{describe:()=>[row()],mutate:async(_ns:any,ops:any,expected:number)=>{if(failPool)throw new Error('injected pool failure');if(expected!==poolRevision)throw new Error('conflict');for(const op of ops)(pool as any)[op.path[0]]=op.value;poolRevision++}}:undefined}
 return createSettings(ctx,config)
}
test('source/pool save preserves independent models, allows all-inherit disabled selection and rejects CAS conflicts',async()=>{
 const controller=settingsFixture(),before=await controller.read()
 const after=await controller.save({...before,enabled:false})
 assert.deepEqual(after.desiredPool,[a]);assert.equal(after.enabled,false)
 await assert.rejects(controller.save(before),/revision conflict/)
 const deleted=await controller.read();deleted.routing.roles.executor={kind:'exact',primary:b,fallback:[],onUnavailable:'stop'}
 await assert.rejects(controller.save({...deleted,desiredPool:[a]}),/primary-not-in-desired-pool/)
})
test('pool write failure rolls source back and keeps delegation ready',async()=>{
 const controller=settingsFixture(true),before=await controller.read(),next=inheritedRouting();next.roles.executor={kind:'exact',primary:b,fallback:[],onUnavailable:'stop'}
 await assert.rejects(controller.save({...before,routing:next,desiredPool:[a,b],enabled:true}),/injected/)
 assert.deepEqual((await controller.read()).routing,before.routing);assert.equal(controller.ready(),true)
})

function coordinatorFixture(child=false,enabled=true,flush=true){
 const store=new SessionStore(new Context()),session=store.create(SessionId('fixture'),child?{meta:{origin:'subagent',parentSession:SessionId('parent')}}:undefined)
 if(child){appendPluginRecord(session,'plugin:agent-teams/policy-inherited' as any,{policy:{},pool:{enabled,routes:[a,b]}} as any)}
 appendPluginRecord(session,'plugin:agent-teams/policy-settings' as any,{allowFallback:true,routes:[b,c],explicitRoutes:false,retry:{maxRetries:0}} as any)
 const handlers=new Map<string,any>(),ctx:any={llm:{listProviders:()=>[{id:'official'}],listModels:async()=>[a,b,c].map(m=>({id:m.model})),resolveModelInfo:async()=>({})},sessions:{flush:async()=>flush},on:(name:string,fn:any)=>handlers.set(name,fn),effect:()=>{}}
 const gate=registerRecovery(ctx,{}),agent={id:session.id,session},event={agent,turn:1,step:1,signal:new AbortController().signal}
 return {session,gate,event,request:handlers.get('agent/request'),error:handlers.get('agent/request-error'),stream:handlers.get('llm/stream')}
}
test('coordinator filters automatic chains before admission and stops disabled child fallback',async()=>{
 const f=coordinatorFixture(true,false)
 assert.deepEqual(await f.request(f.event,async()=>a),a)
 assert.equal(await f.error({...f.event,failure:{code:'AUTHENTICATION_ERROR'}},async()=>undefined),undefined)
 const filtered=f.session.snapshotEvents().find(e=>String(e.type)==='plugin:agent-teams/filtered-hops')
 assert.ok(filtered);assert.equal((filtered.data as any).filteredHops.length,2)
 f.gate.close()
})
test('coordinator changes only authorized routes after definite failures and blocks committed-output replay',async()=>{
 const f=coordinatorFixture()
 await f.request(f.event,async()=>a)
 assert.deepEqual(await f.error({...f.event,failure:{code:'AUTHENTICATION_ERROR'}},async()=>undefined),{kind:'retry'})
 const changed=await f.request(f.event,async()=>a);assert.equal(changed.model,'b')
 for await(const _chunk of f.stream({sessionId:f.session.id,provider:'official',signal:f.event.signal},async function*(){yield {type:'text-delta',text:'committed'}})){}
 assert.equal(await f.error({...f.event,failure:{code:'AUTHENTICATION_ERROR'}},async()=>undefined),undefined)
 f.gate.close()
})
test('coordinator receipt persistence failure refuses admission',async()=>{
 const f=coordinatorFixture(false,true,false)
 await assert.rejects(f.request(f.event,async()=>a),/persisted/);f.gate.close()
})

test('legacy VSP inherited retry drops retired goal fields and keeps supported budgets',()=>{
 const old={header:{},snapshotEvents:()=>[{type:'plugin:vsp/policy-inherited',data:{policy:{allowFallback:false,retry:{maxRetries:8,maxElapsedMs:1800000,goalMaxRetries:100,goalMaxElapsedMs:21600000,baseDelayMs:1000,maxDelayMs:300000,multiplier:4,fallbackOnTransient:false}}}}]}
 const restored=policy(old)
 assert.equal(restored.retry.maxRetries,8);assert.equal(restored.retry.maxElapsedMs,1800000)
 assert.deepEqual((restored as any).legacyDiagnostics.ignoredFields,['retry.goalMaxRetries','retry.goalMaxElapsedMs'])
})

test('legacy inherited policy upgrades its missing pool from the immutable parent snapshot',async()=>{
 const store=new SessionStore(new Context()),parent=store.create(SessionId('parent')),child=store.create(SessionId('child'),{meta:{origin:'subagent',parentSession:parent.id}})
 parent.append('subagent/model-selection-policy',{allowedModels:[a,b]})
 appendPluginRecord(child,'plugin:vsp/policy-inherited' as any,{parentId:parent.id,policy:{allowFallback:true,retry:{goalMaxRetries:100,goalMaxElapsedMs:21600000}}} as any)
 const ctx={sessions:{get:(id:string)=>id==='parent'?parent:child,flush:async()=>true}}
 await ensurePolicy(ctx,child)
 assert.deepEqual(validateHops(child,[b,c],[a,b,c],false).allowed,[b])
 assert.equal(child.snapshotEvents().filter(e=>String(e.type)==='plugin:vsp/policy-inherited').length,1)
 assert.equal(child.snapshotEvents().filter(e=>String(e.type)==='plugin:agent-teams/policy-inherited').length,1)
})
test('source rejection after disk commit stops delegation until persisted/live state agrees',async()=>{
 let live=inheritedRouting(),stored=live,failSource=true
 const native={enabled:false,allowedModels:[]},config={expertRouting:{get:()=>live}}
 const editor={entries:()=>[{options:{id:'agent-teams'}}],configuration:()=>[{entry:{options:{id:'agent-teams'}},inherited:{expertRouting:stored},override:{}},{entry:{options:{id:'subagent-model-selection-settings'}},inherited:native,override:{}}],edit:async(_entry:any,fn:any)=>{stored=fn({expertRouting:failSource?live:stored},{}).expertRouting;if(failSource)throw new Error('reconcile and rollback failed');live=stored}}
 const ctx:any={llm:{listProviders:()=>[],listModels:async()=>[]},get:(id:string)=>id==='configEditor'?editor:id==='settings'?{describe:()=>[{ns:'subagent-model-selection-settings',revision:1,value:native}],mutate:async(_ns:any,ops:any)=>{for(const op of ops)(native as any)[op.path[0]]=op.value}}:undefined}
 const controller=createSettings(ctx,config),before=await controller.read(),next=inheritedRouting();next.roles.executor.onUnavailable='fallback'
 await assert.rejects(controller.save({...before,routing:next}),/reconcile/)
 assert.equal(controller.ready(),false);assert.equal((await controller.read()).consistent,false)
 failSource=false;const current=await controller.read()
 const repaired=await controller.save({...current,routing:next})
 assert.equal(repaired.consistent,true);assert.deepEqual(live,next);assert.deepEqual(stored,next);assert.equal(controller.ready(),true)
})
test('requested primary survives fallback, reset and last-used native input',async()=>{
 const f=coordinatorFixture();await f.request(f.event,async()=>a)
 await f.error({...f.event,failure:new LlmError('denied','AUTH')},async()=>undefined)
 assert.equal((await f.request(f.event,async()=>a)).model,'b')
 appendPluginRecord(f.session,'plugin:agent-teams/recovery-state' as any,{reset:true} as any);f.gate.resetState(f.session.id)
 assert.equal((await f.request({...f.event,step:2},async()=>b)).model,'a');f.gate.close()
})
test('sticky expiration returns to durable requested primary, not last-used header',async()=>{
 const f=coordinatorFixture();await f.request(f.event,async()=>a)
 await f.error({...f.event,failure:new LlmError('denied','AUTH')},async()=>undefined)
 assert.equal((await f.request(f.event,async()=>a)).model,'b')
 const now=Date.now;Date.now=()=>now()+600001
 try{assert.equal((await f.request({...f.event,step:2},async()=>b)).model,'a')}finally{Date.now=now;f.gate.close()}
})
test('Core STREAM_CLOSED and TRANSPORT errors are retryable; 429 does not imply quota',async()=>{
 const closed=new LlmError('DeepSeek Messages stream ended before message_stop','STREAM_CLOSED')
 assert.equal(failure(closed).category,'transient');assert.equal(failure(closed.failure).category,'transient')
 assert.equal(failure(new LlmError('Connection closed','TRANSPORT')).category,'transient')
 assert.equal(failure(new LlmError('Too many requests','RATE_LIMIT',{status:429})).category,'rate-limit')
 const f=coordinatorFixture();appendPluginRecord(f.session,'plugin:agent-teams/policy-settings' as any,{retry:{maxRetries:1,maxElapsedMs:5000,baseDelayMs:1000,maxDelayMs:1000}} as any)
 await f.request(f.event,async()=>a)
 assert.deepEqual(await f.error({...f.event,failure:closed.failure},async()=>undefined),{kind:'retry'})
 assert.equal((await f.request(f.event,async()=>a)).model,'a');f.gate.close()
})
test('until-cancelled uses finite abortable backoff without taking a capacity slot',async()=>{
 const f=coordinatorFixture(),abort=new AbortController()
 appendPluginRecord(f.session,'plugin:agent-teams/policy-settings' as any,{retry:{mode:'until-cancelled',maxRetries:0,baseDelayMs:1000,maxDelayMs:1000}} as any)
 const event={...f.event,signal:abort.signal};await f.request(event,async()=>a)
 const timer=setTimeout(()=>abort.abort(new Error('cancelled fixture')),10)
 try{await assert.rejects(f.error({...event,failure:new LlmError('closed','STREAM_CLOSED').failure},async()=>undefined),/cancelled/)}finally{clearTimeout(timer);f.gate.close()}
})

test('legacy writer resetCount, startedAt and retryPolicyKey restore the same fallback budget',async()=>{
 const f=coordinatorFixture(),at=Date.now(),retry={...DEFAULT_RETRY,maxRetries:1,goalMaxRetries:100,goalMaxElapsedMs:21600000}
 appendPluginRecord(f.session,'plugin:vsp/policy-settings' as any,{resetSticky:true,retry} as any)
 appendPluginRecord(f.session,'plugin:vsp/model-route' as any,{version:1,sessionId:f.session.id,turn:1,step:1,requested:a,previous:a,actual:b,kind:'model-fallback',reasonCode:'AUTH_UNAVAILABLE',at,stickyEpoch:{selection:'0',reset:1}} as any)
 appendPluginRecord(f.session,'plugin:vsp/recovery-state' as any,{retryPolicyKey:JSON.stringify(retry),turn:1,step:1,requested:a,retries:1,totalRetries:7,startedAt:at-100,selection:'0',reset:1,mode:'bounded'} as any)
 const mapped=decodeEvent({type:'plugin:vsp/recovery-state',data:{retryPolicyKey:JSON.stringify(retry),startedAt:at,selection:'0',reset:1}}) as any
 assert.equal(mapped.data.legacyRetry.maxRetries,1);assert.equal(mapped.data.legacyRetry.goalMaxRetries,undefined);assert.equal(mapped.data.started,at)
 assert.equal((await f.request(f.event,async()=>b)).model,'b')
 const receipt=f.session.snapshotEvents().findLast(e=>String(e.type)==='plugin:agent-teams/model-route')!.data as any
 assert.equal(receipt.epoch.resetSeq,1);assert.equal(receipt.attempt,7)
 assert.equal(await f.error({...f.event,failure:new LlmError('closed','STREAM_CLOSED').failure},async()=>undefined),undefined)
 f.gate.close()
})
test('direct native model selection waits for its next assembly and becomes durable primary',async()=>{
 const f=coordinatorFixture();await f.request(f.event,async()=>a)
 // This event is owned by Core's API controller, outside this plugin's type augmentation imports.
 f.session.append('model/selection' as any,{provider:c.provider,model:c.model})
 assert.equal((await f.request({...f.event,step:2},async()=>a)).model,'a')
 assert.equal(f.session.snapshotEvents().filter(e=>String(e.type)==='plugin:agent-teams/requested-primary').length,1)
 assert.equal((await f.request({...f.event,step:3},async()=>c)).model,'c')
 assert.equal((await f.request({...f.event,step:4},async()=>c)).model,'c')
 const primary=f.session.snapshotEvents().findLast(e=>String(e.type)==='plugin:agent-teams/requested-primary')!.data as any
 assert.deepEqual(primary.route,c);assert.equal(primary.selectionSeq,1);f.gate.close()
})
test('losing memory during a retry on fallback B restores B and its spent retry budget',async()=>{
 const f=coordinatorFixture();appendPluginRecord(f.session,'plugin:agent-teams/policy-settings' as any,{retry:{maxRetries:1,maxElapsedMs:5000,baseDelayMs:1000,maxDelayMs:1000}} as any)
 await f.request(f.event,async()=>a);await f.error({...f.event,failure:new LlmError('denied','AUTH').failure},async()=>undefined)
 assert.equal((await f.request(f.event,async()=>a)).model,'b')
 assert.deepEqual(await f.error({...f.event,failure:new LlmError('closed','STREAM_CLOSED').failure},async()=>undefined),{kind:'retry'})
 f.gate.resetState(f.session.id)
 assert.equal((await f.request(f.event,async()=>b)).model,'b')
 assert.equal(await f.error({...f.event,failure:new LlmError('closed','STREAM_CLOSED').failure},async()=>undefined),undefined)
 f.gate.close()
})
for(const [label,chunk] of [
 ['reasoning-only',{type:'reasoning-delta',index:0,text:'analysis already emitted'}],
 ['block-end-only',{type:'block-end',index:0,block:{type:'text',text:'complete text block'}}],
] as const)test(label+' content before STREAM_CLOSED forbids replay and downstream retries',async()=>{
 const f=coordinatorFixture();appendPluginRecord(f.session,'plugin:agent-teams/policy-settings' as any,{retry:{maxRetries:1,maxElapsedMs:5000,baseDelayMs:1000,maxDelayMs:1000}} as any)
 await f.request(f.event,async()=>a)
 for await(const _ of f.stream({sessionId:f.session.id,provider:'official',signal:f.event.signal},async function*(){yield chunk})){}
 let downstream=0
 assert.equal(await f.error({...f.event,failure:new LlmError('closed','STREAM_CLOSED').failure},async()=>{downstream++;return {kind:'retry'}}),undefined)
 assert.equal(downstream,0);f.gate.close()
})
