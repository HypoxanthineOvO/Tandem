/** Keyless protocol smoke: run the built mock and shipping headless CLI on isolated profiles. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findDuplicateMockMessages, startMockLlmServer } from '../lib/index.js'

const cli = fileURLToPath(new URL('../../../../apps/cli/lib/bin.js', import.meta.url))
const evidenceParent = process.argv[2]
assert(evidenceParent, 'Pass a worktree-owned evidence directory')
const evidence = await mkdtemp(join(resolve(evidenceParent), 'mock-profile-smoke-'))
const lanes = [
  { api: 'openai-completions', protocol: 'openai-chat-completions', provider: 'mock-chat' },
  { api: 'openai-responses', protocol: 'openai-responses', provider: 'mock-responses' },
]
const model = 'fixture-model'
const todos = [{ content: 'Record mock protocol round trip', status: 'completed' }]
const script = { queues: lanes.map(({ provider, protocol }) => ({
  id: provider, match: { protocol, model, sourcePrefix: `/${provider}` },
  sequence: [
    { behavior: 'success', text: `${provider} text passed` },
    { behavior: 'tool_call_success', toolName: 'todo_write', toolArguments: JSON.stringify({ todos }), toolCallId: `call_${provider}` },
    { behavior: 'success', text: `${provider} tool round trip passed` },
  ],
})) }
const server = await startMockLlmServer({ controlPort: 0, apiKey: 'local-synthetic' })

async function runLane({ api, protocol, provider }) {
  const root = join(evidence, provider)
  const dir = name => join(root, name)
  await Promise.all(['home', 'cache', 'config', 'data', 'state', 'dsh', 'agents', 'tmp', 'workspace', 'sessions']
    .map(name => mkdir(dir(name), { recursive: true })))
  const patchPath = dir('headless.patch.yml')
  await writeFile(patchPath, JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'agent-instructions', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: dir('sessions'), compression: 'none' } },
    { id: 'agent-default-model', config: { provider, model } },
    { id: 'llm-pi-ai', config: { providers: { [provider]: {
      api, baseURL: `${server.baseURL}/${provider}/v1`, apiKeyEnv: 'MOCK_LLM_TEST_KEY',
      models: [{ id: model }], streamIdleTimeoutMs: 3_000,
    } } } },
  ], null, 2))
  const env = {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: dir('home'), XDG_CACHE_HOME: dir('cache'), XDG_CONFIG_HOME: dir('config'),
    XDG_DATA_HOME: dir('data'), XDG_STATE_HOME: dir('state'), TMPDIR: dir('tmp'),
    DSH_HOME: dir('dsh'), DSH_AGENTS_HOME: dir('agents'), DSH_TELEMETRY_DISABLED: '1',
    DSH_TOOLS_MODE: 'native', MOCK_LLM_TEST_KEY: 'local-synthetic',
  }
  const receipts = []
  for (const [label, task, answer] of [
    ['text', 'Reply with text only.', `${provider} text passed`],
    ['tool', 'Record one completed item with todo_write, then reply.', `${provider} tool round trip passed`],
  ]) {
    const argv = ['--no-experimental-strip-types', cli, '--profile', 'headless', '--patch', patchPath, '--json', task]
    const result = await new Promise((done, reject) => {
      const child = spawn(process.execPath, argv, { cwd: dir('workspace'), env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = '', stderr = '', timedOut = false
      const timeout = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 45_000)
      child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
      child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
      child.once('error', reject)
      child.once('close', (status, signal) => { clearTimeout(timeout); done({ status, signal, timedOut, stdout, stderr }) })
    })
    await writeFile(dir(`${label}.stdout.jsonl`), result.stdout)
    await writeFile(dir(`${label}.stderr.log`), result.stderr)
    assert.equal(result.timedOut, false, `${provider} ${label} timed out: ${result.stderr}`)
    assert.equal(result.signal, null, `${provider} ${label} exited by signal: ${result.stderr}`)
    assert.equal(result.status, 0, `${provider} ${label} exited nonzero: ${result.stderr}\n${result.stdout}`)
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    const final = events.at(-1)
    assert.equal(final?.type, 'final')
    assert.equal(final.text, answer)
    receipts.push({ label, status: result.status, answer })
  }
  const logs = (await readdir(dir('sessions'), { recursive: true })).filter(path => path.endsWith('.jsonl'))
  assert.equal(logs.length, 2)
  const events = (await Promise.all(logs.map(path => readFile(join(dir('sessions'), path), 'utf8'))))
    .flatMap(text => text.trim().split('\n').map(line => JSON.parse(line)))
  const writes = events.filter(event => event.type === 'todo/write')
  assert.deepEqual(writes.map(event => event.data.todos), [todos])
  const toolResults = events.filter(event => event.type === 'tool/result')
  assert.equal(toolResults.length, 1)
  assert.notEqual(toolResults[0].data.message.isError, true)
  assert.equal(events.filter(event => event.type === 'assistant/message' && event.data.usage !== undefined).length, 3)
  const control = await fetch(`${server.controlURL}/ledger`)
  assert.equal(control.status, 200)
  const records = (await control.json()).requests.filter(record => record.queue === provider)
  assert.equal(records.length, 3)
  assert(records.every(record => record.protocol === protocol && record.model === model && record.httpStatus === 200
    && record.outcome === 'completed' && record.streaming && record.usageEntries === 1))
  const tool = records[1].outputToolCall
  assert.equal(tool.name, 'todo_write')
  assert.deepEqual(JSON.parse(tool.arguments), { todos })
  const result = records[2].messages.find(message => protocol === 'openai-responses'
    ? message.type === 'function_call_output' && message.call_id === tool.id
    : message.role === 'tool' && message.tool_call_id === tool.id)
  assert.match(JSON.stringify(result), /Updated todo list: 0 pending, 0 in progress, 1 completed/)
  for (const record of records) assert.deepEqual(findDuplicateMockMessages(record.messages), [])
  console.log(JSON.stringify({
    provider, protocol, requests: records.length, mockUsageEntries: records.reduce((sum, record) => sum + record.usageEntries, 0),
    durableToolWrites: writes.length, durableToolResults: toolResults.length, toolCallId: tool.id, receipts,
  }))
}

try {
  const load = await fetch(`${server.controlURL}/script`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(script),
  })
  assert.equal(load.status, 200, await load.text())
  for (const lane of lanes) await runLane(lane)
} finally {
  try {
    const response = await fetch(`${server.controlURL}/ledger`, { signal: AbortSignal.timeout(5_000) })
    await writeFile(join(evidence, 'ledger.json'), await response.text())
  } finally {
    await server.close()
    console.log(`evidence=${evidence}`)
  }
}
