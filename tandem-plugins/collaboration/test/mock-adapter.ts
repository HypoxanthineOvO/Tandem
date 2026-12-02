/** Deterministic keyless LLM for the Loader composition. */
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
export function textResponse(text:string):StreamChunk[]{return [{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text},{type:'block-end',index:0,block:{type:'text',text}},{type:'usage',usage:{inputTokens:10,outputTokens:text.length}},{type:'finish',reason:{kind:'stop'}}]}
export function toolCallResponse(rawId:string,name:string,args:object):StreamChunk[]{const id=ToolCallId(rawId),json=JSON.stringify(args);return [{type:'block-start',index:0,blockType:'tool-call'},{type:'tool-call-delta',index:0,id,name,argumentsDelta:json},{type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:json}},{type:'usage',usage:{inputTokens:10,outputTokens:5}},{type:'finish',reason:{kind:'tool-calls'}}]}
export class MockAdapter extends LlmAdapter {
  readonly requests:GenerateOptions[]=[]
  constructor(private readonly script:(StreamChunk[]|{hangAfter:StreamChunk[]})[]){super()}
  override resolveModel(provider:string,model:string){return Promise.resolve({provider,id:model,name:model})}
  async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
    this.requests.push(options)
    const entry=this.script.shift()
    if(!entry)throw new Error('MockAdapter script exhausted')
    const chunks=Array.isArray(entry)?entry:entry.hangAfter
    for(const chunk of chunks){options.signal?.throwIfAborted();yield chunk}
    if(!Array.isArray(entry))await new Promise<void>((_resolve,reject)=>{
      if(options.signal?.aborted){reject(options.signal.reason);return}
      options.signal?.addEventListener('abort',()=>reject(options.signal?.reason),{once:true})
    })
  }
}
