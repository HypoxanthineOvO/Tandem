/** Install and exercise a tgz against a read-only Core and a caller-created mktemp DSH_HOME. */
import {spawn} from 'node:child_process'
import {readFile,writeFile,mkdir} from 'node:fs/promises'
import {resolve,join,basename} from 'node:path'
import {once} from 'node:events'
import {createServer} from 'node:net'
const [coreArg,tgzArg,homeArg]=process.argv.slice(2)
if(!coreArg||!tgzArg||!homeArg)throw new Error('Usage: node scripts/smoke.mjs CORE TGZ MKTEMP_HOME')
const core=resolve(coreArg),tgz=resolve(tgzArg),home=resolve(homeArg),cli=join(core,'apps/cli/lib/bin.js'),env={...process.env,DSH_HOME:home}
if(!basename(home).startsWith('tandem-agentteams-final-'))throw new Error('Expected an isolated mktemp directory')
const artifacts=resolve('artifacts');await mkdir(artifacts,{recursive:true})
async function run(name,args){
  const child=spawn(process.execPath,[cli,...args],{env,stdio:['ignore','pipe','pipe']})
  let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d)
  const [code]=await once(child,'exit');await writeFile(join(artifacts,name+'.log'),output)
  if(code!==0)throw new Error(`${name} exited ${code}`)
  console.log(`${name}: exit 0`);return output
}
await run('install-final',['plugin','--profile','web','add','--save-exact',tgz])
const composition=await run('dump-config-final',['web','--dump-config'])
if(!composition.includes('@tandem-dsh/agent-teams')||/did not activate|failed to import|skipping profile bundle/.test(composition))throw new Error('Bundle did not load cleanly in composition')
let port
for(let candidate=3190;candidate<=3193;candidate++){
  const server=createServer()
  try{await new Promise((ok,no)=>{server.once('error',no);server.listen(candidate,'127.0.0.1',ok)});port=candidate;break}
  catch{ /* Try only the four allocated temporary ports. */ }
  finally{if(server.listening)await new Promise(ok=>server.close(ok))}
}
if(!port)throw new Error('No free allocated smoke port')
const web=spawn(process.execPath,[cli,'web','--port',String(port),'--no-open'],{env,stdio:['ignore','pipe','pipe']})
let logs='';web.stdout.on('data',d=>logs+=d);web.stderr.on('data',d=>logs+=d)
try{
  const launch=await new Promise((ok,no)=>{
    const timeout=setTimeout(()=>{cleanup();no(new Error('Web startup timeout'))},30000)
    const check=()=>{const m=/http:\/\/127\.0\.0\.1:\d+\/\?\S+/.exec(logs);if(m){cleanup();ok(m[0])}}
    const closed=code=>{cleanup();no(new Error(`Web exited before ready: ${code}`))}
    const cleanup=()=>{clearTimeout(timeout);web.stdout.off('data',check);web.stderr.off('data',check);web.off('exit',closed)}
    web.stdout.on('data',check);web.stderr.on('data',check);web.on('exit',closed);check()
  })
  const login=await fetch(launch,{redirect:'manual'}),browserSession=login.headers.get('set-cookie')?.split(';')[0]
  if(!browserSession)throw new Error('Browser authentication session not issued')
  const base=`http://127.0.0.1:${port}`
  const request=(path,options={})=>{
    const headers=new Headers(options.headers)
    headers.set('Cookie',browserSession);headers.set('Origin',base)
    return fetch(new URL(path,base),{...options,headers})
  }
  const rpc=async(method,payload={})=>{
    const response=await request('/api/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'smoke-'+method,method,payload})})
    if(response.status!==200)throw new Error(`${method} HTTP ${response.status}`)
    const reply=await response.json();if(!reply.result?.ok)throw new Error(`${method}: ${JSON.stringify(reply.result?.error)}`)
    return reply.result.value
  }
  const runtime=await rpc('agentTeams.runtime.read',{limit:64})
  if(runtime.version!==1||!Array.isArray(runtime.sessions))throw new Error('RuntimePage invalid')
  const experts=await rpc('agentTeams.experts.read')
  if(experts.routing?.version!==3||Object.keys(experts.routing.roles).length!==9)throw new Error('Expert settings invalid')
  // Save the unchanged all-inherit draft through the real ConfigEditor and Settings.
  const saved=await rpc('agentTeams.experts.save',experts)
  if(!saved.consistent||saved.routing.version!==3)throw new Error('Expert save readback failed')
  await rpc('collab.config');await rpc('agentTeams.collaboration.config')
  const alias=await rpc('vsp-providers.routeVisibility',{sessionIds:['missing-smoke-session']})
  if(!Array.isArray(alias.sessions))throw new Error('Legacy alias unavailable')
  const anonymous=await fetch(base+'/api/agentTeams.runtime.read',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
  if(anonymous.status===200)throw new Error('Unauthenticated RPC was accepted')
  const page=await request('/'),html=(await page.text()).replaceAll('\\u0026','&').replaceAll('&amp;','&')
  const urls=[...html.matchAll(/(?:plugins\/[^"'\s<>]*agent-teams[^"'\s<>]*)/g)].map(m=>m[0].replaceAll('\\/','/'))
  let bytes=0
  for(const url of urls){const response=await request('/'+url);if(response.status!==200)continue;const text=await response.text();if(text.includes('id:"@tandem-dsh/agent-teams"')||text.includes('id: "@tandem-dsh/agent-teams"')){bytes=Buffer.byteLength(text);break}}
  if(!bytes)throw new Error('Advertised client bundle could not be retrieved')
  if(/did not activate|failed to import|ValidationError/.test(logs))throw new Error('Host reported plugin activation errors')
  const result={port,runtime:{version:runtime.version,sessions:runtime.sessions.length},experts:{version:saved.routing.version,roles:9,consistent:saved.consistent},authenticatedRpc:true,anonymousStatus:anonymous.status,legacyAlias:true,clientBundleBytes:bytes,hostActivationErrors:0}
  await writeFile(join(artifacts,'smoke-result.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result))
}finally{
  if(web.exitCode===null){web.kill('SIGTERM');await once(web,'exit')}
  await writeFile(join(artifacts,'web-final.log'),logs.replace(/([?&]token=)[A-Za-z0-9_-]+/g,'$1[redacted]'))
  console.log('temporary web process stopped')
}
