import { realpathSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { type SessionEvent } from '@deepseek-ai/dsh-session'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

/**
 * Keyless REAL-composition coverage for the ACP provider through a test-only
 * patch file: parent-session cwd inheritance and model-visible failure detail
 * both cross the Loader, subprocess, ACP, tool, and persisted-session paths.
 * The with-key tier lives in subagent-acp.e2e.ts.
 */

const driver = fileURLToPath(new URL(
  './fixtures/loader/driver.ts',
  import.meta.url,
))
const configPath = fileURLToPath(new URL(
  './fixtures/loader/acp.patch.yml',
  import.meta.url,
))
const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsonlFiles(path)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return paths.flat()
}

function settlementText(events: SessionEvent[]): string[] {
  const results = events.filter(event => event.type === 'tool/result')
  expect(results).toHaveLength(1)
  const notices = events.filter(event => event.type === 'user/message'
    && event.data.source.kind === 'subagent-settled')
  expect(notices).toHaveLength(1)
  const notice = notices[0]!
  if (notice.type !== 'user/message' || notice.data.source.kind !== 'subagent-settled') throw new Error('missing completion notice')
  expect(results[0]!.data.message.content).toEqual([
    { type: 'text', text: 'started subagent agent-1' },
  ])
  return notice.data.content.slice(1).filter(block => block.type === 'text').map(block => block.text)
}

describe('ACP subagent cwd inheritance through the production profile', () => {
  it('runs the child in the parent session workspace and announces it as the ACP session cwd', async () => {
    let events: SessionEvent[] = []
    let workspace = ''
    const { stderr } = await runLoaderSmoke({
      label: 'acp-subagent cwd composition smoke',
      tempDirPrefix: 'acp-subagent-cwd-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      env: { DSH_TEST_MOCK_ACP_SERVER: mockServer },
      inspect: async (cwd) => {
        // The child reports realpaths; canonicalize the temp workspace to match.
        workspace = realpathSync(cwd)
        const logs = await jsonlFiles(join(cwd, '.sessions'))
        expect(logs).toHaveLength(1)
        const lines = (await readFile(logs[0] as string, 'utf8')).trimEnd().split('\n')
        events = lines.slice(1).map(line => JSON.parse(line) as SessionEvent)
      },
    })
    expect(stderr).not.toContain('UNHANDLED')

    expect(settlementText(events)).toEqual(['Its closing message:', `${workspace}\n${workspace}`, '实际模型：未核验（外部子代理未提供实际请求记录）。'])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('presents the ACP remote-limit diagnostic separately from partial output', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'acp-subagent diagnostic composition smoke',
      tempDirPrefix: 'acp-subagent-diagnostic-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      env: {
        DSH_TEST_MOCK_ACP_SERVER: mockServer,
        DSH_TEST_ACP_MODE: 'diagnostic',
      },
      inspect: async (cwd) => {
        const logs = await jsonlFiles(join(cwd, '.sessions'))
        expect(logs).toHaveLength(1)
        const lines = (await readFile(logs[0] as string, 'utf8')).trimEnd().split('\n')
        events = lines.slice(1).map(line => JSON.parse(line) as SessionEvent)
      },
    })
    expect(stderr).not.toContain('UNHANDLED')
    expect(settlementText(events)).toEqual([
      'Its closing message:',
      'partial loader answer',
      'Subagent failure (provider: ACP; stage: prompt; category: remote-limit; stop reason: max_turn_requests)',
      '实际模型：未核验（外部子代理未提供实际请求记录）。',
    ])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})


describe('ACP v1 durable settlement snapshots', () => {
  it.each(['v1', 'timeout', 'config'])('persists %s facts without claiming actual request evidence', async mode => {
    let events: SessionEvent[] = []
    await runLoaderSmoke({
      label: `acp-${mode}-receipt`, tempDirPrefix: `acp-${mode}-receipt-`, binScript: driver, libBinScript: driver,
      configPath, tsconfigPath: repoTsconfig, env: { DSH_TEST_MOCK_ACP_SERVER: mockServer, DSH_TEST_ACP_MODE: mode },
      inspect: async cwd => {
        const logs = await jsonlFiles(join(cwd, '.sessions'))
        expect(logs).toHaveLength(1)
        events = (await readFile(logs[0]!, 'utf8')).trimEnd().split('\n').slice(1).map(line => JSON.parse(line) as SessionEvent)
      },
    })
    const expected = mode === 'v1'
      ? ['Its closing message:', 'first', 'second', '实际模型：未核验（外部子代理未提供实际请求记录）。']
      : mode === 'timeout'
        ? ['Its closing message:', 'partial timeout answer', 'Subagent failure (provider: ACP; stage: prompt; category: timeout; timeout: deadline)', '实际模型：未核验（外部子代理未提供实际请求记录）。']
        : ['Its closing message:', 'configured answer', '请求模型：未指定（使用远端默认配置）。', '配置已确认（非实际请求证据）：{"model":"route-argon","effort":"low"}。', '实际模型：未核验（外部子代理未提供实际请求记录）。']
    expect(settlementText(events)).toEqual(expected)
    console.info('ACP_DURABLE_SNAPSHOT', JSON.stringify({ mode, settlement: settlementText(events), requestProviders: events.filter(event => event.type === 'request/context').map(event => event.type === 'request/context' ? event.data.provider : '') }))
    expect(events.filter(event => event.type === 'request/context').every(event => event.type === 'request/context' && event.data.provider === 'mock')).toBe(true)
    expect(JSON.stringify(settlementText(events))).not.toContain('hidden thought')
    expect(JSON.stringify(settlementText(events))).not.toContain('hidden tool')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})


describe('ACP permission policy through a real Loader composition', () => {
  it.each(['permission-default', 'permission-denied'])('persists and reports %s without a real model request', async mode => {
    let events: SessionEvent[] = []
    await runLoaderSmoke({
      label: `acp-${mode}`, tempDirPrefix: `acp-${mode}-`, binScript: driver, libBinScript: driver,
      configPath, tsconfigPath: repoTsconfig, env: { DSH_TEST_MOCK_ACP_SERVER: mockServer, DSH_TEST_ACP_MODE: mode },
      inspect: async cwd => {
        const logs = await jsonlFiles(join(cwd, '.sessions'))
        expect(logs).toHaveLength(1)
        events = (await readFile(logs[0]!, 'utf8')).trimEnd().split('\n').slice(1).map(line => JSON.parse(line) as SessionEvent)
      },
    })
    const notice = events.find(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled')
    if (notice?.type !== 'user/message') throw new Error('missing persisted permission settlement')
    const text = notice.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(text).toContain('sandbox:not-guaranteed')
    if (mode === 'permission-default') {
      expect(text).toContain('permission granted')
      expect(text).not.toContain('权限，被当前策略')
    } else {
      expect(text).toContain('failed before it finished')
      expect(text).toContain('外部子代理请求了 execute 权限，被当前策略 read-only 拒绝（1 次），未完成任务。')
      expect(JSON.stringify(events)).toContain('"permissionDenied":{"count":1,"kinds":["execute"],"policy":"read-only"}')
    }
    expect(events.filter(event => event.type === 'request/context').every(event => event.type === 'request/context' && event.data.provider === 'mock')).toBe(true)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
