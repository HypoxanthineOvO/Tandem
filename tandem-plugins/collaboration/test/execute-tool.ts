/** Execute one tool on the native Host batch pipeline. */
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolBatchInput, ToolBatchResult } from '@deepseek-ai/dsh-tools'

/** Run one real model tool call through the host's batch execution entry point. */
export async function executeTool(
  tools: { execute(input: ToolBatchInput): Promise<ToolBatchResult> },
  call: {
    name: string
    arguments: Readonly<Record<string, unknown>>
    callId: ToolCallId
    signal: AbortSignal
    agent: ToolBatchInput['agent']
  },
) {
  const batch = await tools.execute({
    calls: [{ type: 'tool-call', id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) }],
    agent: call.agent,
    signal: call.signal,
  })
  const result = batch.results.find(result => result.callId === call.callId)
  if (!result) throw new Error(`Missing tool result for ${call.name}`)
  return result.result
}
