import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire, register, registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ReactElement } from 'react';
import type { QuotaCardsResponse, QuotaCardView, QuotaMetricView } from '../src/quota-types.js';
import { getQuotaStore } from '../src/client/quota-store.js';
import type { DelegationView, ExpertRouting } from '../src/delegation.js';
import { EXPERT_ROLES } from '../src/delegation.js';
import type { ModelPickerTranslate } from '../src/client/model-picker-locales.js';
import type { TextKey } from '../src/client/locales.js';
import type { WorkbenchKey } from '../src/client/workbench-locales.js';
import { readViewCache, writeViewCache } from '../src/client/view-cache.js';

type RpcResult = { ok: boolean; value?: unknown; error?: { code?: string } };
interface Rpc { call(channel: string, method: string, payload: unknown): Promise<RpcResult> }
interface RenderResult { container: HTMLElement; unmount(): void }
interface TestingLibrary {
  render(element: ReactElement): RenderResult;
  cleanup(): void;
  waitFor(callback: () => void): Promise<void>;
  fireEvent: { click(element: Element): boolean };
  act(callback: () => Promise<void>): Promise<void>;
  act(callback: () => void): void;
  screen: { getByText(text: string | RegExp): HTMLElement; getAllByRole(role: string): HTMLElement[] };
}
const delayMs = 100;

const require = createRequire(import.meta.url);
const runtimeRoot = dirname(require.resolve('@deepseek-ai/dsh-client-test-runtime/package.json'));
const dshRoot = resolve(runtimeRoot, '../../..');
const nativeRequire = createRequire(resolve(dshRoot, 'package.json'));
const { JSDOM } = nativeRequire('jsdom') as { JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis; close(): void } };
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
for (const [key, value] of Object.entries({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, sessionStorage: dom.window.sessionStorage, localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent,
})) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });
dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
const library = nativeRequire('@testing-library/react') as TestingLibrary;
const libraryRoot = nativeRequire.resolve('@testing-library/react/package.json');
const rendererRequire = createRequire(libraryRoot);
const reactRoot = dirname(rendererRequire.resolve('react/package.json'));
process.env.VSP_TEST_REACT_ROOT = reactRoot;
await register(pathToFileURL(fileURLToPath(new URL('./client-css-loader.mjs', import.meta.url))).href);
// The compiler uses built Client declarations. The DOM fixture needs the implementation.
const nativeToolCard = new URL('../../../packages/client/ui-tool/src/client/tool/toolviews/GenericToolCard.tsx', import.meta.url);
const nativeToolCardHook = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/GenericToolCard.tsx' ? nativeToolCard.href : specifier, context);
  },
});
const React = rendererRequire('react') as typeof import('react');
// Some host client sources compile with classic JSX outside their own Vitest aliases.
Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
const { ExpertPanel } = await import('../src/client/workbench.tsx');
const { ConsoleQuotas } = await import('../src/client/console-quotas.tsx');
const { Accounts } = await import('../src/client/index.tsx');
const { PortalReturnLink } = await import('../src/client/portal-return.tsx');

