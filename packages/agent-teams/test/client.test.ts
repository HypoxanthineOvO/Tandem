import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { CollaborationClient } from '../src/client/index.ts'
import type { CollabSnapshot, CollabActionResult } from '../src/collab-snapshot.ts'
const snapshot: CollabSnapshot={revision:1,at:1,rootId:'main',currentSessionId:'main',source:'host',nodes:{main:{id:'main',kind:'main',label:'Main',state:'idle',backend:{kind:'native'},activity:[],capabilities:{open:true,send:true,interrupt:false},startedAt:1},child:{id:'child',parentId:'main',kind:'worker',label:'Child',state:'idle',backend:{kind:'native'},activity:[],capabilities:{open:true,send:true,interrupt:true},startedAt:1,childAddress:{parentSessionId:'main',childSessionId:'child',mode:'continuable'}}},questions:[]}
class Connection extends Service {
  readonly calls:{method:string;payload:unknown}[]=[]
  receipt:CollabActionResult={ok:true}
  readonly rpc={call:async(_channel:string,method:string,payload:unknown)=>{this.calls.push({method,payload});return {ok:true,value:method==='collab.config'?{pollMs:1000}:method==='collab.snapshot'?snapshot:this.receipt}}}
  constructor(ctx:Context){super(ctx,'connection')}
}
class Workspace extends Service {
  opened:unknown[]=[]
  constructor(ctx:Context){super(ctx,'uiWorkspace')}
  openSession(target:unknown){this.opened.push(target)}
}
test('browser service matches BS source/actions, shares visible polling and disposes subscriptions',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const ctx=new Context()
  try {
    await ctx.plugin(Connection);await ctx.plugin(Workspace);await ctx.plugin(CollaborationClient)
    const client=ctx.get('hypoCollaboration') as CollaborationClient
    const connection=ctx.get('connection') as Connection
    await Promise.resolve();await Promise.resolve()
    const source=client.source('main')
    assert.equal(source,client.source('main'))
    assert.equal((await source.getSnapshot()).revision,1)
    let updates=0
    const a=source.subscribe(()=>updates++),b=source.subscribe(()=>updates++)
    assert.equal(updates,0,'subscribe does not replay the current snapshot')
    const before=connection.calls.filter(c=>c.method==='collab.snapshot').length
    t.mock.timers.tick(1000)
    for(let i=0;i<8;i++)await Promise.resolve()
    assert.equal(connection.calls.filter(c=>c.method==='collab.snapshot').length,before+1)
    assert.equal(updates,2,'two listeners share one request')
    a();b();t.mock.timers.tick(5000);await Promise.resolve()
    assert.equal(connection.calls.filter(c=>c.method==='collab.snapshot').length,before+1)
    const actions=client.actions('main')
    const snapshotsBeforeOpen=connection.calls.filter(c=>c.method==='collab.snapshot').length
    assert.equal((await actions.openSession('child')).ok,true)
    assert.equal(connection.calls.filter(c=>c.method==='collab.snapshot').length,snapshotsBeforeOpen,'navigation does not wait for another full-tree read')
    assert.deepEqual((ctx.get('uiWorkspace') as Workspace).opened,[{parentSessionId:'main',childSessionId:'child',mode:'continuable'}])
    await actions.sendMessage('child','hello');await actions.stop('child')
    await actions.stageAnswer({sessionId:'main',targetId:'child',callId:'call',questionId:'q',selected:[],skipped:true,expectedRevision:8})
    await actions.answerQuestions({sessionId:'child',callId:'call',expectedRevision:9,answers:[{questionId:'q',selected:[],skipped:true}]})
    assert.deepEqual(connection.calls.slice(-4).map(c=>c.method),['collab.sendMessage','collab.interrupt','collab.stageAnswer','collab.answerQuestion'])
    assert.deepEqual(connection.calls.at(-2)?.payload,{sessionId:'main',targetId:'child',callId:'call',questionId:'q',selected:[],skipped:true,expectedRevision:8})
    assert.deepEqual(connection.calls.at(-1)?.payload,{sessionId:'main',targetId:'child',callId:'call',answers:[{questionId:'q',selected:[],skipped:true}],expectedRevision:9})
    assert.equal((await actions.stageAnswer({sessionId:'wrong-viewer',targetId:'child',callId:'call',questionId:'q',selected:['A'],expectedRevision:8})).ok,false)
    connection.receipt={ok:true,message:'already-submitted',revision:10,questions:[{id:'child:call:q',sessionId:'child',callId:'call',questionId:'q',askerId:'child',text:'Q',options:[],multiSelect:false,allowCustom:true,createdAt:1,revision:10,status:'answered',answer:{selected:['A'],at:2}}]}
    const repeated=await actions.answerQuestions({sessionId:'child',callId:'call',expectedRevision:9,answers:[{questionId:'q',selected:['B']}]})
    assert.equal(repeated.message,'already-submitted');assert.deepEqual(repeated.questions?.[0].answer?.selected,['A'])
    await ctx.fiber.dispose();t.mock.timers.tick(5000)
  } finally {await ctx.fiber.dispose()}
})
