import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import React, { act, useState } from 'react'
import { Experts, RuntimeCard, installExperts } from '../src/client/experts.tsx'
import { uiEn } from '../src/client/copy.ts'
import { ConsoleRoleEditor } from '../src/client/console-role.tsx'
import { InstantModelPicker } from '../src/client/model-picker-instant.tsx'
import { ModelPicker } from '../src/client/model-picker.tsx'
import { RouteVisibility } from '../src/client/route-visibility.tsx'
import { RouteTimeline, routeDefinition } from '../src/client/route-visibility-timeline.tsx'
import { CompactTurnError, FailureCard } from '../src/client/failure-card.tsx'
import { failure } from '../src/recovery.ts'
import { failureEn } from '../src/client/failure-data.ts'
import { inheritedRouting } from '../src/routing.ts'
import { createSettings } from '../src/settings.ts'
import { registerApi } from '../src/api.ts'
import { createWebConnectionRpc } from '../node_modules/@deepseek-ai/dsh-client-connection/src/client/rpc.ts'
import { hostStopFixture } from './ui-fixtures.ts'

const window = new Window({ url: 'http://localhost/' })
for (const key of ['window', 'document', 'HTMLElement', 'HTMLDialogElement', 'Event', 'MouseEvent', 'localStorage', 'navigator']) Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? window : (window as any)[key] })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); this.setAttribute('data-modal', 'true') }
window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
const { createRoot } = await import('react-dom/client')
const h = React.createElement
async function mount(node: React.ReactNode) {
  const element = document.createElement('div'); document.body.append(element)
  const root = createRoot(element)
  await act(async () => { root.render(node) })
  return { element, async dispose() { await act(async () => root.unmount()); element.remove() } }
}
const button = (root: Element, text: string) => [...root.querySelectorAll('button')].find(item => item.textContent === text)!
async function click(element: Element) { await act(async () => { (element as HTMLElement).click() }) }
async function choose(select: HTMLSelectElement, value: string) { await act(async () => { select.value = value; select.dispatchEvent(new window.Event('change', { bubbles: true }) as any) }) }
const route = (model: string) => ({ provider: 'fixture', model })
const models = ['a', 'b', 'c', 'd'].map(model => ({ ...route(model), name: model, efforts: ['low', 'high'] }))
function settingsRpc() {
  let routing = inheritedRouting(), pool = { enabled: false, allowedModels: [] as any[] }, revision = 1
  const ctx: any = { llm: { listProviders: () => [{ id: 'fixture' }], listModels: async () => models.map(model => ({ id: model.model, reasoning: { efforts: [] } })) }, get: (name: string) => name === 'configEditor' ? {
    entries: () => [{ options: { id: 'agent-teams' } }],
    configuration: () => [{ entry: { options: { id: 'agent-teams' } }, inherited: { expertRouting: routing }, override: {} }, { entry: { options: { id: 'subagent-model-selection-settings' } }, inherited: pool, override: {} }],
    edit: async (_: any, fn: any) => { routing = fn({ expertRouting: routing }, {}).expertRouting },
  } : name === 'settings' ? { describe: () => [{ ns: 'subagent-model-selection-settings', revision, value: pool }], mutate: async (_: any, ops: any, expected: number) => { assert.equal(expected, revision); for (const op of ops) (pool as any)[op.path[0]] = op.value; revision++ } } : undefined }
  const controller = createSettings(ctx, { expertRouting: { get: () => routing } }), saves: any[] = []
  const routes = new Map<string, any>(), connection = { fetch: { register: (route: any) => { routes.set(route.path, route); return () => routes.delete(route.path) } } }
  const apiContext: any = { get: () => undefined, inject: (_names: string[], setup: (scope: any) => void) => setup({ get: () => connection, effect: (setup: () => any) => setup() }) }
  registerApi(apiContext, { read: () => controller.read(), applyTemplate: (payload: any) => controller.applyTemplate(payload), save: (payload: any) => { saves.push(structuredClone(payload)); return controller.save(payload) } }, async () => ({}))
  const rpc = createWebConnectionRpc(async (url, init) => routes.get('/' + String(url)).fetch(new Request('http://fixture/' + String(url), init)))
  return { rpc, saves, controller }
}

