import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { openHostMaintenance } from '../src/host-maintenance.ts'
import { listenMaintenanceControl } from '../src/maintenance-control.ts'

function call(socketPath: string, path: string, body?: object): Promise<{ status: number | undefined; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let output = ''
      res.setEncoding('utf8').on('data', (chunk) => { output += chunk }).on('error', reject).on('end', () => {
        resolve({ status: res.statusCode, body: JSON.parse(output) })
      })
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const root = SessionId('root')

it('legacy-bootstrap / blocked-cutover: production socket cannot prepare or issue an incomplete permit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m-'))
  const host = await openHostMaintenance({ home: dir, profileDir: dir, profile: 'web' })
  const control = await listenMaintenanceControl(host, dir)
  try {
    const status = host.status()
    expect(await call(control.path, '/lifecycle/prepare', {})).toMatchObject({ status: 404 })
    expect(await call(control.path, '/lifecycle/stop-permit', {
      operationId: 'missing', expectedRevision: status.revision, hostEpoch: status.hostEpoch, pid: status.pid,
      profileFingerprint: status.profileFingerprint, membersDigest: 'unknown', total: 0, requestId: 'stop', ttlMs: 1000,
    })).toMatchObject({ status: 412, body: { code: 'maintenance/not-ready', revision: 0, state: 'idle' } })
  } finally { await control.close(); await host.close(); await rm(dir, { recursive: true, force: true }) }
})

it('acp-wait-whole-prompt: after tool stages, wait through terminal receipt; relaunch stays frozen until explicit release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m-'))
  const profile = { home: dir, profileDir: dir, profile: 'web' }
  const host = await openHostMaintenance(profile)
  const child = SessionId('child'), other = SessionId('other')
  const ids = [root, child, other]
  for (const id of ids) host.registerNode({ owner: 'fixture', rootId: id, sessionId: id, verify: async () => true,
    park: async () => ({ cursor: { kind: 'next-input' }, logGeneration: 4, checkpointSeq: 4 }) })
  const settle = host.track(root, 'maintenance/external-prompt')
  const control = await listenMaintenanceControl(host, dir, { testPrepare: true })
  const initial = host.status()
  let permit: ReturnType<typeof host.status>['permit']
  const pushed: ReturnType<typeof host.status>[] = []
  const unsubscribe = host.observeStatus(status => pushed.push(status))
  try {
    expect(await call(control.path, '/lifecycle/prepare', { requestId: 'prepare-1', expectedHostEpoch: initial.hostEpoch,
      reason: 'restart', scope: { kind: 'host' } })).toMatchObject({ status: 202 })
    // Interim notifications do not release the in-flight owner.
    for (const _ of ['remote-tool-a', 'remote-tool-b', 'response-without-fsync']) {
      expect(await call(control.path, '/lifecycle/status')).toMatchObject({ body: { state: 'draining', frozen: true } })
    }
    settle()
    await host.waitForDrain()
    const ready = host.status()
    expect(pushed.map(value => value.state)).toEqual(['requested', 'draining', 'ready'])
    expect(pushed.at(-1)).toEqual((await call(control.path, '/lifecycle/status')).body)
    const claim = { operationId: ready.operationId, expectedRevision: ready.revision, hostEpoch: ready.hostEpoch,
      pid: ready.pid, profileFingerprint: ready.profileFingerprint, membersDigest: ready.membersDigest, total: ready.total,
      requestId: 'stop-1', ttlMs: 60_000 }
    expect(await call(control.path, '/lifecycle/stop-permit', claim)).toMatchObject({ status: 200, body: { frozen: true } })
    expect(host.begin(root, 'new-task')).toBeUndefined()
    expect(await call(control.path, '/lifecycle/stop-permit', claim)).toMatchObject({ status: 200, body: { permit: { requestId: 'stop-1' } } })
    expect(pushed.filter(value => value.permit?.state === 'claimed')).toHaveLength(1)
    permit = host.status().permit
    await expect(host.withdraw(String(ready.operationId), host.status().revision)).rejects.toMatchObject({ code: 'maintenance/batch-conflict' })
    host.sealStop()
  } finally { unsubscribe(); settle(); await control.close(); await host.close() }
  const next = await openHostMaintenance(profile)
  let activated = 0
  const resumed: ReturnType<typeof next.status>[] = []
  const stop = next.observeStatus(status => resumed.push(status))
  next.registerRestorer('fixture', { open: async cp => cp.sessionId === child ? { kind: 'waiting-check', code: 'tool/unknown' }
    : cp.sessionId === other ? { kind: 'failed', code: 'permission/revoked' }
      : { kind: 'ready', activate: async () => { activated++ } } })
  try {
    await next.recover()
    expect(next.status()).toMatchObject({ frozen: true, activationGate: 'awaiting-release' })
    expect(activated).toBe(0)
    const status = next.status()
    await next.releaseResume({ operationId: String(status.operationId), hostEpoch: status.hostEpoch, expectedRevision: status.revision,
      permitId: String(permit?.permitId) })
    expect(activated).toBe(1)
    expect(resumed[0]).toMatchObject({ activationGate: 'open', permit: { releasedHostEpoch: status.hostEpoch } })
    expect(resumed.at(-1)).toEqual(next.status())
    expect(next.resumeReport().sessions).toEqual(expect.arrayContaining([
      { sessionId: root, result: 'resumed' }, { sessionId: child, result: 'waiting-check', code: 'tool/unknown' },
      { sessionId: other, result: 'failed', code: 'permission/revoked' },
    ]))
  } finally { stop(); await next.close(); await rm(dir, { recursive: true, force: true }) }
})

