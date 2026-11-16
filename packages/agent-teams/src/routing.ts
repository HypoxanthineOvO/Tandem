/** V3 routing uses only the native catalog; no account/provider implementation dependency. */
import { decodeExpertRoutingV3 } from '../../agent-teams-contracts/src/index.ts'
import { migrateV1ToV3, migrateV2ToV3, deriveNativePool, validateRoutingEdit } from '../../agent-teams-logic/src/index.ts'
import { ROLES, type Route, type Role } from './runtime.ts'
import { object } from './util.ts'
export { deriveNativePool, validateRoutingEdit }
export type Routing = ReturnType<typeof decodeExpertRoutingV3>
export const inheritedRouting = (): Routing => ({ version:3, roles:Object.fromEntries(ROLES.map(role=>[role,{kind:'inherit-parent',fallback:[],onUnavailable:'stop'}])) as unknown as Routing['roles'], extraModels:[] })
export function importRouting(value: unknown): Routing {
  if(value === undefined || value === null) return inheritedRouting()
  const v=object(value).version
  if(v===3) return decodeExpertRoutingV3(value)
  if(v===2) return migrateV2ToV3(value).routing
  if(v===1) return migrateV1ToV3(value).routing
  throw new Error('Expected expert routing version 1, 2 or 3')
}
export interface Model extends Route { name?: string; efforts?: string[] }
export async function catalog(llm:any): Promise<Model[]> {
  return (await Promise.all(llm.listProviders().map(async(p:any)=>(await llm.listModels(p.id)).map((m:any)=>({provider:p.id,model:m.id,name:m.name,efforts:m.reasoning?.efforts?.map((e:any)=>e.id)??[]}))))).flat()
}
const PROVIDER_FAMILIES: Record<string, readonly string[]> = {
  deepseek: ['deepseek-official', 'deepseek', 'deepseek-account'],
  anthropic: ['anthropic'],
  openai: ['openai', 'openai-codex'],
  gemini: ['google', 'gemini'],
}
export function template(id:string, models:readonly Model[]): Routing {
  if(!['deepseek-only','claude-deepseek','mixed'].includes(id)) throw new Error('Unknown template')
  const routing=inheritedRouting()
  for(const role of ROLES) {
    const provider=id==='deepseek-only'?'deepseek':id==='claude-deepseek'?(['reviewer','mentor','writer'].includes(role)?'anthropic':'deepseek'):({reviewer:'openai',mentor:'openai',writer:'anthropic',consultant:'gemini',media:'gemini'} as Record<string,string>)[role]??'deepseek'
    const model=PROVIDER_FAMILIES[provider]!.map(id=>models.find(m=>m.provider===id)).find(Boolean)
    if(model) routing.roles[role]={kind:'exact',primary:{provider:model.provider,model:model.model},fallback:[],onUnavailable:'stop'}
  }
  return routing
}
export function recommendation(routing:Routing, role:Role, models:readonly Model[]) {
  const entry=routing.roles[role]
  if(entry.kind==='inherit-parent') return undefined
  const found=models.find(m=>m.provider===entry.primary.provider&&m.model===entry.primary.model)
  return found?entry.primary:undefined
}
