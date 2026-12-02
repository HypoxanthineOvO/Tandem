import { describe,it,expect,beforeAll,afterAll } from 'vitest'
import { createServer,type Server } from 'node:http'
import { mkdtemp,writeFile,symlink,rm,realpath,stat,open,readdir,readlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,resolve,relative,isAbsolute } from 'node:path'
import { handleAudioRequest,type AudioRouteContext,parseRange,sessionCwdOf } from '../src/audio-route.ts'
let dir:string,outside:string,server:Server,base:string
const fs={resolve:async(p:string,o?:{cwd?:string})=>({targetKey:await realpath(resolve(o?.cwd??dir,p)),displayPath:p}),contains:(r:any,t:any)=>{const p=relative(r.targetKey,t.targetKey);return p===''||(!p.startsWith('..')&&!isAbsolute(p))},processPath:(t:any)=>t.targetKey,stat:async(t:any)=>({type:(await stat(t.targetKey)).isFile()?'file':'directory'})}
const ctx:AudioRouteContext={connection:{requestRejection:r=>r.headers.cookie==='native=valid'?undefined:401},sessions:{get:id=>id==='real'?{header:{cwd:dir}}:undefined},fs}
const url=(path='sample.wav',extra='')=>`${base}/audio-preview/media?sessionId=real&path=${encodeURIComponent(path)}${extra}`
const get=(u:string,headers:Record<string,string>={},method='GET')=>fetch(u,{headers:{cookie:'native=valid',...headers},method})
beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),'audio-workspace-'));outside=await mkdtemp(join(tmpdir(),'audio-outside-'));await writeFile(join(dir,'sample.wav'),'0123456789');await writeFile(join(outside,'secret.wav'),'secret');await symlink(join(outside,'secret.wav'),join(dir,'escape.wav'));server=createServer((req,res)=>void handleAudioRequest(req,res,ctx));await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${(server.address() as any).port}`})
afterAll(async()=>{await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});await rm(outside,{recursive:true,force:true})})
describe('authenticated session audio route',()=>{
it('rejects anonymous requests even with forged host',async()=>expect((await fetch(url(),{headers:{host:'localhost'}})).status).toBe(401))
it('fails closed with no connection service',async()=>{const s=createServer((q,r)=>void handleAudioRequest(q,r,{...ctx,connection:undefined}));await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));expect((await fetch(`http://127.0.0.1:${(s.address() as any).port}/audio-preview/media`)).status).toBe(403);s.close()})
it('streams full media',async()=>{const r=await get(url());expect(r.status).toBe(200);expect(await r.text()).toBe('0123456789');expect(r.headers.get('content-type')).toBe('audio/wav')})
it('supports byte/suffix ranges',async()=>{let r=await get(url(),{range:'bytes=2-5'});expect(r.status).toBe(206);expect(await r.text()).toBe('2345');r=await get(url(),{range:'bytes=-3'});expect(await r.text()).toBe('789')})
it('reports unsatisfiable ranges',async()=>{const r=await get(url(),{range:'bytes=100-'});expect(r.status).toBe(416);expect(r.headers.get('content-range')).toBe('bytes */10')})
it('HEAD ignores Range and returns no body',async()=>{const r=await get(url(),{range:'bytes=2-5'},'HEAD');expect(r.status).toBe(200);expect(r.headers.get('content-length')).toBe('10');expect(await r.text()).toBe('')})
it('If-Range rejects stale validator and accepts current validator',async()=>{const tag=(await get(url(),{},'HEAD')).headers.get('etag')!;let r=await get(url(),{range:'bytes=0-1','if-range':'"stale"'});expect(r.status).toBe(200);expect(await r.text()).toBe('0123456789');r=await get(url(),{range:'bytes=0-1','if-range':tag});expect(r.status).toBe(206);expect(await r.text()).toBe('01')})
it('requires real session and ignores client cwd',async()=>{const r=await get(url().replace('sessionId=real','sessionId=missing')+`&cwd=${encodeURIComponent(dir)}`);expect(r.status).toBe(403)})
it('rejects absolute outside file and symlink escape',async()=>{for(const p of [join(outside,'secret.wav'),'../'+outside.split('/').at(-1)+'/secret.wav','escape.wav'])expect((await get(url(p))).status).toBe(403)})
it('does not leak paths on missing files',async()=>{const r=await get(url('missing.wav'));expect(r.status).toBe(404);expect(await r.text()).not.toContain(dir)})
it('serves sparse 1 GiB file range without full allocation and survives client abort',async()=>{const handle=await open(join(dir,'large.wav'),'w');await handle.truncate(1024*1024*1024);await handle.close();const r=await get(url('large.wav'),{range:'bytes=1000000000-1000000003'});expect(r.status).toBe(206);expect((await r.arrayBuffer()).byteLength).toBe(4);const controller=new AbortController();const full=await fetch(url('large.wav'),{headers:{cookie:'native=valid'},signal:controller.signal});await full.body!.getReader().read();controller.abort();await new Promise(resolve=>setTimeout(resolve,30));expect(await (await get(url())).text()).toBe('0123456789')})
it('supports encoded attachment filename',async()=>expect((await get(url('sample.wav','&download=1'))).headers.get('content-disposition')).toContain('attachment'))
it('does not accept malformed numeric ranges',()=>{expect(parseRange('bytes=1e1-20',100)).toBeNull();expect(parseRange('bytes=1-2,4-5',100)).toBeNull()})
})

