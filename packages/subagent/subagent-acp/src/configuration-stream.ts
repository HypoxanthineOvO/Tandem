/** Pre-normalization ACP routing-option validation over the SDK's JSON-RPC stream.
 * @module @deepseek-ai/dsh-subagent-acp/configuration-stream
 */
import type { AnyMessage, JsonRpcId, Stream } from '@agentclientprotocol/sdk'
import { AcpConfiguration, AcpConfigurationError, acpRecord } from './configuration.ts'

/** Inspect ordered wire receipts before permissive SDK decoders normalize them.
 * @param stream - owned ACP JSON-RPC stream.
 * @param configuration - this run's configuration facts.
 * @param failed - settles the run's protocol-failure race; must not throw.
 * @returns the guarded stream, preserving all original wire messages.
 */
export function configurationStream(stream: Stream, configuration: AcpConfiguration, failed: (error: AcpConfigurationError) => void): Stream {
  const requests = new Map<JsonRpcId, string>()
  let remoteSessionId: string | undefined
  const writer = stream.writable.getWriter()
  return {
    writable: new WritableStream<AnyMessage>({
      write(message) {
        if ('method' in message && 'id' in message) {
          requests.set(message.id, message.method)
          if (message.method === 'session/resume' || message.method === 'session/load') {
            const params = acpRecord(message.params)
            if (typeof params?.sessionId === 'string') remoteSessionId = params.sessionId
          }
        }
        return writer.write(message)
      },
      close: () => writer.close(),
      abort: reason => writer.abort(reason),
    }),
    readable: stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        try {
          if ('result' in message) {
            const method = requests.get(message.id)
            requests.delete(message.id)
            const result = acpRecord(message.result)
            if ((method === 'session/new' || method === 'session/resume' || method === 'session/load') && result !== undefined) {
              if (typeof result.sessionId === 'string') remoteSessionId = result.sessionId
              if (result.configOptions !== undefined && result.configOptions !== null) configuration.accept(result.configOptions, method)
            } else if (method === 'session/set_config_option') {
              configuration.accept(result?.configOptions, 'session/set_config_option')
            }
          } else if ('error' in message) {
            requests.delete(message.id)
          } else if (message.method === 'session/update') {
            const params = acpRecord(message.params)
            const update = acpRecord(params?.update)
            if (params?.sessionId === remoteSessionId && update?.sessionUpdate === 'config_option_update') {
              configuration.accept(update.configOptions, 'config_option_update')
            }
          }
        } catch (error) {
          if (error instanceof AcpConfigurationError) failed(error)
          else throw error
        }
        controller.enqueue(message)
      },
    })),
  }
}
