/** Authenticated, workspace-contained HTTP audio streaming. */
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, relative, isAbsolute, resolve, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { contentTypeForAudio, isAudioPath } from './audio-exts.ts'
export const ROUTE_PREFIX='/audio-preview'
export const META_PATH=`${ROUTE_PREFIX}/meta`
export const MEDIA_PATH=`${ROUTE_PREFIX}/media`
export interface WebServerRoute { kind:'prefix';path:string;handler:(req:IncomingMessage,res:ServerResponse)=>void|Promise<void> }
type Target={targetKey:unknown;displayPath:string}
type AudioSession={header?:{cwd?:string}}
interface WorkingDirectory {get(session:AudioSession):string|undefined}
type StoredHeader = { cwd?: string }
interface SessionPersistence {
 readonly identity: symbol
 stat(id: string): Promise<{ header: StoredHeader; revision: string; eventCount?: number; formatStatus?: string } | undefined>
}
interface SessionProjectionCache {
 exactSnapshot(header: StoredHeader, persistenceIdentity: symbol, revision: string, keys: readonly ['workingDirectory']): {
  asOfSeq: number; values: { workingDirectory?: string | null }
 } | undefined
}
interface SessionQuery {observeSession(id:string,options:{projectionKeys:readonly ['workingDirectory'];retainCache:false}):Promise<{header:StoredHeader;revision?:string;projections?:{values:{workingDirectory?:string|null}};[Symbol.dispose]():void}>}
interface SessionCwdMemo {
 cut?: { id: string; identity: symbol; revision: string; cwd: string }
}
export interface AudioRouteContext {
 webServer?:{register(route:WebServerRoute):()=>void}
 connection?:{requestRejection(req:IncomingMessage):number|undefined}
 sessions?:{get(id:string):AudioSession|undefined}
 workingDirectory?:WorkingDirectory
 sessionQuery?:SessionQuery
 fs?:{resolve(path:string,opts?:{cwd?:string}):Promise<Target>;contains(parent:Target,child:Target):boolean;processPath(target:Target):string;stat(target:Target):Promise<{type:string}|undefined>}
 get?(key:string):unknown
}
export class AudioRouteError extends Error { constructor(readonly code:string,message:string,readonly status=400){super(message)} }
export function parseRange(raw:string|undefined,size:number):{start:number;end:number}|'unsatisfiable'|null {
 if(raw===undefined)return null
 const match=/^bytes=(\d*)-(\d*)$/i.exec(raw.trim());if(!match||(!match[1]&&!match[2]))return null
 const a=match[1]!,b=match[2]!
 if(!a){const n=Number(b);if(!Number.isSafeInteger(n)||n<=0)return null;return size===0?'unsatisfiable':{start:Math.max(0,size-n),end:size-1}}
 const start=Number(a),end=b?Number(b):size-1
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end))return null
 if(start>=size||end<start)return 'unsatisfiable'
 return {start,end:Math.min(end,size-1)}
}
function contained(root:string,path:string):boolean{const rel=relative(root,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`))}
function param(url:URL,key:string):string {const value=url.searchParams.get(key);if(!value||value.length>8192||value.includes('\0'))throw new AudioRouteError('bad-request','Invalid request');return value}
/** Resolve the committed workspace at the current Session cut. */
export async function sessionCwdOf(ctx:AudioRouteContext,sessionId:string,memo?:SessionCwdMemo):Promise<string>{
 const session=ctx.sessions?.get(sessionId)
 const workingDirectory=ctx.workingDirectory??ctx.get?.('workingDirectory') as WorkingDirectory|undefined
 if(session){
  const cwd=workingDirectory?.get(session)??session.header?.cwd
  if(typeof cwd==='string'&&cwd!==''&&isAbsolute(cwd))return cwd
 }
 const query=ctx.sessionQuery??ctx.get?.('sessionQuery') as SessionQuery|undefined
 if(query){
  const persistenceOf = () => ctx.get?.('sessionPersistence') as SessionPersistence | undefined
  const persistence = persistenceOf()
  const stored = await persistence?.stat(sessionId)
  const attached = ctx.sessions?.get(sessionId)
  const identity = persistenceOf()?.identity === persistence?.identity ? persistence?.identity : undefined
  const cut = memo?.cut
  if (attached) {
   const cwd = workingDirectory?.get(attached) ?? attached.header?.cwd
   if (typeof cwd === 'string' && isAbsolute(cwd)) return cwd
  } else if (stored !== undefined && identity !== undefined) {
   if (cut?.id === sessionId && cut.identity === identity && cut.revision === stored.revision) return cut.cwd
   if (stored.eventCount !== undefined && stored.formatStatus !== 'migration-required') {
    const cache = ctx.get?.('sessionProjectionCache') as SessionProjectionCache | undefined
    const cached = cache?.exactSnapshot?.(stored.header, identity, stored.revision, ['workingDirectory'])
    const cwd = stored.eventCount === 0 ? stored.header.cwd
     : cached?.asOfSeq === stored.eventCount - 1 ? cached.values.workingDirectory ?? stored.header.cwd : undefined
    if (typeof cwd === 'string' && isAbsolute(cwd)) return cwd
   }
  }
  const observation=await query.observeSession(sessionId,{projectionKeys:['workingDirectory'],retainCache:false})
  try{
   const cwd=observation.projections?.values.workingDirectory??observation.header.cwd
   if (typeof cwd === 'string' && isAbsolute(cwd)) {
    if (memo && identity !== undefined && persistenceOf()?.identity === identity && stored !== undefined && stored.revision === observation.revision) {
     memo.cut = { id: sessionId, identity, revision: stored.revision, cwd }
    }
    return cwd
   }
  }finally{observation[Symbol.dispose]()}
 }
 throw new AudioRouteError('forbidden','Audio preview requires an existing workspace session',403)
}
async function locate(url:URL,ctx:AudioRouteContext,memo?:SessionCwdMemo){
 const sessionId=param(url,'sessionId'),raw=param(url,'path')
 const cwd=await sessionCwdOf(ctx,sessionId,memo)
 if(!ctx.fs)throw new AudioRouteError('forbidden','Audio preview requires a local workspace filesystem',403)
 const root=await ctx.fs.resolve(cwd),target=await ctx.fs.resolve(raw,{cwd})
 if(!ctx.fs.contains(root,target))throw new AudioRouteError('forbidden','File is outside the session workspace',403)
 if((await ctx.fs.stat(target))?.type!=='file')throw new AudioRouteError('not-found','Audio file unavailable',404)
 const rootPath=await realpath(ctx.fs.processPath(root)),path=await realpath(ctx.fs.processPath(target))
 if(!contained(rootPath,path))throw new AudioRouteError('forbidden','File is outside the session workspace',403)
 if(!isAudioPath(path))throw new AudioRouteError('unsupported-media','This route serves audio files only',415)
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try {
  const info=await file.stat()
  // Linux fd canonicalization also catches a swapped parent symlink before opening.
  if(process.platform==='linux'&&!contained(rootPath,await realpath(`/proc/self/fd/${file.fd}`)))throw new AudioRouteError('forbidden','File is outside the session workspace',403)
  if(!info.isFile())throw new AudioRouteError('not-found','Audio file unavailable',404)
  return {file,info,path,name:basename(path),mime:contentTypeForAudio(path)}
 }catch(error){await file.close();throw error}
}
function error(res:ServerResponse,status:number,code:string,message:string,head=false){
 if(res.headersSent){res.destroy();return}
 const body=JSON.stringify({ok:false,error:{code,message}});res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-length':Buffer.byteLength(body)});res.end(head?undefined:body)
}
export async function handleAudioRequest(req:IncomingMessage,res:ServerResponse,ctx:AudioRouteContext,memo?:SessionCwdMemo):Promise<void>{
 const rejection=ctx.connection?.requestRejection(req)
 if(!ctx.connection||rejection!==undefined){res.writeHead(rejection??403).end();return}
 if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405,{allow:'GET, HEAD'}).end();return}
 let opened:Awaited<ReturnType<typeof locate>>|undefined
 try {
  const url=new URL(req.url??'/', 'http://dsh.internal')
  if(url.pathname!==META_PATH&&url.pathname!==MEDIA_PATH){error(res,404,'not-found','Unknown route',req.method==='HEAD');return}
  opened=await locate(url,ctx,memo)
  if(req.aborted||res.destroyed)return
  const {file,info,path,name,mime}=opened
  if(url.pathname===META_PATH){const body=JSON.stringify({ok:true,value:{path,name,size:info.size,mime}});res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','content-length':Buffer.byteLength(body)}).end(req.method==='HEAD'?undefined:body);return}
  const etag=`"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
  const modified=info.mtime.toUTCString()
  const rawIfRange=req.headers['if-range'];const ifRange=typeof rawIfRange==='string'?rawIfRange:undefined;const fresh=!ifRange||ifRange===etag||(!ifRange.startsWith('W/')&&Date.parse(ifRange)>=Math.floor(info.mtimeMs/1000)*1000)
  const range=req.method==='HEAD'||!fresh?null:parseRange(req.headers.range,info.size)
  const headers:Record<string,string>={'content-type':mime,'accept-ranges':'bytes','cache-control':'private, no-store','x-content-type-options':'nosniff',etag,'last-modified':modified}
  if(url.searchParams.get('download')==='1')headers['content-disposition']=`attachment; filename*=UTF-8''${encodeURIComponent(name)}`
  if(range==='unsatisfiable'){res.writeHead(416,{...headers,'content-range':`bytes */${info.size}`,'content-length':'0'}).end();return}
  const start=range?.start??0,end=range?.end??info.size-1
  headers['content-length']=String(range?end-start+1:info.size)
  if(range)headers['content-range']=`bytes ${start}-${end}/${info.size}`
  res.writeHead(range?206:200,headers)
  if(req.method==='HEAD'||info.size===0){res.end();return}
  const stream=file.createReadStream({start,end,autoClose:true});opened=undefined
  const abort=()=>stream.destroy();req.once('aborted',abort);res.once('close',abort)
  stream.once('close',()=>{req.off('aborted',abort);res.off('close',abort)})
  stream.once('error',()=>res.destroy());stream.pipe(res)
 }catch(cause){if(cause instanceof AudioRouteError)error(res,cause.status,cause.code,cause.message,req.method==='HEAD');else error(res,404,'unavailable','Audio file unavailable',req.method==='HEAD')}
 finally{await opened?.file.close()}
}
export function registerAudioRoutes(ctx:AudioRouteContext):()=>void{
 const memo: SessionCwdMemo = {}
 return ctx.webServer?.register({kind:'prefix',path:ROUTE_PREFIX,handler:(req,res)=>handleAudioRequest(req,res,ctx,memo)})??(()=>{})
}
