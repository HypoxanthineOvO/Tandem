/** One evidence reader for model tools, collaboration cards and Sidebar RPC. */
import { object } from './util.ts'
import { summarizeOwnUsage } from './route-visibility-usage.ts'
export interface Route { provider: string; model: string; effort?: string }
export interface Event { type: string; data?: unknown; time?: number; seq?: number }
export const ROLES = ['executor-light','executor','mentor','reviewer','consultant','writer','frontend','media','computer'] as const
export type Role = typeof ROLES[number]
export const LABELS: Record<string,string> = Object.fromEntries([...ROLES,'manager'].map(r => [r, r === 'executor-light' ? 'Executor · Light' : r[0]!.toUpperCase()+r.slice(1)]))
/** Compatibility is deliberately read-only. Writers always use agent-teams. */
export function decodeEvent<T extends Event>(event: T): T {
  const type=event.type.replace(/^plugin:(?:vsp|hypo-collab)\//, 'plugin:agent-teams/')
  if(!event.type.startsWith('plugin:vsp/'))return {...event,type}
  const data=object(event.data)
  if(type==='plugin:agent-teams/policy-inherited'||type==='plugin:agent-teams/policy-settings'){
    const inherited=type.endsWith('policy-inherited'),old=object(inherited?data.policy:data)
    const known=['allowFallback','allowChannelFallback','routes','retry','identity','resetSticky']
    const retryKeys=['mode','maxRetries','maxElapsedMs','baseDelayMs','maxDelayMs','multiplier','fallbackOnTransient']
    const retry=object(old.retry)
    const converted=Object.fromEntries(Object.entries(old).filter(([k])=>known.includes(k)))
    if(old.retry!==undefined)converted.retry=Object.fromEntries(Object.entries(retry).filter(([k])=>retryKeys.includes(k)))
    const ignored=[...Object.keys(old).filter(k=>!known.includes(k)),...Object.keys(retry).filter(k=>!retryKeys.includes(k)).map(k=>'retry.'+k)]
    delete converted.resetSticky
    const value=inherited?{...data,policy:converted}:{...converted}
    return {...event,type,...(!inherited&&old.resetSticky===true?{legacyResetEpochDelta:1}:{}),data:{...value,...(ignored.length?{legacyDiagnostics:{ignoredFields:ignored}}:{})}}
  }
  if(type==='plugin:agent-teams/recovery-state'){
    let legacyRetry:Record<string,unknown>|undefined
    try{const parsed=object(JSON.parse(String(data.retryPolicyKey)));const keys=['mode','maxRetries','maxElapsedMs','baseDelayMs','maxDelayMs','multiplier','fallbackOnTransient'];legacyRetry=Object.fromEntries(Object.entries(parsed).filter(([key])=>keys.includes(key)))}catch{ /* Malformed historical policy keys cannot override the current task policy. */ }
    return {...event,type,data:{...data,started:data.startedAt,...(legacyRetry?{legacyRetry}:{}),epoch:{selectionSeq:Number(data.selection)||0,resetSeq:Number(data.reset)||0}}}
  }
  if(type==='plugin:agent-teams/model-route')return {...event,type,data:{...data,logical:data.actual,dispatch:data.actual,phase:'admitted',...(data.stickyEpoch?{epoch:{selectionSeq:Number(object(data.stickyEpoch).selection)||0,resetSeq:Number(object(data.stickyEpoch).reset)||0}}:{})}}
  return {...event,type}
}
export function route(value: unknown): Route | undefined {
  const r = object(value)
  if (typeof r.provider !== 'string' || typeof r.model !== 'string' || !r.provider || !r.model || /[\s\u0000-\u001f]/u.test(r.provider+r.model) || r.provider.length>128 || r.model.length>256) return
  const effort = r.effort ?? r.reasoningEffort
  return { provider: r.provider, model: r.model, ...(typeof effort === 'string' ? { effort } : {}) }
}
export function foldRuntime(sessionId: string, events: readonly Event[]) {
  const row: any = { sessionId, actualState: 'not-requested', history: [], historyCount: 0, historyTruncated: false, requestCount: 0 }
  let actual: Route | undefined
  for (let seq=0; seq<events.length; seq++) {
    const e = decodeEvent(events[seq]!), d = object(e.data)
    if(d.legacyDiagnostics)row.legacyDiagnostics=d.legacyDiagnostics
    if (e.type === 'plugin:agent-teams/policy-identity') {
      if (typeof d.role === 'string' && LABELS[d.role]) row.role = { id: d.role, label: LABELS[d.role], source: 'delegation' }
    } else if (e.type === 'subagent/descriptor') row.assigned = route({ provider: d.agentProvider, model: d.agentModel, effort: d.agentReasoningEffort })
    else if (e.type === 'model/selection') row.configured = route(d.next ?? d)
    else if (e.type === 'request/header' || e.type === 'request/context') {
      const observed = route(e.type === 'request/header' ? object(d.header).config : d)
      if (observed) { actual = observed; row.actual = { logical: observed, dispatch: observed }; row.actualState='observed'; row.evidence={ eventType:e.type, seq, at:e.time??0 }; if(e.type==='request/header') row.requestCount++ }
    } else if (e.type === 'plugin:agent-teams/model-route' && d.sessionId === sessionId) {
      row.history.push(d)
      if(d.failure) row.recentFailure = { at:d.at, logical:d.requested??actual, failure:d.failure }
    } else if (e.type === 'tool/call' && typeof d.name === 'string') row.lastTool={ name:d.name,status:'running',at:e.time }
    else if (e.type === 'tool/result' && row.lastTool) row.lastTool={...row.lastTool,status:object(d.message).isError?'error':'completed'}
    else if (e.type === 'turn/start') row.status='running'
    else if(e.type === 'turn/end') row.status=object(d.reason).kind??'idle'
  }
  row.tokenUsage = summarizeOwnUsage(events)
  row.configured ??= row.assigned
  row.historyCount=row.history.length; row.historyTruncated=row.history.length>40; row.history=row.history.slice(-40)
  return row
}
export function legacyRuntime(row: ReturnType<typeof foldRuntime>) {
  const native = (r: Route|undefined) => r && { provider:r.provider, model:r.model, ...(r.effort?{reasoningEffort:r.effort}:{}) }
  return {...row, assigned:native(row.assigned), configured:native(row.configured), actual:native(row.actual?.dispatch), unavailable:row.actualState==='unavailable'}
}
