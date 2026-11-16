import { test } from 'node:test'
import { installModelPicker } from '../src/client/model-picker.tsx'
import assert from 'node:assert/strict'
import { filterPickerFavorites, filterPickerGroups, pickerRouteId, pickerSelection } from '../src/client/model-picker-data.ts'

const groups = [
  { id: 'native-one', name: 'Provider One', models: [{ id: 'shared-model', name: 'Shared Model', reasoning: { defaultEffort: 'high' } }, { id: 'small', name: 'Small Model' }] },
  { id: 'custom-provider', name: 'Custom Gateway', models: [{ id: 'shared-model', name: 'Shared Model' }] },
]

test('native model picker filters registered providers and keeps provider-owned model identities', () => {
  assert.equal(filterPickerGroups(groups, '', '').length, 3)
  assert.deepEqual(filterPickerGroups(groups, 'custom-provider', 'shared').map(row => [row.group.id, row.model.id]), [['custom-provider', 'shared-model']])
  assert.notEqual(pickerRouteId('native-one', 'shared-model'), pickerRouteId('custom-provider', 'shared-model'))
  assert.deepEqual(pickerSelection(groups[0]!, groups[0]!.models[0]!), { provider: 'native-one', model: 'shared-model', reasoningEffort: 'high' })
})

test('native model picker search returns an empty result without selecting another model', () => {
  assert.deepEqual(filterPickerGroups(groups, '', 'missing'), [])
})

test('native model picker favorite filter uses exact provider/model keys', () => {
  const rows = filterPickerGroups(groups, '', '')
  assert.deepEqual(filterPickerFavorites(rows, [pickerRouteId('custom-provider', 'shared-model')]).map(row => row.group.id), ['custom-provider'])
  assert.deepEqual(filterPickerFavorites(rows, []), [])
})


test('picker cold directory creation inherits remote session injection before the native fallback can initialize it',()=>{
 const disposers:(()=>void)[]=[],registrations:any[]=[]
 let declared:string[]=[],created=0
 const directory={store:{},load:async()=>{},select:async()=>({ok:true})}
 const scope:any={sessions:{subagentAddress:()=>undefined},modelDirectories:{directoryFor:()=>{
  assert.ok(declared.includes('remote'),'cold model directory requires remote')
  assert.ok(declared.includes('remote.session'),'cold model directory requires remote.session')
  created++;return directory
 }},slots:{inject:(_name:string,setup:()=>any)=>setup(),register:(options:any)=>{registrations.push(options);return ()=>{}}},effect:(setup:()=>any)=>{const result=setup();if(typeof result==='function')disposers.push(result)}}
 const ctx:any={get:()=>({bind:()=>((key:string)=>key)}),reflect:{provide:()=>()=>{}},effect:scope.effect,inject:(deps:string[],setup:(scope:any)=>void)=>{declared=deps;setup(scope)}}
 installModelPicker(ctx)
 const props=registrations[0].inject('cold-session')
 assert.equal(props.directory,directory);assert.equal(created,1)
 const unregister=props.registerOpen(()=>{});unregister()
 for(const dispose of disposers.reverse())dispose()
})
