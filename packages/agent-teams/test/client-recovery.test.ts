import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Context,Service} from '@deepseek-ai/cordis'
import {CollaborationClient} from '../src/client/index.ts'
class Connection extends Service {
  offline=false
  readonly rpc={call:async(_channel:string,method:string)=>{
    if(method==='collab.config')return {ok:true,value:{pollMs:1000}}
    if(this.offline)return {ok:false,error:{message:'RPC unavailable'}}
    const route={provider:'fixture',model:'model'}
    return {ok:true,value:{revision:1,at:1,rootId:'main',currentSessionId:'main',source:'host',questions:[],nodes:{main:{id:'main',kind:'main',label:'Main',state:'idle',backend:{kind:'native'},activity:[],capabilities:{open:true,send:true,interrupt:false},startedAt:1,runtime:{sessionId:'main',actual:{logical:route,dispatch:route},actualState:'observed',history:[]}}}}}
  }}
  constructor(ctx:Context){super(ctx,'connection')}
}
test('browser collaboration invalidates actual evidence when its RPC disappears',async()=>{
  const ctx=new Context()
  try{
    await ctx.plugin(Connection);await ctx.plugin(CollaborationClient)
    const client=ctx.get('hypoCollaboration') as CollaborationClient,connection=ctx.get('connection') as Connection
    const source=client.source('main'),first=await source.getSnapshot()
    assert.equal(first.nodes.main.runtime?.actualState,'observed')
    let invalidated:Awaited<ReturnType<typeof source.getSnapshot>>|undefined
    const stop=source.subscribe(snapshot=>{invalidated=snapshot})
    connection.offline=true;await assert.rejects(source.getSnapshot(),/RPC unavailable/)
    assert.equal(invalidated?.nodes.main.runtime?.actual,undefined)
    assert.equal(invalidated?.nodes.main.runtime?.actualState,'unavailable')
    stop()
  }finally{await ctx.fiber.dispose()}
})
