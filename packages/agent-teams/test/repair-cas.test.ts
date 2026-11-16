import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createSettings} from '../src/settings.ts'
import {inheritedRouting} from '../src/routing.ts'
const a={provider:'fixture',model:'a'},b={provider:'fixture',model:'b'}
test('repair retains the user-confirmed native pool CAS and never overwrites a concurrent revocation',async()=>{
  let live=inheritedRouting(),stored=live,revision=1,failSource=true,concurrentRevocation=false
  const native={enabled:true,allowedModels:[a,b]}
  const config={expertRouting:{get:()=>live}}
  const editor={
    entries:()=>[{options:{id:'agent-teams'}}],
    configuration:()=>[
      {entry:{options:{id:'agent-teams'}},inherited:{expertRouting:stored},override:{}},
      {entry:{options:{id:'subagent-model-selection-settings'}},inherited:native,override:{}},
    ],
    edit:async(_entry:any,change:any)=>{
      if(concurrentRevocation){native.allowedModels=[a];revision++;concurrentRevocation=false}
      stored=change({expertRouting:failSource?live:stored},{}).expertRouting
      if(failSource)throw new Error('disk committed, reconcile and rollback failed')
      live=stored
    },
  }
  const settings={
    describe:()=>[{ns:'subagent-model-selection-settings',revision,value:native}],
    mutate:async(_ns:any,ops:any,expected:number)=>{
      if(expected!==revision)throw new Error('native pool CAS conflict')
      for(const op of ops)(native as any)[op.path[0]]=op.value
      revision++
    },
  }
  const ctx:any={llm:{listProviders:()=>[{id:'fixture'}],listModels:async()=>[{id:'a'},{id:'b'}]},get:(key:string)=>key==='configEditor'?editor:key==='settings'?settings:undefined}
  const controller=createSettings(ctx,config),before=await controller.read(),desired=inheritedRouting()
  desired.roles.executor={kind:'exact',primary:b,fallback:[],onUnavailable:'stop'}
  await assert.rejects(controller.save({...before,routing:desired}),/reconcile/)
  assert.equal(controller.ready(),false)
  failSource=false;concurrentRevocation=true
  const confirmed=await controller.read()
  await assert.rejects(controller.save({...confirmed,routing:desired}),/native pool CAS conflict/)
  assert.deepEqual(native.allowedModels,[a]);assert.equal(controller.ready(),false)
  const refreshed=await controller.read();assert.equal(refreshed.consistent,false)
  const repaired=await controller.save({...refreshed,routing:inheritedRouting()})
  assert.equal(repaired.consistent,true);assert.deepEqual(native.allowedModels,[a]);assert.equal(controller.ready(),true)
})
