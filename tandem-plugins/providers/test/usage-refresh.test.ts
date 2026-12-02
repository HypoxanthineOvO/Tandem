import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refreshUsageSnapshot } from '../src/usage-refresh.js';
import { UsageError, type UsageSnapshot } from '../src/usage.js';
const snapshot: UsageSnapshot = {state:'ready',checkedAt:1_000,windows:[{label:'weekly',usedPercent:23}]};
const signal = () => new AbortController().signal;
const options = {now:()=>61_000,sleep:async()=>{}};
test('a transient first-read failure recovers without publishing an error',async()=>{
 let calls=0; const result=await refreshUsageSnapshot(async()=>{if(++calls<3)throw new TypeError('fetch failed');return snapshot;},undefined,signal(),options);
 assert.equal(calls,3);assert.equal(result,snapshot);
});
test('exhausted retries retain the previous quota and original checkedAt',async()=>{
 let calls=0;const result=await refreshUsageSnapshot(async()=>{calls++;throw new UsageError(503);},snapshot,signal(),options);
 assert.equal(calls,3);assert.deepEqual(result,{...snapshot,stale:true});assert.equal(snapshot.stale,undefined);
});
test('authorization failures neither retry nor masquerade as current cached quota',async()=>{
 let calls=0;await assert.rejects(refreshUsageSnapshot(async()=>{calls++;throw new UsageError(401);},snapshot,signal(),options),e=>e instanceof UsageError&&e.status===401);assert.equal(calls,1);
});
test('a snapshot older than one hour is not returned as fallback',async()=>{
 await assert.rejects(refreshUsageSnapshot(async()=>{throw new UsageError(429);},snapshot,signal(),{...options,now:()=>3_601_000}),e=>e instanceof UsageError&&e.status===429);
});
test('cancellation cannot publish stale data after account invalidation',async()=>{
 const abort=new AbortController();await assert.rejects(refreshUsageSnapshot(async()=>{throw new TypeError('network');},snapshot,abort.signal,{...options,sleep:async()=>{abort.abort(new Error('account changed'));}}),/account changed/);
});