after(() => { nativeToolCardHook.deregister(); library.cleanup(); dom.window.close(); });
const identity = (key: string): string => key;
const modelT: ModelPickerTranslate = identity;
const workbenchT = (key: WorkbenchKey): string => key;
const accountT = (key: TextKey): string => key;
function expertView(name: string): DelegationView {
  const route = { provider: 'p', model: `${name}-model`, effort: 'medium', fallback: null };
  const roles = Object.fromEntries(EXPERT_ROLES.map(role => [role, route])) as ExpertRouting['roles'];
  return {
    revision: `rev-${name}`, issues: [], models: [{ provider: 'p', model: `${name}-model`, name: `${name} Model`, efforts: ['medium'] }],
    config: { version: 2, roles },
    roles: [{ id: 'executor', label: 'Implementation', access: 'write', intendedAccess: 'write', accessScope: 'guidance-only', teamPolicies: [] }],
    sync: { state: 'ready', codes: [] },
  };
}
interface Account { id?: string; label?: string; provider: string; method: 'oauth' | 'api-key' | 'external'; revision: number; connected: boolean; source?: string; detail?: string; localAvailable?: boolean; login?: unknown; catalogError?: string }
function account(): Account { return { id: 'acct', label: 'Cached DeepSeek', provider: 'deepseek', method: 'api-key', revision: 1, connected: true }; }
function quotaView(remaining = 23, checkedAt = Date.now(), overrides: Partial<QuotaCardView> = {}): QuotaCardsResponse {
  const metric: QuotaMetricView = { id: 'weekly', metricId: 'weekly', bindingId: 'b', connectorId: 'c', scope: { kind: 'account' }, sourceKind: 'upstream-subscription', updatedAt: checkedAt, fetchedAt: checkedAt, stale: false, provenance: 'reported', kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: remaining, window: { id: 'weekly', label: 'weekly' } };
  return { revision: 1, quotaRevision: 1, now: Date.now(), preferences: {}, cards: [{ id: 'acct', bindingId: 'b', provider: 'deepseek', name: 'Cached DeepSeek', sourceName: '', hidden: false, notificationsEnabled: false, state: 'ready', metrics: [metric], unbounded: [], ...overrides }] };
}
interface Delayed<T> { promise: Promise<T>; released: boolean; release(value: T): void }
function delayed<T>(value: T, ms: number): Delayed<T> {
  let release!: (value: T) => void; let timer: NodeJS.Timeout | undefined;
  const result: Delayed<T> = {
    released: false,
    release(next) { if (!result.released) { result.released = true; clearTimeout(timer); release(next); } },
    promise: new Promise<T>(resolve => { release = resolve; timer = setTimeout(() => result.release(value), ms); }),
  };
  return result;
}
function seededStorage() { library.cleanup(); dom.window.sessionStorage.clear(); }
function seedExpert(name: string): void { seededStorage(); writeViewCache('experts', expertView(name), Date.now() - 1_000); }
function renderExpert(rpc: Rpc): RenderResult {
  const consoleRpc: Rpc = { call: (channel, method, payload) => method === 'vsp-providers.quotaCards' ? Promise.resolve({ ok: true, value: { revision: 1, quotaRevision: 1, now: Date.now(), preferences: {}, cards: [] } }) : rpc.call(channel, method, payload) };
  return library.render(React.createElement(ExpertPanel, { rpc: consoleRpc, t: workbenchT, modelT, cache: {} }));
}
function seedAccounts(checkedAt: number): void {
  seededStorage();
  writeViewCache('accounts', [account()], Date.now() - 1_000);

}
function renderAccounts(rpc: Rpc): RenderResult { return library.render(React.createElement(Accounts, { rpc, t: accountT })); }
function openRow(container: HTMLElement): void { const toggle = container.querySelector('[aria-label^="rowActions"]'); assert.ok(toggle, 'the account row must expose its actions'); library.fireEvent.click(toggle); }
function report(page: string, beforeMs: number, afterMs: number): void {
  console.log(`slow-rpc-first-paint ${page} delayMs=${delayMs} uncachedMs=${beforeMs.toFixed(1)} cachedMs=${afterMs.toFixed(1)}`);
}

test('expert panel shows cached first paint before its slow delegation RPC settles', async () => {
  seedExpert('cached');
  const slow = delayed({ ok: true, value: expertView('live') }, delayMs);
  const rpc: Rpc = { call: async (_channel, method) => {
    assert.equal(method, 'vsp-providers.delegation'); return slow.promise;
  } };
  const started = performance.now(); const rendered = renderExpert(rpc); const cachedMs = performance.now() - started;
  assert.equal(rendered.container.textContent?.includes('cached Model'), true);
  assert.equal(slow.released, false, 'cached data must be visible before the slow request settles');
  await library.waitFor(() => { if (!rendered.container.textContent?.includes('live Model')) assert.fail('live model missing'); });
  const liveMs = performance.now() - started;
  report('expert', liveMs, cachedMs);
  await slow.promise; rendered.unmount();
});

