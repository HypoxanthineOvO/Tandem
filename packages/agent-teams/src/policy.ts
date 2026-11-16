/** Provider-independent task policy and authorization. All new facts are persisted neutrally. */
import { appendPluginRecord, SessionId } from '@deepseek-ai/dsh-session'
import { decodeEvent, route, type Route } from './runtime.ts'
import { object } from './util.ts'
export interface Retry { mode:'bounded'|'until-cancelled'; maxRetries:number; maxElapsedMs:number; baseDelayMs:number; maxDelayMs:number; multiplier:number; fallbackOnTransient:boolean }
export interface Policy { userDenyFallback?:boolean; allowFallback:boolean; allowChannelFallback:boolean; routes:Route[]; explicitRoutes?:boolean; retry:Retry }
export const DEFAULT_RETRY:Retry={mode:'bounded',maxRetries:8,maxElapsedMs:1800000,baseDelayMs:1000,maxDelayMs:300000,multiplier:4,fallbackOnTransient:false}
export const events=(session:any)=>session.snapshotEvents(session.inheritedEventCount??0).map(decodeEvent)
export async function record(ctx:any,session:any,type:string,data:any) {
  appendPluginRecord(session,type as any,data)
  if(!await ctx.sessions.flush(session)) throw new Error('AgentTeams record could not be persisted; dispatch stopped')
}
export function parseRetry(value:unknown,base:Retry=DEFAULT_RETRY):Retry {
 const raw=object(value), keys=Object.keys(DEFAULT_RETRY)
 if(Object.keys(raw).some(k=>!keys.includes(k)))throw new Error('Unknown retry field')
 const r={...base,...raw} as Retry
 if(!['bounded','until-cancelled'].includes(r.mode)||![r.maxRetries,r.maxElapsedMs,r.baseDelayMs,r.maxDelayMs,r.multiplier].every(Number.isFinite)||!Number.isSafeInteger(r.maxRetries)||r.maxRetries<0||r.maxRetries>100000||r.maxElapsedMs<1||r.baseDelayMs<1000||r.maxDelayMs<r.baseDelayMs||r.maxDelayMs>3600000||r.multiplier<1||r.multiplier>100||typeof r.fallbackOnTransient!=='boolean'||r.mode==='until-cancelled'&&r.fallbackOnTransient)throw new Error('Invalid retry policy')
 return r
}
export function parseRoutes(value:unknown):Route[] {
 if(!Array.isArray(value)||value.length>3)throw new Error('Fallback routes must be an ordered chain of at most three hops')
 const result:Route[]=[]
 for(const v of value){const r=route(v);if(!r||Object.keys(object(v)).some(k=>!['provider','model'].includes(k))||result.some(x=>x.provider===r.provider&&x.model===r.model))throw new Error('Invalid or repeated fallback route');result.push(r)}
 return result
}
export function policy(session:any, defaultRetry?:unknown):Policy {
 let result:Policy={allowFallback:false,allowChannelFallback:false,routes:[],retry:parseRetry(defaultRetry)}
 for(const e of events(session)){
  if(!['plugin:agent-teams/policy-inherited','plugin:agent-teams/policy-settings'].includes(e.type))continue
  const data=object(e.data), d=object(e.type.endsWith('policy-inherited')?data.policy:data)
  result={...result,...d,...(data.legacyDiagnostics?{legacyDiagnostics:data.legacyDiagnostics}:{}),...(d.routes!==undefined?{routes:parseRoutes(d.routes)}:{}),retry:parseRetry(d.retry,result.retry)} as Policy
 }
 return result
}
export function poolAtCreation(parent:any){
 const e=parent.snapshotEvents().find((e:any)=>e.type==='subagent/model-selection-policy')
 const data=object(e?.data)
 return {enabled:Array.isArray(data.allowedModels)&&data.allowedModels.length>0,routes:Array.isArray(data.allowedModels)?data.allowedModels:[]}
}
export async function ensurePolicy(ctx:any,session:any,defaultRetry?:unknown) {
 if(session.header.origin!=='subagent')return
 const inherited=events(session).findLast((e:any)=>e.type==='plugin:agent-teams/policy-inherited')
 if(inherited&&object(inherited.data).pool!==undefined)return
 let parent=ctx.sessions.get(SessionId(session.header.parentSession))
 if(!parent&&ctx.sessionQuery){
  using observed=await ctx.sessionQuery.observeSession(session.header.parentSession,{projectionMode:'none'})
  const snapshot=[...observed.events]
  parent={id:session.header.parentSession,header:observed.header,inheritedEventCount:observed.inheritedEventCount,snapshotEvents:(offset=0)=>snapshot.slice(offset)}
 }
 if(!parent)throw new Error('Parent policy unavailable; child recovery cannot infer authority')
 await record(ctx,session,'plugin:agent-teams/policy-inherited',{parentId:parent.id,policy:inherited?policy(session,defaultRetry):policy(parent,defaultRetry),pool:poolAtCreation(parent),...(inherited?{legacyUpgrade:true}:{})})
}
export function validateHops(session:any,hops:Route[],models:Route[],explicit:boolean){
 const inherited=events(session).findLast((e:any)=>e.type==='plugin:agent-teams/policy-inherited')
 const pool=object(object(inherited?.data).pool), isChild=session.header.origin==='subagent'
 const filteredHops:any[]=[], allowed:Route[]=[]
 for(const r of hops){
  const reason=isChild&&pool.enabled!==true?'selection-disabled':isChild&&!(Array.isArray(pool.routes)&&pool.routes.some((a:any)=>a.provider===r.provider&&a.model===r.model))?'outside-child-pool':!models.some(a=>a.provider===r.provider&&a.model===r.model)?'unregistered':undefined
  if(reason)filteredHops.push({route:r,reason});else allowed.push(r)
 }
 if(explicit&&filteredHops.length)throw new Error('Explicit fallback chain rejected: '+JSON.stringify(filteredHops))
 return {allowed,filteredHops}
}
export function delayFor(r:Retry,retries:number,started:number,now:number):number|undefined {
 if(r.mode==='bounded'&&(retries>=r.maxRetries||now-started>=r.maxElapsedMs))return
 const delay=Math.min(r.maxDelayMs,r.baseDelayMs*r.multiplier**Math.min(retries,100))
 if(r.mode==='bounded'&&now-started+delay>r.maxElapsedMs)return
 return Math.max(1000,delay)
}
export function sleep(ms:number,signal:AbortSignal):Promise<void>{
 signal.throwIfAborted()
 return new Promise((resolve,reject)=>{const abort=()=>{clearTimeout(timer);reject(signal.reason)};const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},ms);signal.addEventListener('abort',abort,{once:true})})
}
