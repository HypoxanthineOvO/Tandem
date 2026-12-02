import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCanonicalGroups, preferredSource } from '../src/client/model-catalog.js';
test('Argon exposes three clearly labelled AGY routes under the existing model and honors the preferred tier',()=>{
 const groups=buildCanonicalGroups([{id:'devin',name:'Devin',models:[{id:'gemini-4-argon',name:'Gemini 4 Argon'}]},{id:'antigravity',name:'Google · AGY',models:['low','medium','high'].map(e=>({id:'gemini-4-argon-'+e,name:'Gemini 4 Argon '+e}))}]);
 assert.equal(groups.length,1);assert.equal(groups[0]!.id,'gemini-4-argon');
 assert.deepEqual(groups[0]!.sources.filter(s=>s.provider==='antigravity').map(s=>s.providerName).sort(),['Google · AGY · High','Google · AGY · Low','Google · AGY · Medium']);
 const selected=preferredSource(groups[0]!,{version:1,starred:[],sources:{'gemini-4-argon':JSON.stringify(['antigravity','gemini-4-argon-medium'])},efforts:{}});
 assert.equal(selected?.model.id,'gemini-4-argon-medium');
});

test('unified Argon offers one AGY source with three efforts while hiding legacy wire IDs',()=>{
 const models=['low','medium','high'].map(e=>({id:'gemini-4-argon-'+e,name:'Argon '+e}));
 const groups=buildCanonicalGroups([{id:'antigravity',name:'AGY',models:[{id:'gemini-4-argon',name:'Gemini 4 Argon',reasoning:{efforts:['low','medium','high'].map(id=>({id,name:id})),defaultEffort:'medium'}},...models]},{id:'devin',name:'Devin',models:[{id:'gemini-4-argon',name:'Gemini 4 Argon'}]}]);
 assert.equal(groups.length,1);assert.equal(groups[0]!.sources.filter(s=>s.provider==='antigravity').length,1);
 const source=groups[0]!.sources.find(s=>s.provider==='antigravity')!;
 assert.equal(source.model.id,'gemini-4-argon');assert.deepEqual(source.model.reasoning?.efforts.map(e=>e.id),['low','medium','high']);
});