test('usage page shows shared cached quota while status and quota refresh settle', async () => {
  seedAccounts(Date.now()); let initial = true;
  const slow = delayed({ ok: true, value: quotaView(41) }, delayMs);
  const rpc: Rpc = { call: async (_channel, method) => method === 'vsp-providers.status' ? { ok: true, value: [account()] } : method === 'vsp-providers.relayDirectory' ? { ok: true, value: [] } : initial ? { ok: true, value: quotaView(23) } : slow.promise };
  await getQuotaStore(rpc).read(); initial = false;
  const rendered = renderAccounts(rpc);
  assert.ok(rendered.container.textContent?.includes('23%'));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('41%')));
  rendered.unmount();
});

test('expert refresh failure retains the last successful timestamp and visible data', async () => {
  seededStorage(); let calls = 0;
  const rpc: Rpc = { call: async (_channel, method) => {
    assert.equal(method, 'vsp-providers.delegation');
    calls++;
    if (calls === 1) return { ok: true, value: expertView('successful') };
    return { ok: false, error: { code: 'requestFailed' } };
  } };
  const rendered = renderExpert(rpc);
  await library.waitFor(() => { if (!rendered.container.textContent?.includes('successful Model')) assert.fail('initial model missing'); });
  assert.equal(rendered.container.textContent?.includes('updated'), false);
  library.fireEvent.click(library.screen.getByText('refresh'));
  await library.waitFor(() => { assert.equal(library.screen.getAllByRole('alert').length >= 1, true); });
  assert.equal(rendered.container.textContent?.includes('successful Model'), true);
  assert.equal(rendered.container.textContent?.includes('updated'), true, 'the retained view must carry its last successful time');
  rendered.unmount();
});

test('usage refresh failure retains reading and original sample time', async () => {
  seededStorage(); let calls = 0;
  const rpc: Rpc = { call: async (_channel, method) => {
    if (method === 'vsp-providers.status') return { ok: true, value: [account()] };
    if (method === 'vsp-providers.relayDirectory') return { ok: true, value: [] };
    return ++calls === 1 ? { ok: true, value: quotaView() } : { ok: false, error: { code: 'network' } };
  } };
  const rendered = renderAccounts(rpc);
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('23%')));
  library.fireEvent.click(library.screen.getByText('refresh'));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('quotaUpdateFailed')));
  assert.ok(rendered.container.textContent?.includes('23%')); rendered.unmount();
});

test('authorization failure removes old reading when host invalidates it', async () => {
  seededStorage(); let calls = 0;
  const rpc: Rpc = { call: async (_channel, method) => {
    if (method === 'vsp-providers.status') return { ok: true, value: [account()] };
    if (method === 'vsp-providers.relayDirectory') return { ok: true, value: [] };
    return { ok: true, value: ++calls === 1 ? quotaView() : { ...quotaView(0, Date.now(), { metrics: [], state: 'unavailable', failure: 'auth-required' }), quotaRevision: 2 } };
  } };
  const rendered = renderAccounts(rpc); await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('23%')));
  library.fireEvent.click(library.screen.getByText('refresh'));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('quotaAuthRequired')));
  assert.equal(rendered.container.textContent?.includes('23%'), false); assert.equal(rendered.container.textContent?.includes('0%'), false); rendered.unmount();
});

