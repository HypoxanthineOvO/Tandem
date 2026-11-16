#!/usr/bin/env node
/** Exercise installed Host RPC and Sidebar routes without making a model request. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.env.TANDEM_HOME
assert.ok(root, 'TANDEM_HOME must name the isolated installation')
const state = JSON.parse(readFileSync(join(root, 'state/web.json'), 'utf8'))
assert.ok(state.port >= 3190 && state.port <= 3199)
const base = `http://127.0.0.1:${state.port}`
const login = await fetch(state.url, { redirect: 'manual' })
const session = login.headers.get('set-cookie')?.split(';')[0]
assert.ok(session, 'Core must issue a browser session')
const request = (path, options = {}) => fetch(base + path, {
  ...options,
  headers: { ...options.headers, Cookie: session, Origin: base },
})
const rpc = async (method, payload = {}) => {
  const response = await request('/api/' + method, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'tandem-smoke', method, payload }),
  })
  assert.equal(response.status, 200, method)
  const reply = await response.json()
  assert.equal(reply.result?.ok, true, method)
  return reply.result.value
}
const runtime = await rpc('agentTeams.runtime.read', { limit: 16 })
assert.equal(runtime.version, 1)
assert.ok(Array.isArray(runtime.sessions))
const experts = await rpc('agentTeams.experts.read')
assert.equal(experts.routing?.version, 3)
assert.equal(Object.keys(experts.routing.roles).length, 9)
const chunk = await request('/sidebar/bundle/locale.js')
assert.equal(chunk.status, 200)
const sidebarBytes = Buffer.byteLength(await chunk.text())
assert.ok(sidebarBytes > 1000)
const page = await request('/')
assert.equal(page.status, 200)
const html = await page.text()
for (const name of ['agent-teams', 'sidebar', 'sidebar-audio', 'sidebar-video']) {
  assert.ok(html.includes('@tandem-dsh/' + name), `Core must advertise the ${name} client plugin`)
}
const logs = readFileSync(join(root, 'state/web.log'), 'utf8')
assert.doesNotMatch(logs, /did not activate|failed to import|skipping profile bundle|disabling profile plugin row|ValidationError/u)
console.log(JSON.stringify({ homepage: 200, port: state.port, agentTeamsRuntime: runtime.version, expertRoles: 9, sidebarChunkBytes: sidebarBytes, advertisedClientPlugins: 4, activationErrors: 0 }))
