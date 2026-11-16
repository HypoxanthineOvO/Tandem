import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routeDefinition } from '../src/client/route-visibility-timeline.tsx'

const primary = { provider: 'native-provider', model: 'model-a' }
const fallback = { provider: 'another-provider', model: 'model-b', effort: 'high' }
const receipt = { version: 1, sessionId: 'child', requested: primary, previous: primary, actual: fallback, reasonCode: 'AUTH_UNAVAILABLE', at: 100, turn: 2, step: 3, kind: 'model-fallback' }

test('client route timeline consumes native AgentTeams receipts and groups a turn', () => {
  const event = { type: 'plugin:agent-teams/model-route', seq: 12, time: 100, data: receipt }
  assert.deepEqual(routeDefinition.match(event as any), { id: '2', role: 'start' })
  assert.equal(routeDefinition.match({ ...event, type: 'plugin:vsp/model-route' } as any), null)
  const started = routeDefinition.start!({} as any, { event } as any, {} as any)
  assert.deepEqual(started, { ...receipt, transitions: [receipt] })
  const context = { key: 'route:12', id: '12', start: { event, location: { turn: 2, step: 3 } }, matches: [], state: started }
  assert.deepEqual(routeDefinition.buildViewNode!(context as any), { key: 'route:12', kind: 'agent-teams-model-route', id: '12', target: 'chat', anchorSeq: 12, location: { turn: 2, step: 3 }, visibility: 'visible', groupTree: 'turn', data: started })
  const next = { ...receipt, actual: { provider: 'third-provider', model: 'model-c' }, at: 110 }
  assert.deepEqual(routeDefinition.update!({ state: started } as any, { event: { data: next } } as any), { ...next, requested: primary, previous: primary, kind: 'model-fallback', transitions: [receipt, next] })
})

test('client route timeline ignores ordinary primary receipts', () => {
  assert.equal(routeDefinition.match({ type: 'plugin:agent-teams/model-route', data: { ...receipt, kind: 'primary', actual: primary, reasonCode: 'POLICY_PRIMARY' } } as any), null)
})