test('English locale renders expert menu, role fields, unmatched notice, runtime panel and failures in English', async () => {
  const host = settingsRpc(), registrations: any[] = []
  installExperts({ get: (name: string) => name === 'connection' ? { rpc: host.rpc } : { bind: () => (key: keyof typeof uiEn) => uiEn[key] }, slots: { inject: (_: string, setup: any) => { const result = setup(); if (result?.next) for (const _ of result) {} }, register: (spec: any) => { registrations.push(spec); return () => {} } } })
  const section = registrations.find(spec => spec.id === 'agent-teams')
  assert.equal(section.label(), 'Expert routing')
  assert.equal(section.locale, 'agent-teams.failure')
  const ui = await mount(h(Experts, { ...section.inject(), t: key => failureEn[key] }))
  try {
    assert.match(ui.element.textContent!, /Expert roles/)
    assert.ok(ui.element.querySelector('select[aria-label="Primary model"]'))
    await click(button(ui.element, 'Apply deepseek-only'))
    assert.match(ui.element.textContent!, /Unmatched; keeping parent inheritance/)
    assert.doesNotMatch(ui.element.textContent!, /[\u4e00-\u9fff]/)
  } finally { await ui.dispose() }
  const event = (await hostStopFixture()).data as any
  const panel = await mount(h(React.Fragment, null, h(RouteVisibility, { rpc: { call: async () => ({ ok: true, value: { sessions: [{ history: [event] }] } }) }, sessionId: 'fixture', ui: key => uiEn[key], t: key => failureEn[key] }), h(RouteTimeline, { node: { data: { ...event, transitions: [event] } }, ui: key => uiEn[key], t: key => failureEn[key] })))
  try {
    await click(button(panel.element, 'Actual model'))
    assert.match(panel.element.textContent!, /Model routing records/)
    assert.match(panel.element.textContent!, /Authentication unavailable/)
    assert.doesNotMatch(panel.element.textContent!, /[\u4e00-\u9fff]/)
  } finally { await panel.dispose() }
})

test('two actual expert editors preserve draft/base on conflict and explicitly reapply only local edits', async () => {
  const host = settingsRpc(), first = await mount(h(Experts, { rpc: host.rpc })), second = await mount(h(Experts, { rpc: host.rpc }))
  try {
    await choose(first.element.querySelector('select[aria-label="首选模型"]')!, JSON.stringify(['fixture', 'a']))
    await choose(second.element.querySelectorAll<HTMLSelectElement>('select[aria-label="首选模型"]')[1]!, JSON.stringify(['fixture', 'b']))
    await click(button(first.element, '保存分工')); await click(button(second.element, '保存分工'))
    assert.match(second.element.textContent!, /配置已被其他地方修改/)
    assert.equal(button(second.element, '保存分工').disabled, true)
    assert.equal(second.element.querySelectorAll<HTMLSelectElement>('select[aria-label="首选模型"]')[1]!.value, JSON.stringify(['fixture', 'b']))
    await click(button(second.element, '保存分工')); assert.equal(host.saves.length, 2)
    assert.equal(host.saves[0].sourceRevision, host.saves[1].sourceRevision)
    await click(button(second.element, '基于最新重新应用我的修改')); await click(button(second.element, '保存分工'))
    const after = await host.controller.read()
    assert.equal((after.routing.roles['executor-light'] as any).primary.model, 'a')
    assert.equal((after.routing.roles.executor as any).primary.model, 'b')
    assert.notEqual(host.saves[2].sourceRevision, host.saves[1].sourceRevision)
    // Another conflict offers explicit draft discard as well.
    await choose(first.element.querySelector('select[aria-label="首选模型"]')!, JSON.stringify(['fixture', 'c']))
    await click(button(first.element, '保存分工')); await click(button(first.element, '载入最新'))
    assert.equal(first.element.querySelector<HTMLSelectElement>('select[aria-label="首选模型"]')!.value, JSON.stringify(['fixture', 'a']))
    assert.doesNotMatch(first.element.textContent!, /配置已被其他地方修改/)
  } finally { await first.dispose(); await second.dispose() }
})

test('fallback fields forbid sparse/duplicate routes, compact removal and remove a newly preferred fallback', async () => {
  let latest: any
  function Editor() { const [entry, setEntry] = useState<any>({ kind: 'exact', primary: route('a'), fallback: [], onUnavailable: 'fallback' }); latest = entry; return h(ConsoleRoleEditor, { role: 'Executor', entry, models, disabled: false, onChange: setEntry }) }
  const ui = await mount(h(Editor))
  const select = (label: string) => ui.element.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
  try {
    assert.equal(select('备用 2').disabled, true)
    await choose(select('备用 2'), JSON.stringify(['fixture', 'c'])); assert.deepEqual(latest.fallback, [])
    await choose(select('备用 1'), JSON.stringify(['fixture', 'b'])); await choose(select('备用 2'), JSON.stringify(['fixture', 'c']))
    assert.equal(select('备用 3').querySelector<HTMLOptionElement>(`option[value='${JSON.stringify(['fixture', 'a'])}']`)!.disabled, true)
    await choose(select('备用 1'), ''); assert.deepEqual(latest.fallback, [route('c')])
    await choose(select('首选模型'), JSON.stringify(['fixture', 'c'])); assert.deepEqual(latest.fallback, [])
    await choose(select('备用 1'), JSON.stringify(['fixture', 'd'])); await choose(select('备用 1'), ''); assert.deepEqual(latest.fallback, [])
  } finally { await ui.dispose() }
})

