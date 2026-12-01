/** Raw-wire fixture: intentionally bypasses SDK normalization for malformed option cases. */
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

const mode = process.env.CONFIG_MODE ?? 'ok'
const values = (id, currentValue, options) => ({ id, name: id, type: 'select', currentValue, options: options.map(value => ({ value, name: value })) })
let options = [values('model', 'initial-carbon', ['initial-carbon', 'route-argon']), values('thought_level', 'medium', ['low', 'medium', 'high'])]
let promptCount = 0
const calls = []
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const update = configOptions => send({ method: 'session/update', params: { sessionId: 'remote-fixture', update: { sessionUpdate: 'config_option_update', configOptions } } })
const save = () => { if (process.env.CONFIG_CAPTURE) writeFileSync(process.env.CONFIG_CAPTURE, JSON.stringify({ calls, promptCount })) }

let treeReady = Promise.resolve()
if (mode === 'tree' || mode === 'tree-native') {
  const child = spawn(process.execPath, ['--eval', 'process.on("SIGTERM",()=>{});process.send("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: process.env.DETACH_FIXTURE_DESCENDANT === '1' })
  treeReady = new Promise(resolve => child.once('message', resolve))
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
  if (process.env.TREE_PID_FILE) writeFileSync(process.env.TREE_PID_FILE, String(child.pid))
}

createInterface({ input: process.stdin }).on('line', async line => {
  const request = JSON.parse(line)
  calls.push({ method: request.method, params: request.params })
  let result = {}
  switch (request.method) {
    case 'initialize': result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }; break
    case 'session/new': {
      if (mode === 'missing') result = { sessionId: 'remote-fixture' }
      else {
        if (mode === 'duplicate') options.push(options[0])
        if (mode === 'bad-current') options[0].currentValue = 'not-listed'
        if (mode === 'bad-unrelated') options.push({ id: 'mode', name: 'mode', type: 'select', currentValue: 'default', options: [{ value: 123, name: 'bad' }] })
        if (mode === 'grouped') options[0].options = [{ group: 'models', name: 'Models', options: options[0].options }]
        result = { sessionId: 'remote-fixture', configOptions: options, models: { currentModelId: 'initial-carbon', availableModels: [{ modelId: 'initial-carbon', name: 'Stale Carbon' }] } }
      }
      break
    }
    case 'session/set_config_option': {
      if (mode === 'hang-set') return
      const { configId, value } = request.params
      if (mode !== 'mismatch') options = options.map(option => option.id === configId ? { ...option, currentValue: value } : option)
      if (mode === 'malformed-update') update([{ id: 'model', name: 'model', type: 'select', currentValue: 7, options: [] }])
      else if (mode !== 'response-only') update(options)
      result = mode === 'no-set-options' ? {} : { configOptions: options }
      break
    }
    case 'session/prompt': {
      await treeReady
      promptCount++
      if (mode === 'drift') { options[0].currentValue = 'initial-carbon'; update(options) }
      if (mode === 'foreign-update') send({ method: 'session/update', params: { sessionId: 'foreign', update: { sessionUpdate: 'config_option_update', configOptions: [] } } })
      send({ method: 'session/update', params: { sessionId: 'remote-fixture', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture answer' } } } })
      result = { stopReason: 'end_turn' }
      break
    }
  }
  save()
  if (request.id !== undefined) send({ id: request.id, result })
})