it('stop permit expiry thaws, and a recovered external script can withdraw its live permit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m-'))
  const host = await openHostMaintenance({ home: dir, profileDir: dir, profile: 'web' })
  try {
    async function claim(suffix: string, ttlMs: number) {
      await host.prepare({ requestId: `prepare-${suffix}`, expectedHostEpoch: host.status().hostEpoch,
        reason: 'restart', scope: { kind: 'host' }, principal: 'fixture' })
      const ready = host.status()
      return host.claimStop({ operationId: String(ready.operationId), expectedRevision: ready.revision,
        hostEpoch: ready.hostEpoch, pid: ready.pid, profileFingerprint: ready.profileFingerprint,
        membersDigest: String(ready.membersDigest), total: ready.total, requestId: `claim-${suffix}`, ttlMs })
    }
    const first = await claim('expire', 20)
    expect(first.frozen).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(host.status()).toMatchObject({ state: 'withdrawn', frozen: false, permit: { state: 'expired' } })
    const second = await claim('cancel', 60_000)
    const visible = host.status()
    expect(second.permit).toEqual(visible.permit)
    const cancel = { operationId: String(visible.operationId), hostEpoch: visible.hostEpoch, expectedRevision: visible.revision,
      permitId: String(visible.permit?.permitId) }
    expect(host.cancelStop(cancel)).toMatchObject({ state: 'withdrawn', frozen: false, permit: { state: 'cancelled' } })
    expect(host.begin(root, 'new-task')).toBeDefined()
  } finally { await host.close(); await rm(dir, { recursive: true, force: true }) }
})


it('acp-drain-timeout-no-stop: withdrawal unfreezes without completing the original prompt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m-'))
  const host = await openHostMaintenance({ home: dir, profileDir: dir, profile: 'web' })
  const settle = host.track(root, 'maintenance/external-prompt')
  try {
    const drain = host.prepare({ requestId: 'drain-timeout', expectedHostEpoch: host.status().hostEpoch,
      reason: 'restart', scope: { kind: 'host' }, principal: 'fixture' })
    const pending = host.status()
    await expect(host.claimStop({ operationId: String(pending.operationId), expectedRevision: pending.revision,
      hostEpoch: pending.hostEpoch, pid: pending.pid, profileFingerprint: pending.profileFingerprint,
      membersDigest: 'unknown', total: pending.total, requestId: 'refused', ttlMs: 1000 })).rejects.toMatchObject({ code: 'maintenance/not-ready' })
    await host.withdraw(String(pending.operationId), pending.revision)
    expect(await drain).toMatchObject({ state: 'withdrawn', frozen: false, permit: null })
  } finally { settle(); await host.close(); await rm(dir, { recursive: true, force: true }) }
})