test('relay renders typed estimate/equivalent and keeps password-only management form', async () => {
  seededStorage();
  const relay = { id: 'example-relay', provider: 'example-relay', method: 'api-key', revision: 1, connected: true, managementAvailable: true };
  const base = quotaView().cards[0].metrics[0] as Extract<QuotaMetricView, { kind: 'ratio' }>;
  const value = quotaView(0, Date.now(), { id: 'example-relay', provider: 'example-relay', metrics: [{ ...base, kind: 'balance', denomination: { unit: 'money', currency: 'USD' }, remaining: 199, provenance: 'estimated', equivalent: { value: 398, basis: 'Gemini' } }] });
  const rpc: Rpc = { call: async (_channel, method) => ({ ok: true, value: method === 'vsp-providers.status' ? [relay] : method === 'vsp-providers.relayDirectory' ? [] : value }) };
  const rendered = renderAccounts(rpc); await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('$199.00')));
  assert.ok(rendered.container.textContent?.includes('$398.00')); assert.ok(rendered.container.textContent?.includes('quotaEstimated'));
  openRow(rendered.container); library.fireEvent.click(library.screen.getByText('relayConfigureManagement'));
  assert.equal(rendered.container.querySelector('input')?.type, 'password'); rendered.unmount();
});

test('v2 editor renders nine English roles without tier controls and saves a single-route change', async () => {
  seededStorage(); const view = expertView('v2');
  view.config.roles.executor = { ...view.config.roles.executor, fallback: { provider: 'p', model: 'backup', effort: null } };
  let saved: any;
  const rpc: Rpc = { call: async (_channel, method, payload) => {
    if (method === 'vsp-providers.saveDelegation') { saved = payload; return { ok: true, value: { ...view, config: saved.config, revision: 'saved' } }; }
    return { ok: true, value: view };
  } };
  const rendered = renderExpert(rpc);
  await library.waitFor(() => assert.equal(rendered.container.querySelectorAll('article[role="button"]').length, 9));
  for (const name of ['Executor · Light', 'Executor', 'Mentor', 'Reviewer', 'Consultant', 'Writer', 'Frontend', 'Media', 'Computer']) assert.ok(rendered.container.textContent?.includes(name));
  assert.equal(rendered.container.querySelectorAll('select.vsp-expert-add').length, 0);
  assert.equal(rendered.container.textContent?.includes('defaultTier'), false);
  library.fireEvent.click(rendered.container.querySelector('article[aria-label="editRole Executor"]')!);
  const fallbackSelect = rendered.container.querySelector('select[aria-label="fallback"]')! as HTMLSelectElement;
  library.act(() => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!.call(fallbackSelect, '');
    fallbackSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  library.fireEvent.click(library.screen.getByText('stageChanges'));
  await library.act(async () => { library.fireEvent.click(library.screen.getByText('save')); });
  assert.ok(saved);
  assert.equal(saved.config.version, 2);
  assert.equal(saved.config.roles.executor.fallback, null);
  assert.equal(saved.config.roles.executor.default, undefined);
  assert.equal(saved.config.roles.executor.model, 'v2-model');
  rendered.unmount();
});

test('quota cards render stale balance with original sample time from shared store', async () => {
  seededStorage(); const sampled = 1700000000000;
  const base = quotaView().cards[0].metrics[0] as Extract<QuotaMetricView, { kind: 'ratio' }>;
  const value = quotaView(0, sampled, { metrics: [{ ...base, updatedAt: sampled, stale: true, staleReason: 'refresh-failed', kind: 'balance', denomination: { unit: 'money', currency: 'USD' }, remaining: 12 }] });
  const rpc: Rpc = { call: async () => ({ ok: true, value }) };
  await getQuotaStore(rpc).read();
  const view = library.render(React.createElement(ConsoleQuotas, { rpc, t: workbenchT }));
  assert.ok(view.container.textContent?.includes('quotaUpdateFailed')); assert.ok(view.container.textContent?.includes('12.00')); view.unmount();
});

test('unconfigured providers stay folded until expanded while connected and declared accounts remain visible', async () => {
  seededStorage();
  const items = [
    { id: 'empty', provider: 'empty', label: 'Empty provider', configured: false, connected: false },
    { id: 'declared', provider: 'declared', label: 'Declared models', configured: true, connected: false },
    { id: 'signed-in', provider: 'signed-in', label: 'Signed-in provider', configured: false, connected: true },
  ];
  const directory = items.map(item => ({ id: item.id, name: item.label, baseURL: `https://${item.id}.example`, accounts: [{ ...item, providerIds: [item.provider], channels: [], services: [], capabilities: [] }] }));
  const rpc: Rpc = { call: async (_channel, method) => {
    if (method === 'vsp-providers.relayDirectory') return { ok: true, value: directory };
    if (method === 'vsp-providers.status') return { ok: true, value: items.map(item => ({ ...item, method: 'external', revision: 1 })) };
    return { ok: true, value: { state: 'unavailable', checkedAt: Date.now(), windows: [] } };
  } };
  let configurationOpens = 0;
  const view = library.render(React.createElement(Accounts, { rpc, t: accountT, openConfiguration: async () => { configurationOpens++; } }));
  await library.waitFor(() => assert.ok(view.container.querySelector('[aria-controls="vsp-unconfigured-accounts"]')));
  const toggle = view.container.querySelector('[aria-controls="vsp-unconfigured-accounts"]')!;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(!view.container.textContent?.includes('Empty provider'));
  assert.ok(view.container.textContent?.includes('Declared models'));
  assert.ok(view.container.textContent?.includes('Signed-in provider'));
  library.fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(view.container.textContent?.includes('Empty provider'));
  library.fireEvent.click(library.screen.getByText('openProviderConfiguration'));
  assert.equal(configurationOpens, 1);
  library.fireEvent.click(toggle);
  assert.ok(!view.container.textContent?.includes('Empty provider'));
  view.unmount();
});


test('env-configured directory sources stay visible and unknown status is neutral without usage calls', async () => {
  seededStorage();
  const entries = [
    { id: 'env-route', provider: 'env-route', label: 'Environment account', configured: false, connected: true, connectionState: 'configured', source: 'env' },
    { id: 'unknown-route', provider: 'unknown-route', label: 'Uninspected account', configured: true, connected: false, connectionState: 'unknown' },
  ];
  const directory = entries.map(item => ({ id: item.id, name: item.label, baseURL: `https://${item.id}.example`, accounts: [{ ...item, providerIds: [item.provider], channels: [], services: [], capabilities: [] }] }));
  let usageCalls = 0;
  const rpc: Rpc = { call: async (_channel, method) => {
    if (method === 'vsp-providers.status') return { ok: true, value: entries.map(item => ({ ...item, method: 'external', revision: 1, usageAvailable: false })) };
    if (method === 'vsp-providers.relayDirectory') return { ok: true, value: directory };
    if (method === 'vsp-providers.usage') usageCalls++; return { ok: true, value: { ...quotaView(), cards: [] } };
  } };
  const view = renderAccounts(rpc);
  await library.waitFor(() => assert.ok(view.container.textContent?.includes('connectionUnknown')));
  assert.ok(view.container.textContent?.includes('Environment account'));
  assert.ok(view.container.textContent?.includes('configured'));
  assert.ok(!view.container.textContent?.includes('disconnected'));
  assert.equal(view.container.querySelector('[aria-controls="vsp-unconfigured-accounts"]'), null);
  assert.equal(usageCalls, 0);
  library.fireEvent.click(library.screen.getByText('refresh'));
  await library.waitFor(() => assert.equal(usageCalls, 0));
  view.unmount();
});

test('expert dropdown formats raw model/provider IDs, preserves custom names and exact option values', async () => {
  seededStorage(); const view = expertView('display');
  view.models = [
    { provider: 'example-relay-gpt', model: 'gpt-6.1-sol', name: 'gpt-6.1-sol', efforts: [] },
    { provider: 'deepseek-official', model: 'deepseek-flash', name: '人工 Flash', efforts: [] },
  ];
  view.config.roles.executor = { provider: 'example-relay-gpt', model: 'gpt-6.1-sol', effort: null, fallback: null };
  const rendered = renderExpert({ call: async () => ({ ok: true, value: view }) });
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('GPT 6.1 Sol')));
  library.fireEvent.click(rendered.container.querySelector('[aria-label="editRole Executor"]')!);
  const select = rendered.container.querySelector<HTMLSelectElement>('select[aria-label="primaryModel"]');
  assert.ok(select);
  assert.deepEqual([...select.options].map(option => option.textContent), ['GPT 6.1 Sol · Example Relay GPT', '人工 Flash · DeepSeek · API']);
  assert.equal(select.value, 'example-relay-gpt\0gpt-6.1-sol');
  assert.equal(rendered.container.textContent?.includes('gpt-6.1-sol'), false);
  rendered.unmount();
});

