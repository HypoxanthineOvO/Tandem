/** Fresh-process ACP fixture with a file-backed remote conversation. */
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const mode = process.env.CONT_MODE ?? 'resume'
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const option = (id, currentValue, choices) => ({ id, name: id, type: 'select', currentValue, options: choices.map(value => ({ value, name: value })) })
let configOptions = [option('model', 'original', ['original', 'other']), option('thought_level', 'medium', ['low', 'medium', 'high'])]
let restored = false
let pendingPrompt
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line)
  appendFileSync(process.env.CONT_CAPTURE, JSON.stringify({ method: request.method, params: request.params }) + '\n')
  if (request.method === undefined) {
    appendFileSync(process.env.CONT_CAPTURE, JSON.stringify({ permissionResponse: request }) + '\n')
    if (request.id === 'turn-permission' && pendingPrompt !== undefined) { send({ id: pendingPrompt, result: { stopReason: 'end_turn' } }); pendingPrompt = undefined }
    return
  }
  let result = {}
  if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: mode === 'unsupported' ? {} : mode === 'load' ? { loadSession: true } : { sessionCapabilities: { resume: {} } } }
  if ((request.method === 'session/resume' || request.method === 'session/new' && process.env.CONT_FAIL_NEW === '1') && process.env.CONT_STARTUP_FAILURE) {
    writeFileSync(process.env.CONT_STARTUP_READY, 'ready')
    if (process.env.CONT_STARTUP_FAILURE === 'reject') send({ id: request.id, error: { code: -32002, message: 'fixture startup rejected' } })
    return
  }
  if (request.method === 'session/new') result = { sessionId: 'remote-memory', configOptions }
  if (request.method === 'session/resume' || request.method === 'session/load') {
    if (mode === 'expired' || !existsSync(process.env.CONT_MEMORY)) { send({ id: request.id, error: { code: -32002, message: 'remote session expired' } }); return }
    if (request.params.sessionId !== 'remote-memory') { send({ id: request.id, error: { code: -32602, message: 'wrong session' } }); return }
    restored = true
    if (request.method === 'session/load') send({ method: 'session/update', params: { sessionId: 'remote-memory', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'historical output must not leak' } } } })
    result = { configOptions }
  }
  if (restored && mode === 'gate' && request.method === 'session/set_config_option') {
    send({ method: 'session/update', params: { sessionId: 'remote-memory', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late historical output' } } } })
    send({ id: 'early-permission', method: 'session/request_permission', params: { sessionId: 'remote-memory', toolCall: { toolCallId: 'early', kind: 'read' }, options: [{ optionId: 'approve', name: 'Approve', kind: 'allow_once' }] } })
  }
  if (request.method === 'session/set_config_option') { configOptions = configOptions.map(o => o.id === request.params.configId ? { ...o, currentValue: request.params.value } : o); result = { configOptions } }
  if (request.method === 'session/prompt') {
    if (!restored) writeFileSync(process.env.CONT_MEMORY, request.params.prompt.map(c => c.text ?? '').join(''))
    const text = restored ? readFileSync(process.env.CONT_MEMORY, 'utf8') : 'stored'
    send({ method: 'session/update', params: { sessionId: 'remote-memory', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
    if (process.env.CONT_PERMISSION) {
      pendingPrompt = request.id
      send({ id: 'turn-permission', method: 'session/request_permission', params: { sessionId: 'remote-memory', toolCall: { toolCallId: 'write', kind: process.env.CONT_PERMISSION }, options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'once', name: 'Once', kind: 'allow_once' }] } })
      return
    }
    result = { stopReason: 'end_turn' }
  }
  if (request.id !== undefined) send({ id: request.id, result })
})
