/** Stable bilingual instructions, override metadata and shipped preset parity. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import { expertGuide, manual } from '../src/manuals.ts'
import { sessionGuide } from '../src/prompt-guides.ts'
import { inheritedRouting } from '../src/routing.ts'
const noOverrides='/__tandem-no-user-overrides__'
const yaml=(raw:string)=>parse(raw,{customTags:[{tag:'tag:yaml.org,2002:js',resolve:(value:string)=>({__jsExpr:value})}]})
for(const locale of ['en','zh'] as const) {
 test(`${locale} frozen position prompts match the keyless snapshot`,async()=>{
  const actual=['main','manager','worker'].map(position=>`## ${position}\n\n${sessionGuide(position as 'main'|'manager'|'worker',locale,'reviewer')}\n\n${expertGuide(inheritedRouting(),locale,[],position as 'main'|'manager'|'worker',noOverrides)}`).join('\n\n')+'\n'
  assert.equal(actual,await readFile(new URL(`./prompts.${locale}.expected.txt`,import.meta.url),'utf8'))
 })
 for(const position of ['worker','manager'] as const)test(`${locale} ${position} requires next-message continuity confirmation`,()=>{
  const prompt=sessionGuide(position,locale,'reviewer')
  for(const text of ['continuity_commit','proposal:true','确认提交吗？','human-summary','reply_to'])assert.ok(prompt.includes(text),text)
  assert.ok(prompt.includes(locale==='zh'?'用户下一条消息明确确认':'user’s next message'))
  assert.ok(prompt.includes(locale==='zh'?'不为此读代码、跑命令或作新调查':'do not read code, run commands, or investigate anew'))
 })
 for(const capability of ['worker','manager'] as const)test(`${locale} independent ${capability} preset keeps Main obligations and capability limits separate`,()=>{
  const prompt=sessionGuide('main',locale,'reviewer',capability)
  for(const text of ['TASK.md','to:parent','human-summary','proposal:true'])assert.equal(prompt.includes(text),false,text)
  assert.ok(prompt.includes(locale==='zh'?'这是独立主线':'independent Main session'))
  assert.ok(prompt.includes(locale==='zh'?(capability==='worker'?'当前预设禁止派活':'不能创建 Manager'):(capability==='worker'?'current preset prohibits delegation':'never create another Manager')))
 })
 test(`${locale} workers receive no delegation catalog or task assignment instructions`,()=>{
  const guide=expertGuide(inheritedRouting(),locale,[],'worker',noOverrides)
  assert.equal(guide.includes('list_subagent_models'),false)
  assert.equal(guide.includes('delegate'),false)
  assert.equal(guide.includes('Brief:'),false)
  assert.ok(guide.includes('40'))
  assert.ok(guide.includes('nextOffset'))
 })
}
test('manual override body and metadata share validation and fallback',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'tandem-manual-'))
 const path=join(directory,'reviewer.md')
 const header='---\nid: reviewer\nname: Custom reviewer\naccess: read\nwhenToUse: Custom review trigger\nwhenToUseZh: 定制审查触发\nbriefNeeds: Custom brief\nbriefNeedsZh: 定制派活材料\n---\nCustom body\n'
 await writeFile(path,header)
 assert.equal(manual('reviewer',directory),'Custom body')
 assert.ok(expertGuide(inheritedRouting(),'en',[],'main',directory).includes('Custom review trigger Brief: Custom brief'))
 assert.ok(expertGuide(inheritedRouting(),'zh',[],'main',directory).includes('定制审查触发 派活需提供：定制派活材料'))
 await writeFile(path,header.replace('access: read','access: write'))
 assert.throws(()=>manual('reviewer',directory),/fixed role permissions/)
 assert.throws(()=>expertGuide(inheritedRouting(),'en',[],'main',directory),/fixed role permissions/)
})
test('standard preset differs from Core only in Tandem naming, unified delegation and timed ask-user',async()=>{
 const corePreset=await realpath(new URL('../node_modules/@deepseek-ai/dsh-agent-preset',import.meta.url))
 const native=yaml(await readFile(resolve(corePreset,'../../bundle/web-app/presets/standard.patch.yml'),'utf8'))[0].insert.find((row:any)=>row.id==='preset-standard').config
 const shipped=yaml(await readFile(new URL('../cordis.patch.yml',import.meta.url),'utf8')).find((row:any)=>row.id==='preset-standard').config
 const ask=shipped.plugins.find((row:any)=>row.id==='tool-ask-user')
 assert.deepEqual(ask.config,{mode:'timed',timeout:60})
 delete ask.config
 assert.equal(shipped.name,'Tandem');delete shipped.name
 const delegation=shipped.plugins.find((row:any)=>row.id==='delegation').config
 const nativeDelegation=native.plugins.find((row:any)=>row.id==='delegation').config
 assert.equal(delegation.find((row:any)=>row.id==='tool-subagent').config.delegationTool,false)
 delete delegation.find((row:any)=>row.id==='tool-subagent').config.delegationTool
 assert.ok(!delegation.some((row:any)=>row.id==='tool-subagent-fork'))
 for(const id of ['tool-subagent-fork']){
  assert.ok(!delegation.some((row:any)=>row.id===id))
  nativeDelegation.splice(nativeDelegation.findIndex((row:any)=>row.id===id),1)
 }
 assert.deepEqual(shipped,native,'Core standard composition changed; synchronize the owned preset before shipping')
})
