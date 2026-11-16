/** Source/pool CAS with persisted/live readback and fail-closed recovery. */
import { createHash } from 'node:crypto'
import { importRouting, catalog, template, deriveNativePool, validateRoutingEdit } from './routing.ts'
import { object } from './util.ts'
export const valueOf=(v:any)=>v&&typeof v.get==='function'?v.get():v
export const revision=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
export function createSettings(ctx:any,config:any){
  let saving=false, inconsistent=false
  const routing=()=>importRouting(valueOf(config.expertRouting))
  const pool=()=>{
    const row=ctx.get('settings')?.describe().find((r:any)=>r.ns==='subagent-model-selection-settings')
    if(!row)throw new Error('Native model-pool Settings unavailable')
    return row
  }
  const source=()=>{
    const entry=ctx.get('configEditor')?.entries().find((e:any)=>e.options.id==='agent-teams')
    if(!entry)throw new Error('AgentTeams config entry unavailable')
    return entry
  }
  function assertPersisted(state:any,side:'both'|'source'|'pool'='both'){
    const editor=ctx.get('configEditor')
    if(typeof editor?.configuration!=='function')throw new Error('Persisted configuration readback unavailable')
    const rows=editor.configuration()
    const raw=(id:string)=>{
      const row=rows.find((r:any)=>r.entry.options.id===id)
      if(!row)throw new Error('Persisted namespace unavailable')
      return {...row.inherited,...row.override}
    }
    const stored=raw('agent-teams'),native=raw('subagent-model-selection-settings')
    if(side!=='pool'&&revision(importRouting(stored.expertRouting))!==revision(state.routing))throw new Error('Expert source persistence differs from live settings')
    if(side!=='source'&&(revision(native.allowedModels??[])!==revision(state.desiredPool)||(native.enabled===true)!==state.enabled))throw new Error('Native pool persistence differs from live settings')
  }
  function persistedSource(){
    const rows=ctx.get('configEditor')?.configuration?.()
    const row=rows?.find((r:any)=>r.entry.options.id==='agent-teams')
    if(!row)throw new Error('Persisted expert source unavailable')
    return importRouting({...row.inherited,...row.override}.expertRouting)
  }
  async function snapshot(){
    const p=pool(),current=routing(),stored=persistedSource()
    // The opaque CAS token binds both values when repair starts from split disk/live state.
    return {routing:current,sourceRevision:revision({live:current,stored}),sourceDiskRevision:revision(stored),poolRevision:p.revision,desiredPool:(object(p.value).allowedModels??[]) as any[],enabled:object(p.value).enabled===true,catalog:await catalog(ctx.llm),templates:['deepseek-only','claude-deepseek','mixed'],consistent:!inconsistent}
  }
  async function read(){
    const state=await snapshot()
    if(inconsistent&&!saving){
      try{assertPersisted(state);if(!validateRoutingEdit({routing:state.routing,desiredPool:state.desiredPool,sourceRevision:state.sourceRevision,poolRevision:state.poolRevision}).length)inconsistent=false}
      catch{ /* Keep delegation stopped until live and persisted settings can be confirmed. */ }
    }
    return {...state,consistent:!inconsistent}
  }
  async function save(input:any){
    if(saving)throw new Error('Routing save is busy; delegation is stopped until it finishes.')
    const repairing=inconsistent
    saving=true
    let sourceAttempted=false,poolAttempted=false,before:any,desired:any,entry:any
    const editor=ctx.get('configEditor'),settings=ctx.get('settings')
    try{
      entry=source();before=await snapshot()
      if(input.sourceRevision!==before.sourceRevision||input.poolRevision!==before.poolRevision)throw new Error('Routing revision conflict; refresh before saving')
      const next=importRouting(input.routing),desiredPool=input.desiredPool
      const issues=validateRoutingEdit({routing:next,desiredPool,sourceRevision:before.sourceRevision,poolRevision:before.poolRevision})
      if(issues.length)throw new Error(JSON.stringify(issues))
      const models=await catalog(ctx.llm)
      for(const role of Object.values(next.roles))if(role.kind==='exact'){
        const model=models.find(m=>m.provider===role.primary.provider&&m.model===role.primary.model)
        if(!model||role.primary.effort&&!model.efforts?.includes(role.primary.effort))throw new Error('Unregistered primary or unsupported effort')
      }
      for(const route of [...desiredPool,...deriveNativePool(next).allowedModels])if(!models.some(m=>m.provider===route.provider&&m.model===route.model))throw new Error('Unregistered pool model')
      desired={routing:next,allowedModels:desiredPool,enabled:desiredPool.length>0?input.enabled!==false:false}
      if(deriveNativePool(next).enabled&&!desired.enabled)throw new Error('Explicit role routes require enabled native selection')
      if(!repairing){try{assertPersisted(before)}catch(error){inconsistent=true;throw error}}
      sourceAttempted=true
      await editor.edit(entry,(current:any,inherited:any)=>{
        const stored=importRouting(current.expertRouting??inherited.expertRouting)
        // ConfigEditor invokes this under its write lock after reconciling the current disk document.
        if(revision(stored)!==before.sourceDiskRevision)throw new Error('Expert source CAS conflict; refresh and confirm the latest draft')
        if(!repairing&&revision(routing())!==revision(before.routing))throw new Error('Expert runtime CAS conflict')
        return {...current,expertRouting:next}
      })
      const sourceReadback=await snapshot();assertPersisted(sourceReadback,'source')
      if(revision(sourceReadback.routing)!==revision(next))throw new Error('Expert source readback mismatch')
      poolAttempted=true
      await settings.mutate('subagent-model-selection-settings',[{op:'set',path:['enabled'],value:desired.enabled},{op:'set',path:['allowedModels'],value:desired.allowedModels}],before.poolRevision)
      const after=await snapshot();assertPersisted(after)
      if(revision(after.routing)!==revision(next)||revision(after.desiredPool)!==revision(desired.allowedModels)||after.enabled!==desired.enabled)throw new Error('Routing readback mismatch')
      inconsistent=false
      return {...after,consistent:true}
    }catch(error){
      if(repairing){inconsistent=true;throw new Error('Routing repair failed: '+(error instanceof Error?error.message:'source/pool persistence remains unknown'))}
      if(before&&desired&&(sourceAttempted||poolAttempted)){
        try{
          // Rejected writes may have committed. First compare both persisted and live surfaces.
          const current=await snapshot();assertPersisted(current)
          const sourceChanged=revision(current.routing)!==revision(before.routing)
          const poolChanged=revision(current.desiredPool)!==revision(before.desiredPool)||current.enabled!==before.enabled
          if(poolChanged){
            if(revision(current.desiredPool)!==revision(desired.allowedModels)||current.enabled!==desired.enabled)throw new Error('Pool changed during rollback')
            await settings.mutate('subagent-model-selection-settings',[{op:'set',path:['enabled'],value:before.enabled},{op:'set',path:['allowedModels'],value:before.desiredPool}],current.poolRevision)
          }
          if(sourceChanged)await editor.edit(entry,(raw:any)=>{
            if(revision(routing())!==revision(desired.routing))throw new Error('Source changed during rollback')
            return {...raw,expertRouting:before.routing}
          })
          const back=await snapshot();assertPersisted(back)
          if(revision(back.routing)!==revision(before.routing)||revision(back.desiredPool)!==revision(before.desiredPool)||back.enabled!==before.enabled)throw new Error('Rollback readback mismatch')
        }catch{inconsistent=true}
      }
      throw error
    }finally{saving=false}
  }
  return {routing,read,save,ready:()=>!saving&&!inconsistent,async applyTemplate(input:any){
    const before=await read(),next=template(String(input.id),before.catalog),desiredPool=[...before.desiredPool]
    for(const route of deriveNativePool(next).allowedModels)if(!desiredPool.some(a=>a.provider===route.provider&&a.model===route.model))desiredPool.push(route)
    const saved=await save({...before,...input,routing:next,desiredPool,enabled:desiredPool.length>0})
     const unmatchedRoles=Object.entries(next.roles).filter(([,entry])=>entry.kind==='inherit-parent').map(([role])=>role)
     return {...saved,templateStatus:{id:String(input.id),unmatchedRoles,...(unmatchedRoles.length?{message:`Unmatched; keeping parent inheritance: ${unmatchedRoles.join(', ')}`}:{})}}
  }}
}