test('Host stop receipt without previous renders, then native turn-error replaces the stop failure', async () => {
  const event = await hostStopFixture(), match = routeDefinition.match(event as any)!
  assert.deepEqual(match, { id: '1', role: 'start' }); assert.equal((event.data as any).previous, undefined)
  const started = routeDefinition.start!({} as any, { event } as any, {} as any)
  const ui = await mount(h(RouteTimeline, { node: { data: started } }))
  try { assert.match(ui.element.textContent!, /账号授权不可用/); assert.match(ui.element.textContent!, /fixture authorization rejected/); assert.doesNotMatch(ui.element.textContent!, /undefined/) } finally { await ui.dispose() }
  const terminal = routeDefinition.update!({ state: started } as any, { event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: 'fixture authorization rejected' } } } } } as any)
  const combined = await mount(h(React.Fragment, null, h(RouteTimeline, { node: { data: terminal } }), h(CompactTurnError, { node: { data: { code: 'AUTH', message: 'fixture authorization rejected' } } })))
  try { assert.equal(combined.element.querySelectorAll('.at-failure').length, 1) } finally { await combined.dispose() }
})

test('recovery.failure summaries/category/status reach every failure entry and localized classifications', async () => {
  const cases = [
    [{ code: 'TIMEOUT', message: 'fixture timed out' }, '等待模型内容超时'],
    [{ code: 'TRANSPORT', message: 'fixture socket closed' }, '连接中断'],
    [{ code: 'AUTH', status: 401, message: 'fixture rejected' }, '账号授权不可用'],
    [{ code: 'REQUEST_FAILED', status: 429, message: 'fixture limited' }, '服务商暂时限流'],
    [{ code: 'EMPTY_RESPONSE', message: 'fixture empty' }, '未收到模型答案'],
    [{ code: 'REQUEST_FAILED', message: 'quota exhausted' }, '可用额度不足'],
  ] as const
  for (const [input, label] of cases) {
    const f = failure(input), event = { version: 1 as const, sessionId: 'fixture', at: 1, turn: 1, step: 1, requested: route('a'), actual: route('a'), kind: 'stop', reasonCode: f.code, failure: f }
    const rpc = { call: async () => ({ ok: true, value: { sessions: [{ history: [event] }] } }) }
    const ui = await mount(h(React.Fragment, null, h(RuntimeCard, { row: { sessionId: 'fixture', recentFailure: event } }), h(RouteTimeline, { node: { data: { ...event, transitions: [event] } } }), h(RouteVisibility, { rpc, sessionId: 'fixture' })))
    await click(button(ui.element, '实际模型'))
    try { assert.equal(ui.element.querySelectorAll('.at-failure').length, 3); for (const card of ui.element.querySelectorAll('.at-failure')) { assert.match(card.textContent!, new RegExp(label)); assert.ok(card.textContent!.includes(f.summary)); assert.ok(card.textContent!.includes(f.category)); if (f.status) assert.match(card.textContent!, new RegExp(`HTTP ${f.status}`)) } } finally { await ui.dispose() }
  }
  const english = await mount(h(FailureCard, { failure: failure({ code: 'TIMEOUT' }), t: key => failureEn[key] }))
  try { assert.match(english.element.textContent!, /Timed out waiting/); assert.doesNotMatch(english.element.textContent!, /本轮/) } finally { await english.dispose() }
})

test('model picker merges sources and repeated selected route retains Effort; partial failure stays retryable', async () => {
  const selections: any[] = [], current = { provider: 'one', model: 'shared', reasoningEffort: 'low' }
  const groups = ['one', 'two'].map(id => ({ id, name: id, models: [{ id: 'shared', name: 'Shared', reasoning: { defaultEffort: 'high', efforts: [{ id: 'low' }, { id: 'high' }] } }] }))
  let retries = 0
  const ui = await mount(h(InstantModelPicker, { groups, current, pending: false, onSelect: async value => { selections.push(value) }, onCancel() {}, onReload() { retries++ }, failures: [{ id: 'broken', name: 'Broken Provider', message: 'directory unavailable' }] }))
  try {
    assert.equal(ui.element.querySelectorAll('.at-model-choice').length, 1)
    await click(ui.element.querySelector('.at-model-choice')!); assert.deepEqual(selections[0], current)
    await choose(ui.element.querySelector('select[aria-label="Shared 来源"]')!, 'two'); assert.equal(selections[1].provider, 'two')
    assert.match(ui.element.textContent!, /Broken Provider \(broken\) 加载失败/)
    await click(button(ui.element, '重试')); assert.equal(retries, 1)
  } finally { await ui.dispose() }
})