test('quota console formats providers while retaining user-owned card names', async () => {
  seededStorage();
  const rpc: Rpc = { call: async () => ({ ok: true, value: quotaView(23, Date.now(), { id: 'quota-display', provider: 'openai-codex', name: '我的额度卡' }) }) };
  const rendered = library.render(React.createElement(ConsoleQuotas, { rpc, t: workbenchT }));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('ChatGPT · Codex')));
  assert.ok(rendered.container.textContent?.includes('我的额度卡'));
  assert.equal(rendered.container.textContent?.includes('openai-codex'), false);
  rendered.unmount();
});

function changeField(element: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = element.tagName === 'SELECT' ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  library.act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
    element.dispatchEvent(new dom.window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
test('mixed balance/ratio/usage cards keep scope/unit/window and distinguish unavailable from unlimited and zero', async () => {
  seededStorage(); const base = quotaView().cards[0].metrics[0] as Extract<QuotaMetricView, { kind: 'ratio' }>;
  const value = quotaView(0, Date.now(), { metrics: [
    { ...base, id: 'zero', remainingPercent: 0, updatedAt: null, stale: true },
    { ...base, id: 'usd', kind: 'balance', denomination: { unit: 'money', currency: 'USD' }, remaining: 12 },
    { ...base, id: 'cny', kind: 'balance', denomination: { unit: 'money', currency: 'CNY' }, remaining: 30, scope: { kind: 'token' } },
    { ...base, id: 'usage', kind: 'usage', sourceKind: 'spend', denomination: { unit: 'tokens' }, used: 2400000, coverage: 'gateway-only' },
  ] });
  value.cards.push({ ...value.cards[0], id: 'no-query', name: 'No Query', state: 'unavailable', metrics: [], failure: 'not-reported' });
  value.cards.push({ ...value.cards[0], id: 'unlimited', name: 'Unlimited', metrics: [], unbounded: [{ metricId: 'u', scopeKind: 'token', updatedAt: null, stale: true }] });
  const rpc: Rpc = { call: async () => ({ ok: true, value }) };
  const rendered = library.render(React.createElement(ConsoleQuotas, { rpc, t: workbenchT }));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('2,400,000 tokens')));
  assert.ok(rendered.container.textContent?.includes('quotaScope_token')); assert.ok(rendered.container.textContent?.includes('quotaScope_account'));
  assert.ok(rendered.container.textContent?.includes('quotaCoverage_gateway-only')); assert.ok(rendered.container.textContent?.includes('quotaSampleUnknown')); assert.ok(rendered.container.textContent?.includes('quotaResetMissing'));
  assert.ok(rendered.container.querySelector('[data-vsp-quota="acct"]')?.textContent?.includes('0%'));
  assert.ok(rendered.container.querySelector('[data-vsp-quota="no-query"]')?.textContent?.includes('quotaUnavailable'));
  assert.equal(rendered.container.querySelector('[data-vsp-quota="no-query"]')?.textContent?.includes('0%'), false);
  assert.ok(rendered.container.querySelector('[data-vsp-quota="unlimited"]')?.textContent?.includes('quotaUnbounded'));
  assert.equal(rendered.container.querySelector('[data-vsp-quota="unlimited"]')?.textContent?.includes('100%'), false);
  assert.equal(rendered.container.querySelectorAll('[data-quota-kind="usage"]').length, 1); rendered.unmount();
});
test('typed preference save preserves other bindings and uses a window-specific ratio threshold', async () => {
  seededStorage(); let saved: any;
  const other = { bindingId: 'other', metricId: 'money', threshold: { kind: 'balance', below: 88, denomination: { unit: 'money', currency: 'CNY' } } };
  const rpc: Rpc = { call: async (_channel, method, payload) => {
    if (method === 'vsp-providers.quotaPreferences') return { ok: true, value: { revision: 4, preferences: [other] } };
    if (method === 'vsp-providers.saveQuotaPreferences') { saved = payload; return { ok: true, value: saved }; }
    return { ok: true, value: quotaView() };
  } };
  const rendered = library.render(React.createElement(ConsoleQuotas, { rpc, t: workbenchT }));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('23%')));
  library.fireEvent.click(library.screen.getByText('edit'));
  await library.waitFor(() => assert.equal(rendered.container.querySelector('button.vsp-primary')?.hasAttribute('disabled'), false));
  changeField(rendered.container.querySelector('select')!, 'weekly');
  changeField(rendered.container.querySelector('input[type="number"]')!, '35');
  library.fireEvent.click(library.screen.getByText('save'));
  await library.waitFor(() => assert.ok(saved)); assert.equal(saved.revision, 4); assert.deepEqual(saved.preferences[0], other);
  assert.deepEqual(saved.preferences[1].threshold, { kind: 'ratio', belowPercent: 35, windowId: 'weekly' }); rendered.unmount();
});
test('pending CPA form delegates arbitrary configured route account validity to backend', async () => {
  seededStorage(); let saved: any;
  const rpc: Rpc = { call: async (_channel, method, payload) => {
    if (method === 'vsp-providers.quotaBindings') return { ok: true, value: { revision: 7, bindings: [{ id: 'b', cardId: 'acct', accountName: 'CPA', pairing: 'pending', candidates: [{ id: 'opaque-selection', name: 'Configured account' }] }] } };
    if (method === 'vsp-providers.saveQuotaBinding') { saved = payload; return { ok: true, value: {} }; }
    return { ok: true, value: quotaView(23, Date.now(), { pairing: 'pending' }) };
  } };
  const rendered = library.render(React.createElement(ConsoleQuotas, { rpc, t: workbenchT }));
  await library.waitFor(() => assert.ok(rendered.container.textContent?.includes('quotaPairRequired')));
  library.fireEvent.click(library.screen.getByText('quotaPair'));
  await library.waitFor(() => assert.ok(rendered.container.querySelector('select')));
  assert.equal(rendered.container.querySelector('form button:not([type="button"])')?.hasAttribute('disabled'), true);
  changeField(rendered.container.querySelector('input')!, '  Configured:Primary-A  '); changeField(rendered.container.querySelector('select')!, 'opaque-selection');
  library.fireEvent.click(rendered.container.querySelector('form button:not([type="button"])')!);
  await library.waitFor(() => assert.ok(saved)); assert.deepEqual(saved, { revision: 7, bindingId: 'b', routeAccount: 'Configured:Primary-A', candidateId: 'opaque-selection' });
  assert.equal(JSON.stringify(saved).includes('externalAccountRef'), false); rendered.unmount();
});