describe('committed session directory resolver',()=>{
 it('prefers live committed directory over original header',async()=>{const session={header:{cwd:'/original'}};expect(await sessionCwdOf({sessions:{get:()=>session},workingDirectory:{get:actual=>actual===session?'/committed':undefined}},'id')).toBe('/committed')})
 it('reads cold projection and always disposes observation',async()=>{let disposed=false;const cwd=await sessionCwdOf({sessionQuery:{observeSession:async(_id,options)=>{expect(options).toEqual({projectionKeys:['workingDirectory'],retainCache:false});return {header:{cwd:'/original'},projections:{values:{workingDirectory:'/cold-current'}},[Symbol.dispose](){disposed=true}}}}},'cold');expect(cwd).toBe('/cold-current');expect(disposed).toBe(true)})
 it('uses observed header only if no committed projection',async()=>{expect(await sessionCwdOf({sessionQuery:{observeSession:async()=>({header:{cwd:'/observed'},[Symbol.dispose](){}})}},'cold')).toBe('/observed')})
 it('disposes invalid observation and never adopts default directory',async()=>{let disposed=false;await expect(sessionCwdOf({get:key=>key==='workingDirectory'?{defaultDirectory:'/unsafe-default'}:undefined,sessionQuery:{observeSession:async()=>({header:{},[Symbol.dispose](){disposed=true}})}},'cold')).rejects.toThrow();expect(disposed).toBe(true)})
 it('observes a same-length replacement after a revision-matched checkpoint',async()=>{
  const identity=Symbol('persistence')
  const header={cwd:dir}
  let revision='original', observations=0
  const persistence={identity,stat:async()=>({header,eventCount:3,revision})}
  const legacy={asOfSeq:2,values:{workingDirectory:dir}}
  const cache={cachedSnapshot:()=>legacy,exactSnapshot:(_header:typeof header,source:symbol,requested:string)=>
   source===identity&&requested==='original'?legacy:undefined}
  const detached:AudioRouteContext={
   get:key=>key==='sessionPersistence'?persistence:key==='sessionProjectionCache'?cache:undefined,
   sessionQuery:{observeSession:async()=>{
    observations++
    return {header,revision,projections:{values:{workingDirectory:outside}},[Symbol.dispose](){}}
   }},
  }
  expect(await sessionCwdOf(detached,'cold')).toBe(dir)
  expect(observations).toBe(0)
  revision='replacement'
  expect(await sessionCwdOf(detached,'cold')).toBe(outside)
  expect(observations).toBe(1)
 })
 it('reuses the exact cold cwd until the persisted revision changes',async()=>{
  const identity=Symbol('persistence')
  let revision='one', cwd=dir, reads=0, releases=0
  const persistence={identity,stat:async()=>({header:{cwd:dir},revision})}
  const detached:AudioRouteContext={
   get:key=>key==='sessionPersistence'?persistence:undefined,
   sessionQuery:{observeSession:async()=>{
    reads++
    return {header:{cwd:dir},revision,projections:{values:{workingDirectory:cwd}},[Symbol.dispose](){releases++}}
   }},
  }
  const memo={}
  expect(await sessionCwdOf(detached,'cold',memo)).toBe(dir)
  expect(await sessionCwdOf(detached,'cold',memo)).toBe(dir)
  expect(reads).toBe(1)
  revision='two'
  cwd=outside
  expect(await sessionCwdOf(detached,'cold',memo)).toBe(outside)
  expect(reads).toBe(2)
  expect(releases).toBe(2)
 })
})

describe('cancellation during asynchronous file location',()=>{
 it('closes a file opened after the response already disconnected',async()=>{
  if(process.platform!=='linux')return
  const abandoned=join(dir,'abandoned.wav');await writeFile(abandoned,'audio')
  let release!:()=>void;let entered!:()=>void
  const enteredPromise=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r)
  let first=true
  const delayed={...ctx,fs:{...fs,resolve:async(p:string,o?:{cwd?:string})=>{if(first){first=false;entered();await gate}return fs.resolve(p,o)}}}
  const s=createServer((q,r)=>void handleAudioRequest(q,r,delayed));await new Promise<void>(r=>s.listen(0,'127.0.0.1',r))
  const controller=new AbortController()
  const pending=fetch(`http://127.0.0.1:${(s.address() as any).port}/audio-preview/media?sessionId=real&path=abandoned.wav`,{headers:{cookie:'native=valid'},signal:controller.signal}).catch(()=>undefined)
  await enteredPromise;controller.abort();await pending;await new Promise(r=>setTimeout(r,30));release();await new Promise(r=>setTimeout(r,100))
  const names=await readdir('/proc/self/fd');const paths=await Promise.all(names.map(name=>readlink('/proc/self/fd/'+name).catch(()=>'')))
  expect(paths).not.toContain(abandoned)
  await new Promise<void>(r=>s.close(()=>r()))
 })
})
