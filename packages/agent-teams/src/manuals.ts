/** Package defaults plus optional DSH-data-root/user-configured overrides. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { parse } from 'yaml'
import { type Role, ROLES, LABELS } from './runtime.ts'
import { PRODUCT_NAME } from './branding.ts'
import type { PromptPosition } from './prompt-guides.ts'
import type { Model } from './routing.ts'
type Locale = 'en' | 'zh'
function bundledPath(role: Role): string { return fileURLToPath(new URL(`../resources/roles/${role}.md`, import.meta.url)) }
function document(raw: string, role: Role): { meta: Record<string, any>; body: string } {
 const match=/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(raw)
 if(!match)throw new Error('Role manual requires frontmatter')
 const meta=parse(match[1]!)
 const access=['reviewer','consultant'].includes(role)?'read':'write'
 if(meta.id!==role||meta.access!==access)throw new Error('Role manual cannot change fixed role permissions')
 return {meta,body:match[2]!.trim()}
}
function loadManual(role:Role,directory?:string) {
 const overrides=directory||join(process.env.DSH_HOME??join(homedir(),'.dsh'),'roles')
 let raw:string
 try{raw=readFileSync(join(overrides,`${role}.md`),'utf8')}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;raw=readFileSync(bundledPath(role),'utf8')}
 if(raw.length>65536)throw new Error('Role manual too large')
 return document(raw,role)
}
export function manual(role:Role,directory?:string):string { return loadManual(role,directory).body }
function roleDescription(role:Role, locale:Locale,directory?:string):string {
 const {meta}=loadManual(role,directory)
 const when=meta[locale==='zh'?'whenToUseZh':'whenToUse']??meta.whenToUse
 const brief=meta[locale==='zh'?'briefNeedsZh':'briefNeeds']??meta.briefNeeds
 const access=meta.access==='read'?(locale==='zh'?'只读':'read-only'):(locale==='zh'?'可写':'write-enabled')
 return locale==='zh'
  ? `${LABELS[role]}（${role}，${access}）：${when} 派活需提供：${brief}`
  : `${LABELS[role]} (${role}, ${access}): ${when} Brief: ${brief}`
}
export function expertGuide(routing:any, locale:Locale='en', models?:readonly Model[],position:PromptPosition='main',directory?:string):string {
 const title=locale==='zh'?`[${PRODUCT_NAME} 专家路由]`:`[${PRODUCT_NAME} expert routing]`
 const evidence=locale==='zh'
  ? '报告实际模型、provider、账号、Effort 或备用前，先用 agent_runtime 查自己及真实后代的请求记录和带时间的路由变更，不查无关会话；配置与派发参数只是意图。actual 缺失就说未核验，不拿 configured 代替。historyCount 是可用匹配记录数，historyTruncated 表示仅保留最后 40 条；缺少历史不能证明从未换备用。nextOffset 用于会话列表分页，不会补回单会话截断历史；可用获准的 session_ids 精确查询。工具只读，不发模型请求。临时网络、超时、限流或并发满先保留当前模型有界重试；重试或排队期间不另开替代代理。备用和重试只按用户明确授权覆盖。'
  : 'Before reporting actual model, provider, account, Effort or fallback, use agent_runtime for request evidence and timestamped route changes for yourself and true descendants only, never unrelated sessions. Configuration and dispatch parameters are intent. If actual is absent, say unverified; do not substitute configured. historyCount counts available matching records; historyTruncated means only the last 40 are retained. Missing history does not establish that fallback never occurred. nextOffset pages the session list, not truncated history within one session; authorized session_ids allow exact queries. The tool is read-only and makes no model calls. Keep the current model for bounded retries of transient network, timeout, rate-limit or capacity failures; do not create replacement agents while retrying or queued. Override fallback/retry only on explicit user authorization.'
 const end=locale==='zh'?`[/${PRODUCT_NAME} 专家路由]`:`[/${PRODUCT_NAME} expert routing]`
 if(position==='worker')return [title,evidence,end].join('\n')
 const guidance=locale==='zh'
  ? '使用 delegate 按角色手册派出范围明确的任务；不填角色默认为 Executor。只有 Main 可派 Manager；Manager 协调大型任务且不能再派 Manager。先用 list_subagent_models 核对允许的 provider/model；主模型星标不是子模型池，子会话保留创建时模型池快照。身份来自派发记录，不从模型或任务标题猜。Reviewer 与 Consultant 只读，其余专家可写；提示词不授予权限。重要产出默认交对应角色，重要改动或文稿定稿前默认请 Reviewer；额度或时间不足可说明理由后跳过审查，不能卡住。派出后不轮询。并发前查看 provider_capacity；本地池上限不等于上游剩余额度。备用模型完成的结果核对更严格。Effort 独立于模型选择；备用链与额外可选模型不同，额外模型不自动作为备用。'
  : 'Use delegate for scoped tasks by role handbook; omitted role means Executor. Only Main creates Managers; a Manager coordinates large tasks and cannot create another Manager. Check allowed provider/model choices with list_subagent_models first; Main favorites are not the child model pool, and each child retains its creation-time pool snapshot. Identity comes from delegation records, not model or task titles. Reviewer and Consultant are read-only; other specialists can write; prompts grant no permissions. Assign important outputs to the matching role and use Reviewer before important changes or final documents are delivered; explain time/quota limits if skipping review rather than blocking delivery. Do not poll working children. Check provider_capacity before concurrency; local pool limits are not upstream remaining quota. Verify fallback-model results more strictly. Effort is chosen independently of model; fallback chains differ from extra selectable models, which are not automatic fallbacks.'
 const rows=ROLES.map(role=>{
  const entry=routing.roles[role], configured=entry.kind==='exact'?entry.primary:undefined
  const registered=configured&&(!models||models.some(model=>model.provider===configured.provider&&model.model===configured.model))
  const route=registered?`${configured.provider}/${configured.model}`:configured?'inherit-parent (configured target unavailable)':'inherit-parent'
  const fallbacks=entry.fallback.map((r:any)=>`${r.provider}/${r.model}`).join(' → ')||'none'
  return `${roleDescription(role,locale,directory)}; ${locale==='zh'?'当前路线':'current route'}=${route}; effort=${registered?configured.effort??'model-default':'inherit-parent'}; fallback=${fallbacks}; onUnavailable=${entry.onUnavailable}`
 })
 const extras=routing.extraModels.map((r:any)=>`${r.provider}/${r.model}`).join(', ')||'none'
 return [title,guidance,evidence,...rows,`${locale==='zh'?'额外可选模型（不自动作为备用）':'Extra selectable models (not automatic fallbacks)'}: ${extras}`,end].join('\n')
}
