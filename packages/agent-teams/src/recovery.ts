/** Native request recovery with durable requested-primary, retry budgets and logical sticky routes. */
import { CapacityGate, type CapacityPool } from './capacity.ts'
import type { RecoveryFailure, RouteReceipt } from './route-receipt.ts'
import { catalog } from './routing.ts'
import { object, snippet } from './util.ts'
import { route, type Route } from './runtime.ts'
import { policy, ensurePolicy, record, validateHops, delayFor, sleep, events, parseRetry } from './policy.ts'
const transientCodes=new Set(['TRANSPORT','NETWORK','NETWORK_UNAVAILABLE','STREAM_CLOSED','INCOMPLETE_STREAM','TIMEOUT','REQUEST_TIMEOUT','CONNECTION_ERROR','OVERLOADED','SERVICE_UNAVAILABLE'])
export function failure(value:unknown): RecoveryFailure {
  const raw=object(value),nested=object(raw.failure)
  const d:Record<string,unknown>={...nested,...raw,message:raw.message??nested.message}
  const status=Number(d.status??d.statusCode??d.httpStatus),code=String(d.code??'REQUEST_FAILED').slice(0,64)
  const signature=code+' '+String(d.message??'')
  const category=code.toUpperCase()==='AUTH'||[401,403].includes(status)||/authentication|unauthorized|forbidden|invalid.api.key|permission.denied/i.test(signature)?'auth-unavailable':/quota.exhausted|insufficient.quota|billing.hard.limit/i.test(signature)?'quota-exhausted':status===429||/http.?429|rate.limit/i.test(signature)?'rate-limit':transientCodes.has(code.toUpperCase())||[408,425].includes(status)||status>=500||/http.?5\d\d|timeout|network|econn|eof|overload|temporary|stream ended before/i.test(signature)?'transient':'other'
  return {category,code,...(Number.isFinite(status)?{status}:{}),summary:snippet(String(d.message??code))}
}
interface Epoch {selectionSeq:number;resetSeq:number}
interface State {
  turn:number;step:number;requested:Route;current:Route;index:number;retries:number;totalRetries:number
  started:number;committed:boolean;epoch:Epoch;stickySince?:number;restored?:boolean;retryKey:string
  failure?:ReturnType<typeof failure>
}
/** Empty framing/usage is not content; deltas and completed blocks are. */
export function emittedContent(chunk:any):boolean {
  if(chunk.type==='text-delta'||chunk.type==='reasoning-delta')return typeof chunk.text==='string'&&chunk.text.length>0
  if(chunk.type==='tool-call-delta')return Boolean(chunk.name||chunk.argumentsDelta)
  if(chunk.type==='block-end')return ['text','reasoning'].includes(chunk.block?.type)?Boolean(chunk.block.text?.length):true
  return false
}
const same=(a:any,b:any)=>a?.provider===b?.provider&&a?.model===b?.model
const sameEpoch=(a:any,b:Epoch)=>a?.selectionSeq===b.selectionSeq&&a?.resetSeq===b.resetSeq
export function registerRecovery(ctx:any,config:any){
  const gate=new CapacityGate(()=>config.recovery?.capacityPools??[] as CapacityPool[])
  gate.snapshot()
  const recheckMs=config.recovery?.primaryRecheckMs??600000
  if(!Number.isSafeInteger(recheckMs)||recheckMs<1000)throw new Error('primaryRecheckMs must be an integer of at least 1000 ms')
  const states=new Map<string,State>()
  const recordRoute=(session:any,receipt:RouteReceipt & Record<string,unknown>)=>record(ctx,session,'plugin:agent-teams/model-route',receipt)
  const persist=(session:any,state:State)=>record(ctx,session,'plugin:agent-teams/recovery-state',{...state,startedAt:state.started})
  ctx.on('agent/request',async(e:any,next:any)=>{
    const input=await next();e.signal.throwIfAborted()
    const session=e.agent.session
    await ensurePolicy(ctx,session,config.recovery?.retry)
    const own=events(session),selection=own.filter((x:any)=>x.type==='model/selection')
    const epoch:Epoch={selectionSeq:selection.length,resetSeq:own.filter((x:any)=>x.legacyResetEpochDelta===1||x.type==='plugin:agent-teams/recovery-state'&&x.data?.reset===true).length}
    const lastSelectionIndex=own.findLastIndex((x:any)=>x.type==='model/selection')
    const primaryFact=own.findLast((x:any)=>x.type==='plugin:agent-teams/requested-primary'&&x.data?.selectionSeq===epoch.selectionSeq)?.data
    const lastReceipt=own.findLast((x:any,i:number)=>i>lastSelectionIndex&&x.type==='plugin:agent-teams/model-route'&&x.data?.sessionId===e.agent.id)?.data
    const saved=own.findLast((x:any)=>x.type==='plugin:agent-teams/recovery-state'&&x.data?.reset!==true)?.data
    const selected=route(selection.at(-1)?.data)??route(selection.at(-1)?.data?.next)
    // Core applies a user selection only after its next assembly. Never freeze an older assembled input as the new primary.
    if(!primaryFact&&selected&&!same(input,selected)&&!same(lastReceipt?.requested,selected)&&!(saved?.epoch?.selectionSeq===epoch.selectionSeq&&same(saved.requested,selected))){states.delete(e.agent.id);return input}
    // Header config is last-used state. A reset/recheck retains the durable requested route.
    const requested=route(primaryFact?.route)??selected??route(lastReceipt?.requested)??(saved?.epoch?.selectionSeq===epoch.selectionSeq?route(saved.requested):undefined)??route(input)
    if(!requested)throw new Error('Invalid native primary')
    if(!primaryFact)await record(ctx,session,'plugin:agent-teams/requested-primary',{route:requested,selectionSeq:epoch.selectionSeq,source:lastReceipt?'legacy-requested':'native-selection'})
    const settings=policy(session,config.recovery?.retry),models=await catalog(ctx.llm)
    const hops=settings.allowFallback?validateHops(session,settings.routes,models,settings.explicitRoutes===true):{allowed:[],filteredHops:[]}
    if(hops.filteredHops.length)await record(ctx,session,'plugin:agent-teams/filtered-hops',{at:Date.now(),filteredHops:hops.filteredHops})
    const authorized=[requested,...hops.allowed],retryKey=JSON.stringify(settings.retry)
    let state=states.get(e.agent.id)
    if(!state||state.turn!==e.turn||state.step!==e.step||!sameEpoch(state.epoch,epoch)){
      state={turn:e.turn,step:e.step,requested,current:requested,index:0,retries:0,totalRetries:0,started:Date.now(),committed:false,epoch,retryKey}
      if(saved?.turn===e.turn&&saved?.step===e.step&&sameEpoch(saved.epoch,epoch)&&same(saved.requested,requested)){
        const active=route(saved.current)??route(lastReceipt?.logical??lastReceipt?.actual)
        state.index=Math.max(0,authorized.findIndex(r=>same(r,active)))
        state.current=authorized[state.index]!
        state.retries=Number.isSafeInteger(saved.retries)&&saved.retries>=0?saved.retries:0
        state.totalRetries=Number.isSafeInteger(saved.totalRetries)&&saved.totalRetries>=0?saved.totalRetries:state.retries
        state.started=Number.isFinite(saved.started)?saved.started:Date.now()
        state.retryKey=typeof saved.retryKey==='string'?saved.retryKey:saved.legacyRetry?JSON.stringify(parseRetry(saved.legacyRetry)):retryKey
        state.stickySince=saved.stickySince
      }else if(lastReceipt&&sameEpoch(lastReceipt.epoch,epoch)&&['model-fallback','sticky'].includes(lastReceipt.kind)&&Date.now()-(lastReceipt.stickySince??lastReceipt.at)<recheckMs){
        state.index=Math.max(0,authorized.findIndex(r=>same(r,lastReceipt.logical??lastReceipt.actual)))
        if(state.index){state.stickySince=lastReceipt.stickySince??lastReceipt.at;state.restored=true}
      }
      states.set(e.agent.id,state)
    }
    if(state.retryKey!==retryKey){state.retries=0;state.started=Date.now();state.retryKey=retryKey}
    if(state.index>=authorized.length||!same(authorized[state.index],state.current)&&state.retries>0)state.index=0
    const target=authorized[state.index]!
    await ctx.llm.resolveModelInfo(target.provider,target.model,e.signal)
    state.current=target;state.committed=false
    const kind=state.index?(state.restored?'sticky':'model-fallback'):state.retries?'retry':'primary'
    await recordRoute(session,{version:1,sessionId:e.agent.id,at:Date.now(),turn:e.turn,step:e.step,attempt:state.totalRetries,requested,logical:target,dispatch:target,phase:'admitted',previous:route(input),actual:target,epoch,...(state.index?{stickySince:state.stickySince??Date.now()}:{}),kind,reasonCode:state.restored?'STICKY_FALLBACK':state.failure?.code??'POLICY_PRIMARY',...(state.failure?{failure:state.failure}:{})})
    if(same(target,input))return input
    const {reasoningEffort:_,maxTokens:__,...common}=input
    return {...common,provider:target.provider,model:target.model,...(target.effort?{reasoningEffort:target.effort}:{})}
  },true)
  ctx.on('agent/request-error',async(e:any,next:any)=>{
    const state=states.get(e.agent.id)
    if(!state||state.turn!==e.turn||state.step!==e.step)return next()
    if(e.signal.aborted)return
    if(state.committed)return
    const f=failure(e.failure);state.failure=f
    if(f.category==='other')return next()
    const settings=policy(e.agent.session,config.recovery?.retry),transient=['transient','rate-limit'].includes(f.category)
    const delay=transient?delayFor(settings.retry,state.retries,state.started,Date.now()):undefined
    if(delay!==undefined){
      state.retries++;state.totalRetries++
      await persist(e.agent.session,state)
      await sleep(delay,e.signal)
      return {kind:'retry'}
    }
    if(!transient||settings.retry.fallbackOnTransient){
      const checked=validateHops(e.agent.session,settings.routes,await catalog(ctx.llm),settings.explicitRoutes===true)
      if(settings.allowFallback&&state.index<checked.allowed.length){
        state.index++;state.current=checked.allowed[state.index-1]!;state.retries=0;state.totalRetries++;state.started=Date.now();state.stickySince??=Date.now();state.restored=false
        await persist(e.agent.session,state)
        return {kind:'retry'}
      }
    }
    await recordRoute(e.agent.session,{version:1,sessionId:e.agent.id,at:Date.now(),turn:e.turn,step:e.step,requested:state.requested,logical:state.current,dispatch:state.current,actual:state.current,kind:'stop',phase:'failed',reasonCode:f.code,failure:f,epoch:state.epoch})
  },true)
  ctx.on('llm/stream',function(request:any,next:any){return (async function*(){
    const release=await gate.acquire(request.provider,request.signal)
    const state=request.purpose!=='compaction'?states.get(request.sessionId):undefined
    try{
      for await(const chunk of next()){
        if(state&&emittedContent(chunk))state.committed=true
        yield chunk
      }
    }finally{release()}
  })()},true)
  ctx.on('agent/disposed',({agent}:any)=>states.delete(agent.id),{global:true})
  ctx.effect(()=>()=>{gate.close();states.clear()},'AgentTeams: dispose request gate')
  return Object.assign(gate,{resetState:(id:string)=>states.delete(id)})
}