test('accounts and console share one quota request and both receive manual refresh', async () => {
  seededStorage(); let quotaCalls = 0;
  const rpc: Rpc = { call: async (_channel, method) => {
    if (method === 'vsp-providers.status') return { ok: true, value: [account()] };
    if (method === 'vsp-providers.relayDirectory') return { ok: true, value: [] };
    quotaCalls++; return { ok: true, value: { ...quotaView(quotaCalls === 1 ? 23 : 42), quotaRevision: quotaCalls } };
  } };
  const rendered = library.render(React.createElement(React.Fragment, null, React.createElement(Accounts, { rpc, t: accountT }), React.createElement(ConsoleQuotas, { rpc, t: workbenchT })));
  await library.waitFor(() => assert.equal(rendered.container.querySelectorAll('[data-quota-kind="ratio"]').length, 2));
  assert.equal(quotaCalls, 1);
  library.fireEvent.click(library.screen.getByText('quotaRefreshAll'));
  await library.waitFor(() => { const texts = [...rendered.container.querySelectorAll('[data-quota-kind="ratio"]')].map(element => element.textContent); assert.equal(texts.filter(text => text?.includes('42%')).length, 2); });
  assert.equal(quotaCalls, 2); rendered.unmount();
});

test('F03 portal return link uses arbitrary configured origin, URL and optional label', async () => {
  seededStorage(); const calls: string[] = [];
  const rpc: Rpc = { call: async (_channel, method) => { calls.push(method); return { ok: true, value: { ui: { portal: { visibleOrigins: ['https://tenant.example:19443'], returnUrl: 'https://portal.example/app?view=teams', label: 'Return to workspace' } } } }; } };
  const rendered = library.render(React.createElement(PortalReturnLink, { rpc, wide: true, origin: 'https://tenant.example:19443', fallbackLabel: 'Back' }));
  await library.waitFor(() => assert.ok(rendered.container.querySelector('a')));
  assert.deepEqual(calls, ['vsp-providers.clientConfig']);
  const anchor = rendered.container.querySelector('a')!;
  assert.equal(anchor.href, 'https://portal.example/app?view=teams'); assert.equal(anchor.textContent, '← Return to workspace'); assert.equal(anchor.getAttribute('aria-label'), 'Return to workspace'); rendered.unmount();
});
test('F03 portal navigation stays absent without config, for another origin or for unsafe public URLs', async () => {
  for (const ui of [undefined, {}, { portal: { visibleOrigins: ['https://other.example'], returnUrl: 'https://portal.example/' } }, { portal: { visibleOrigins: ['https://tenant.example'], returnUrl: 'javascript:alert(1)' } }, { portal: { visibleOrigins: ['https://tenant.example'], returnUrl: 'https://user:password@portal.example/' } }, { portal: { visibleOrigins: ['https://tenant.example'], returnUrl: 'https://portal.example/?access_token=value' } }]) {
    seededStorage(); let calls = 0;
    const rpc: Rpc = { call: async () => { calls++; return { ok: true, value: { ui } }; } };
    const rendered = library.render(React.createElement(PortalReturnLink, { rpc, wide: false, origin: 'https://tenant.example', fallbackLabel: 'Back' }));
    await library.waitFor(() => assert.equal(calls, 1)); assert.equal(rendered.container.querySelector('a'), null); rendered.unmount();
  }
});

test('P1 console renders AGY unknown quota without edit, hide, per-card refresh or fabricated numbers', async () => {
  seededStorage();
  const { agyQuotaUnknown } = await import('../src/agy-quota.js');
  const response: QuotaCardsResponse = { revision: 1, quotaRevision: 1, now: Date.now(), preferences: {}, cards: [agyQuotaUnknown()] };
  const calls: string[] = [];
  const rpc: Rpc = { async call(_channel, method) { calls.push(method); return { ok: true, value: response }; } };
  const rendered = library.render(React.createElement(ConsoleQuotas, { rpc, t: workbenchT }));
  try {
    await library.waitFor(() => assert.ok(rendered.container.querySelector('[data-vsp-quota="agy-acp"]')));
    const card = rendered.container.querySelector('[data-vsp-quota="agy-acp"]')!;
    assert.match(card.textContent!, /agyQuotaUnknown/); assert.match(card.textContent!, /quotaUnavailable/);
    assert.equal(card.querySelectorAll('button,input').length, 0);
    assert.doesNotMatch(card.textContent!, /quotaThreshold|%/);
    assert.deepEqual(calls, ['vsp-providers.quotaCards']);
  } finally { rendered.unmount(); }
});
