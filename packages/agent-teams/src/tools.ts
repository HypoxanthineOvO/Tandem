/** Native delegation, task-local policy and model-facing runtime tools. */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ROLES, type Role } from './runtime.ts'
import { catalog, recommendation } from './routing.ts'
import { manual, expertGuide } from './manuals.ts'
import { object } from './util.ts'
import { events, record, policy, parseRoutes, parseRetry, validateHops, poolAtCreation, ensurePolicy } from './policy.ts'
import { valueOf } from './settings.ts'
import { position, permissionPosition } from './authority.ts'
import { sessionGuide, type PromptLocale } from './prompt-guides.ts'
export const delegationPreset=(role:string)=>role==='manager'?'manager':['reviewer','consultant'].includes(role)?'subagent-readonly':'subagent'
function delegatedRole(session:any):Role|undefined {
 const role=events(session).findLast((e:any)=>e.type==='plugin:agent-teams/policy-identity')?.data?.role
 return ROLES.includes(role)?role:undefined
}
export function registerTools(ctx:any,config:any,settings:any,gate:any,readRuntime:any){
 let registration:any
 const reservedRoles=new Map<string,string>()
 ctx.inject(['subagentDelegation'],(scope:any)=>{
  const service=scope.get('subagentDelegation'),policy=service.register({provider:'spawn',forkProvider:'fork',agentPreset:'subagent',allowedAgentPresets:['subagent','subagent-readonly','manager'],modelSelectionSettings:true,maxDepth:2},scope)
  registration={service,policy};scope.effect(()=>()=>{registration=undefined},'AgentTeams: detach native delegation')
 })
 const add=(name:string,parameters:any,execute:any,description:string)=>ctx.effect(()=>ctx.tools.register(defineTool({name,description,parameters,output:{schema:{type:'object',additionalProperties:true},render:(_a:any,v:any)=>[{type:'text',text:JSON.stringify(v)}]},isConcurrencySafe:()=>true,execute})),`AgentTeams: ${name}`)
 const routeSchema={type:'object',additionalProperties:false,properties:{provider:{type:'string',required:true},model:{type:'string',required:true}}}
 const retrySchema={type:'object',additionalProperties:false,properties:{mode:{type:'string',enum:['bounded','until-cancelled']},maxRetries:{type:'number'},maxElapsedMs:{type:'number'},baseDelayMs:{type:'number'},maxDelayMs:{type:'number'},multiplier:{type:'number'},fallbackOnTransient:{type:'boolean'}}}
 add('delegate',{task:{type:'string',required:true},role:{type:'string',enum:[...ROLES,'manager']},name:{type:'string'},files:{type:'array',items:{type:'string'}},model:routeSchema,effort:{type:'string'},inherit_context:{type:'boolean'},fallback:{type:'object',additionalProperties:false,properties:{allow:{type:'boolean',required:true},routes:{type:'array',items:routeSchema},allow_channel:{type:'boolean'}}},retry:retrySchema},async(args:any,exec:any)=>{
  if(!exec.agent||!registration||!settings.ready())throw new Error('Native delegation unavailable or routing save inconsistent')
  if(!args.task.trim()||args.name!==undefined&&!args.name.trim())throw new Error('Task and supplied name must be nonempty')
  const role=args.role??'executor', models=await catalog(ctx.llm), routing=settings.routing()
  const suggested=role==='manager'?undefined:recommendation(routing,role,models)
  const target=args.model??suggested
  if(args.model&&!models.some(m=>m.provider===target.provider&&m.model===target.model))throw new Error('Explicit model is not registered')
  const effort=args.effort??(args.model?undefined:suggested?.effort)
  if(effort!==undefined&&(!effort||!models.find(m=>m.provider===target?.provider&&m.model===target?.model)?.efforts?.includes(effort)))throw new Error('Unsupported explicit effort')
  await ensurePolicy(ctx,exec.agent.session,config.recovery?.retry)
  const inherited=policy(exec.agent.session,config.recovery?.retry)
  const entry=role==='manager'?undefined:routing.roles[role as Role]
  const taskPolicy:any={...inherited,...(entry&&!inherited.explicitRoutes?{routes:entry.fallback,explicitRoutes:false,allowFallback:entry.onUnavailable==='fallback'}:{})}
  if(inherited.userDenyFallback)taskPolicy.allowFallback=false
  if(args.fallback){taskPolicy.allowFallback=args.fallback.allow;taskPolicy.userDenyFallback=args.fallback.allow===false;if(args.fallback.routes!==undefined){taskPolicy.routes=parseRoutes(args.fallback.routes);taskPolicy.explicitRoutes=true}if(args.fallback.allow_channel!==undefined)taskPolicy.allowChannelFallback=args.fallback.allow_channel}
  if(args.retry)taskPolicy.retry=parseRetry(args.retry,inherited.retry)
  const pool=poolAtCreation(exec.agent.session)
  // The child owns the caller's immutable native creation pool, not today's Host settings.
  const pending={header:{origin:'subagent'},inheritedEventCount:0,snapshotEvents:()=>[{type:'plugin:agent-teams/policy-inherited',data:{pool}}]}
  if(taskPolicy.explicitRoutes)validateHops(pending,taskPolicy.routes,models,true)
  let prompt=role==='manager'?args.task:`[${role} handbook]\n${manual(role,config.roleManualDir)}\n\n${args.task}`
  if(args.files?.length)prompt=`Read first:\n${args.files.map((p:string)=>'- '+p).join('\n')}\n\n${prompt}`
  const active=registration,name=args.name??args.task.split('\n')[0].slice(0,40)
  const spec=await active.service.resolve(exec.agent,{prompt,label:name,agentPreset:delegationPreset(role),inheritContext:args.inherit_context??false,source:'service',delivery:'parent',...(target?{provider:target.provider,model:target.model}:{}),...(effort?{reasoningEffort:effort}:{})},active.policy,exec.signal)
  const result=await active.service.start(spec,exec.signal,{onChildReserved(id:string){reservedRoles.set(id,role);return ()=>{reservedRoles.delete(id)}},async beforeChildStart(child:any,signal:AbortSignal){signal.throwIfAborted();await record(ctx,child.session,'plugin:agent-teams/policy-inherited',{parentId:exec.agent.id,policy:inherited,pool});await record(ctx,child.session,'plugin:agent-teams/policy-settings',taskPolicy);if(entry?.kind==='exact'&&!suggested&&!args.model)await record(ctx,child.session,'plugin:agent-teams/route-inherited',{reason:'saved-primary-unregistered',configured:entry.primary});signal.throwIfAborted()}})
  return {subagentId:result.childId,role,name}
 },'Delegate one scoped task through native subagentDelegation. Role fixes tool permissions; default executor. Manager inherits the direct parent. Model overrides and fallback chains remain subject to native creation-time pool. Override retry/fallback only when the user explicitly instructs you. Completion is reported asynchronously; do not poll.')
 add('provider_capacity',{},async()=>({pools:gate.snapshot(),enhancementsAvailable:false}),'Read configured local FIFO request pools, active streams and queue depth. This is process-local admission, not upstream remaining quota.')
 add('agent_runtime',{session_ids:{type:'array',items:{type:'string'}},offset:{type:'integer'},limit:{type:'integer'}},async(args:any,exec:any)=>{
  if(!exec.agent)throw new Error('A live viewer is required')
  return readRuntime({viewerSessionId:exec.agent.id,sessionIds:args.session_ids,offset:args.offset,limit:args.limit},exec.signal,true)
 },'Read actual native request evidence for yourself and true descendants. Configured and actual are distinct. No model requests or routing changes.')
 add('configure_provider_policy',{session_id:{type:'string'},allow_fallback:{type:'boolean'},fallback_routes:{type:'array',items:routeSchema},allow_channel_fallback:{type:'boolean'},retry_policy:retrySchema,reset_sticky:{type:'boolean'}},async(args:any,exec:any)=>{
  if(!exec.agent)throw new Error('A live caller is required')
  const id=args.session_id??exec.agent.id
  await readRuntime({viewerSessionId:exec.agent.id,sessionIds:[id]},exec.signal,true)
  const session=ctx.sessions.get(SessionId(id));if(!session)throw new Error('Target session must be resident')
  if(args.reset_sticky&&ctx.agents.get(SessionId(id))?.status==='running')throw new Error('Target must be idle for reset')
  await ensurePolicy(ctx,session,config.recovery?.retry)
  const old=policy(session,config.recovery?.retry), next:any={...old}
  if(args.allow_fallback!==undefined){next.allowFallback=args.allow_fallback;next.userDenyFallback=args.allow_fallback===false}
  if(args.allow_channel_fallback!==undefined)next.allowChannelFallback=args.allow_channel_fallback
  if(args.fallback_routes!==undefined){next.routes=parseRoutes(args.fallback_routes);next.explicitRoutes=true;validateHops(session,next.routes,await catalog(ctx.llm),true)}
  if(args.retry_policy!==undefined)next.retry=parseRetry(args.retry_policy,old.retry)
  if(Object.keys(args).some(k=>k!=='session_id'))await record(ctx,session,'plugin:agent-teams/policy-settings',next)
  if(args.reset_sticky){await record(ctx,session,'plugin:agent-teams/recovery-state',{reset:true});gate.resetState(id)}
  return {scope:'this-task',sessionId:id,...next,enhancementsAvailable:false,applyBoundary:'next-request-or-retry',restart:false}
 },'Read or configure this task or a resident true descendant. Cross-model fallback requires explicit user authorization. No account or legacy team parameters. Changes apply at the next request/retry boundary.')
 // Freeze once per session. Recovered sessions retain their exact persisted guide.
 ctx.on('agent/created',async({agent}:any)=>{
  const scoped=agent.ctx.get('tools')
  if(scoped){
   const names=new Set(scoped.schemas().map((tool:{name:string})=>tool.name))
   const deny=['subagent','subagent_fork'].filter(name=>names.has(name))
   if(deny.length)agent.ctx.effect(()=>scoped.restrict({deny}),'AgentTeams: unified delegation entry; keep continuity')
  }
  const reservedRole=reservedRoles.get(agent.id)
  if(reservedRole)await record(ctx,agent.session,'plugin:agent-teams/policy-identity',{role:reservedRole,source:'delegation'})
  const location=permissionPosition(agent.session.header)
  const persisted=events(agent.session).find((e:any)=>e.type==='plugin:agent-teams/expert-guide')?.data
  let frozen=persisted?.text,placement=persisted?.placement
  if(typeof frozen!=='string'){frozen=[sessionGuide(position(agent.session.header),config.promptLocale??'en',delegatedRole(agent.session),location),expertGuide(settings.routing(),config.promptLocale??'en',await catalog(ctx.llm),location,config.roleManualDir)].join('\n\n');placement='section';await record(ctx,agent.session,'plugin:agent-teams/expert-guide',{text:frozen,placement})}
  // Historical guides stay in context to preserve their accepted system prefix.
  const prompt=agent.ctx.get('systemPrompt');if(prompt)agent.ctx.effect(()=>placement==='section'?prompt.section({name:'agent-teams:expert-guide',order:125,interpolate:false,text:frozen}):prompt.context({name:'agent-teams:expert-guide',order:125,required:true,interpolate:false,text:frozen}),'AgentTeams: frozen expert guide')
 },{global:true})
}