test('model directory open and reload catch rejected load promises', async () => {
  class ReceiverStore {
    state = { groups: [], failures: [], current: null, pending: null, status: 'idle' }
    getSnapshot() { return this.state }
    subscribe(_listener: () => void) { assert.ok(this.state); return () => {} }
  }
  const directory = { store: new ReceiverStore(), load: async () => { throw new Error('fixture load rejected') }, select: async () => ({ ok: true }) }
  const ui = await mount(h(ModelPicker, { sessionId: 'fixture', available: true, directory, registerOpen: () => () => {} }))
  try { await click(button(ui.element, '选择模型')); assert.match(ui.element.textContent!, /fixture load rejected/); await click(button(ui.element, '重试')); assert.match(ui.element.textContent!, /fixture load rejected/) } finally { await ui.dispose() }
})

test('route modal initializes focus, polls while visible, flags stale data and restores trigger focus on Esc/close', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const event = await hostStopFixture(), receipt = event.data as any
  let calls = 0, offline = false
  const rpc = { call: async () => { calls++; return offline ? { ok: false, error: { message: 'fixture offline' } } : { ok: true, value: { sessions: [{ actual: { dispatch: receipt.actual }, history: [receipt] }] } } } }
  const ui = await mount(h(RouteVisibility, { rpc, sessionId: 'fixture' })), trigger = button(ui.element, '实际模型')
  try {
    trigger.focus(); await click(trigger)
    assert.equal(ui.element.querySelector('dialog')!.getAttribute('data-modal'), 'true')
    assert.equal(document.activeElement, button(ui.element, '关闭'))
    assert.match(ui.element.textContent!, /fixture authorization rejected/); assert.doesNotMatch(ui.element.textContent!, /undefined/)
    const before = calls; offline = true
    await act(async () => { t.mock.timers.tick(3000) }); assert.equal(calls, before + 1); assert.match(ui.element.textContent!, /旧快照/)
    offline = false; await click(button(ui.element, '重试')); assert.doesNotMatch(ui.element.textContent!, /旧快照/)
    await act(async () => { ui.element.querySelector('dialog')!.dispatchEvent(new window.Event('cancel', { cancelable: true }) as any) })
    assert.equal(ui.element.querySelector('dialog'), null); assert.equal(document.activeElement, trigger)
    const closedCalls = calls; await act(async () => { t.mock.timers.tick(6000) }); assert.equal(calls, closedCalls)
    await click(trigger); await click(button(ui.element, '关闭')); assert.equal(document.activeElement, trigger)
  } finally { await ui.dispose() }
})


test('one terminal card retains same-step Host HTTP/category but never restores raw authentication text', async()=>{
 for(const auth of [false,true]){
  const host=failure(auth?{code:'AUTH',status:401,message:'raw authentication text must stay hidden'}:{code:'RATE_LIMIT',status:429,message:'fixture rate limit detail'})
  const event:any={version:1,sessionId:'fixture',at:1,turn:1,step:2,requested:route('a'),actual:route('a'),kind:'stop',reasonCode:host.code,failure:host,transitions:[],terminalError:true}
  const data=routeDefinition.buildLocationData!({state:event} as any,'turn',null)!
  assert.equal(data.key,'agent-teams-terminal-failure')
  const ui=await mount(h(React.Fragment,null,h(RouteTimeline,{node:{data:event}}),h(CompactTurnError,{node:{data:{step:2,code:host.code,message:auth?'Core sanitized authentication failure':'native limited'}},useTurnData:()=>data.value as any})))
  try{
   assert.equal(ui.element.querySelectorAll('.at-failure').length,1)
   assert.match(ui.element.textContent!,new RegExp(`HTTP ${auth?401:429}`));assert.ok(ui.element.textContent!.includes(host.category))
   if(auth){assert.match(ui.element.textContent!,/Core sanitized/);assert.doesNotMatch(ui.element.textContent!,/raw authentication text/)}
   else assert.match(ui.element.textContent!,/fixture rate limit detail/)
  }finally{await ui.dispose()}
 }
})
