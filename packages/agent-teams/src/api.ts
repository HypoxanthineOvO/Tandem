/** Authenticated browser RPC plus one tree-checked runtime reader. */
import { object } from './util.ts'
import { legacyRuntime, foldRuntime } from './runtime.ts'
export function runtimeReader(host:any,ctx:any){
 return async(input:any,signal?:AbortSignal,descendantsOnly=false)=>{
  const viewer=input.viewerSessionId
  if(viewer!==undefined&&(typeof viewer!=='string'||!viewer||viewer.length>256))throw new Error('Invalid viewerSessionId')
  if(descendantsOnly&&viewer===undefined)throw new Error('A model-facing viewer is required')
  const limit=input.limit??16,offset=input.offset??0
  if(!Number.isSafeInteger(limit)||limit<1||limit>64||!Number.isSafeInteger(offset)||offset<0)throw new Error('Invalid runtime pagination')
  if(input.sessionIds!==undefined&&(!Array.isArray(input.sessionIds)||!input.sessionIds.length||input.sessionIds.length>64||input.sessionIds.some((s:any)=>typeof s!=='string'||s.length>256)))throw new Error('Invalid sessionIds')
  // Missing viewer is only used by authenticated human Connection RPC, never model tools.
  if(viewer===undefined){
   const ids:string[]=input.sessionIds?[...new Set(input.sessionIds as string[])]:ctx.sessions.list().map((s:any)=>s.id)
   const sessions=[]
   for(const id of ids.slice(offset,offset+limit)){
    signal?.throwIfAborted()
    let observed:any
    try{observed=await ctx.sessionQuery.observeSession(id,{projectionMode:'none',signal});sessions.push(foldRuntime(id,observed.events.slice(observed.inheritedEventCount??0)))}
    catch(error){signal?.throwIfAborted();sessions.push({sessionId:id,actualState:'unavailable',history:[],historyCount:0,historyTruncated:false})}
    finally{observed?.[Symbol.dispose]()}
   }
   return {version:1,sessions,offset,...(offset+limit<ids.length?{nextOffset:offset+limit}:{}),truncated:offset+limit<ids.length,revision:String(Date.now())}
  }
  descendantsOnly=true
  signal?.throwIfAborted();const snapshot=await host.snapshot(viewer);signal?.throwIfAborted()
  const nodes=snapshot.nodes
  const permitted=(id:string)=>{
   if(!nodes[id])return false
   if(!descendantsOnly)return true
   const visited=new Set<string>();let cursor=id
   while(cursor&&!visited.has(cursor)){if(cursor===viewer)return true;visited.add(cursor);cursor=nodes[cursor]?.parentId}
   return false
  }
  const ids=input.sessionIds?[...new Set(input.sessionIds as string[])]:Object.keys(nodes).filter(permitted)
  if(ids.some(id=>!permitted(id)))throw new Error('Runtime target is outside authorized true tree')
  const selected=ids.slice(offset,offset+limit)
  const sessions=selected.map(id=>nodes[id].runtime??{sessionId:id,actualState:'unavailable',history:[],historyCount:0,historyTruncated:false})
  return {version:1,sessions,offset,...(offset+limit<ids.length?{nextOffset:offset+limit}:{}),truncated:offset+limit<ids.length,revision:String(snapshot.revision??Date.now())}
 }
}
export function registerApi(ctx:any,settings:any,readRuntime:any){
 ctx.inject(['connection'],(scope:any)=>{
  const connection=scope.get('connection')
  const routes:Record<string,(p:any,s:AbortSignal)=>any>={
   'agentTeams.runtime.read':readRuntime,
   'agentTeams.experts.read':()=>settings.read(),
   'agentTeams.experts.save':p=>settings.save(p),
   'agentTeams.experts.applyTemplate':p=>settings.applyTemplate(p),
  }
  // VSP owns its alias when independently installed. Do not register a competing fetch route.
  const vsp=ctx.get('configEditor')?.entries().some((e:any)=>e.options.name==='dsh-vsp-providers'||e.options.id==='vsp-providers')
  if(!vsp)routes['vsp-providers.routeVisibility']=async(p,s)=>{const page=await readRuntime({...p,viewerSessionId:p.viewerSessionId,limit:64},s);return {sessions:page.sessions.map(legacyRuntime)}}
  for(const [method,handle]of Object.entries(routes))scope.effect(()=>connection.fetch.register({path:`/api/${method}`,methods:['POST'],requestBody:'buffered',async fetch(request:Request){
   if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return new Response('Expected JSON',{status:415})
   let envelope:any
   try{const text=await request.text();if(text.length>65536)return new Response('Request too large',{status:413});envelope=object(JSON.parse(text))}catch{return new Response('Invalid JSON',{status:400})}
   if(envelope.type!=='client-request'||typeof envelope.rpcId!=='string'||envelope.rpcId.length>128||envelope.method!==method)return new Response('Invalid request envelope',{status:400})
   let result:any
   try{result={ok:true,value:await handle(object(envelope.payload),request.signal)}}catch(error){result={ok:false,error:{code:'agent-teams-operation-failed',message:error instanceof Error?error.message:'Operation failed',details:{}}}}
   return Response.json({type:'server-response',rpcId:envelope.rpcId,result},{headers:{'cache-control':'no-store'}})
  }}),`AgentTeams: ${method}`)
 })
}
