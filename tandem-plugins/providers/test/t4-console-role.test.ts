import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire, register } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Route, DelegationView } from '../src/delegation.js';
import { DEFAULT_EXPERT_ROUTING } from '../src/delegation.js';
const require = createRequire(import.meta.url);
const runtimeRoot = dirname(require.resolve('@deepseek-ai/dsh-client-test-runtime/package.json'));
const nativeRequire = createRequire(resolve(runtimeRoot, '../../../package.json'));
const { JSDOM } = nativeRequire('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent']) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? dom.window : dom.window[key] });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });
dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
const library = nativeRequire('@testing-library/react');
const rendererRequire = createRequire(nativeRequire.resolve('@testing-library/react/package.json'));
process.env.VSP_TEST_REACT_ROOT = dirname(rendererRequire.resolve('react/package.json'));
await register(pathToFileURL(fileURLToPath(new URL('./client-css-loader.mjs', import.meta.url))).href);
const React = rendererRequire('react') as typeof import('react');
const { ConsoleRoleEditor } = await import('../src/client/console-role.tsx');
after(() => { library.cleanup(); dom.window.close(); });
const primary = { provider: 'openai-codex', model: 'gpt-6-astra', effort: 'high', fallback: null };
const exact = { provider: 'example-relay-gpt', model: 'gpt-6-astra', effort: null };
const sol = { provider: 'example-relay-gpt', model: 'gpt-6.1-sol', effort: null };
const view: DelegationView = { revision: 'fixture', config: DEFAULT_EXPERT_ROUTING, roles: [], issues: [], sync: { state: 'ready', codes: [] },
  models: [primary, exact, sol].map(route => ({ ...route, name: route.model, efforts: ['high'] })), fallbackPolicy: { gpt: { other: [exact] } } };

test('P1-01 actual role editor: changing an inherited target without toggling radio stages an active exact fallback', () => {
  let staged: Route | undefined;
  const rendered = library.render(React.createElement(ConsoleRoleEditor, { role: 'mentor', label: 'Mentor', description: '', route: primary, view, t: key => key, onCancel() {}, onApply: route => { staged = route; } }));
  const selector = rendered.container.querySelector('select[aria-label="fallback"]')!;
  assert.match(selector.textContent!, /同型号渠道/); assert.match(selector.textContent!, /更换模型/);
  assert.equal(rendered.container.querySelector('[role="radio"][aria-checked="true"]')?.textContent, 'high');
  library.fireEvent.change(selector, { target: { value: `${exact.provider}\0${exact.model}` } });
  library.fireEvent.click(library.screen.getByText('stageChanges'));
  assert.deepEqual(staged, { ...primary, fallback: exact, onUnavailable: 'fallback' });
  assert.equal(primary.fallback, null); // staging does not mutate the current persisted route
  rendered.unmount();
});

test('v2 dormant target is visibly inactive until a deliberate new editor selection', () => {
  const dormant: Route = { ...primary, fallback: sol };
  const rendered = library.render(React.createElement(ConsoleRoleEditor, { role: 'mentor', label: 'Mentor', description: '', route: dormant, view, t: key => key, onCancel() {}, onApply() { assert.fail('must not stage without an edit'); } }));
  assert.match(rendered.container.textContent!, /旧配置未启用/);
  const save = library.screen.getByText('stageChanges') as HTMLButtonElement;
  assert.equal(save.disabled, true);
  rendered.unmount();
});
