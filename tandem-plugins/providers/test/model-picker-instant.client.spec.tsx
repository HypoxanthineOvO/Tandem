// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openOverlayCount } from '@deepseek-ai/dsh-client-ui-primitives';
import { InstantModelPicker } from '../src/client/model-picker-instant.js';
import { pickerFailureOf } from '../src/client/model-picker.js';
import { modelPickerEn, modelPickerZh } from '../src/client/model-picker-locales.js';
import { buildCanonicalGroups, defaultModelPreferences, sourceKey, type ModelSelection } from '../src/client/model-catalog.js';

const levels = { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' };
const groups = buildCanonicalGroups([
  { id: 'devin', name: 'Devin', models: [{ id: 'gemini-4-argon', name: 'Gemini Argon', reasoning: levels }] },
  { id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-4-argon', name: 'Gemini Argon', reasoning: levels }] },
  { id: 'openai-codex', name: 'Codex', models: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', reasoning: levels }] },
  { id: 'custom-provider', name: 'Custom route', models: [{ id: 'custom-model', name: 'Custom Model' }] },
]);
const current: ModelSelection = { provider: 'devin', model: 'gemini-4-argon', reasoningEffort: 'low' };
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function(this: HTMLDialogElement) { this.open = false; } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function mount(extra: Partial<React.ComponentProps<typeof InstantModelPicker>> = {}) {
  const apply = vi.fn(async () => {}), cancel = vi.fn();
  const view = render(<InstantModelPicker groups={groups} current={current} preferences={defaultModelPreferences()} onConfirm={apply} onCancel={cancel} {...extra} />);
  return { apply, cancel, view };
}
describe('single-panel native model selection', () => {
  it('selects a model immediately, keeps the panel open, and offers single provider as a clickable menu without spurious writes', async () => {
    const { apply } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'GPT 6.1 Sol', exact: true }));
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith({ provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'low' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    const sourceTrigger = screen.getByRole('button', { name: '调用渠道' });
    expect(sourceTrigger.textContent).toBe('Codex');
    await waitFor(() => expect((sourceTrigger as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(sourceTrigger);
    expect(screen.getByRole('menu')).toBeTruthy();
    const items = screen.getAllByRole('menuitemradio');
    expect(items).toHaveLength(1);
    expect(items[0]?.getAttribute('aria-checked')).toBe('true');
    expect(items[0]?.textContent).toBe('Codex');
    fireEvent.click(items[0]!);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(sourceTrigger);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('确认切换')).toBeNull();
  });
  it('preserves two wire routes when matching labels and efforts do not establish an alias', () => {
    const aliases = groups.map(group => group.company !== 'Google' ? group : { ...group, sources: [...group.sources, { ...group.sources.find(route => route.provider === 'devin')!, key: sourceKey('devin', 'Google/gemini-4-argon'), model: { id: 'Google/gemini-4-argon', name: 'Gemini Argon', reasoning: levels } }] });
    mount({ groups: aliases });
    fireEvent.click(screen.getByRole('button', { name: '调用渠道' }));
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(3);
    const devinRoutes = screen.getAllByRole('menuitemradio', { name: /^Devin ·/ });
    expect(new Set(devinRoutes.map(route => route.textContent)).size).toBe(2);
  });
  it('uses saved effort and source for another model without an intermediate confirmation', async () => {
    const preferences = defaultModelPreferences();
    preferences.sources['gemini-4-argon'] = sourceKey('antigravity', 'gemini-4-argon');
    preferences.efforts[sourceKey('antigravity', 'gemini-4-argon')] = 'high';
    const { apply } = mount({ current: { provider: 'openai-codex', model: 'gpt-6.1-sol' }, preferences });
    fireEvent.click(screen.getByRole('button', { name: 'Gemini 4 Argon', exact: true }));
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith({ provider: 'antigravity', model: 'gemini-4-argon', reasoningEffort: 'high' }));
  });
  it('offers one segment per real effort level and commits a click once (C-09)', async () => {
    const { apply } = mount();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(tab => tab.textContent)).toEqual(['低', '高']);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tabs[1]!);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply).toHaveBeenLastCalledWith({ ...current, reasoningEffort: 'high' });
  });
  it('keeps the last accepted model while selection is pending and restores effort on failure', async () => {
    let reject!: (error: Error) => void;
    const apply = vi.fn(() => new Promise<void>((_, no) => { reject = no; }));
    mount({ onConfirm: apply });
    fireEvent.click(screen.getByRole('tab', { name: '高' }));
    expect(screen.getByRole('button', { name: 'Gemini 4 Argon', exact: true }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('tab', { name: '高' })).toHaveProperty('disabled', true);
    await act(async () => { reject(new Error('Host rejected this model')); });
    // Raw Host text stays out of the alert sentence; it is only in the collapsed, copyable details (H-5, P1-11).
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('切换失败');
    expect(alert.textContent).not.toContain('Host rejected this model');
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(screen.getByRole('alert').textContent).toContain('Host rejected this model');
    expect(screen.getByRole('tab', { name: '低' }).getAttribute('aria-selected')).toBe('true');
  });
  it('disables locked candidates with the Host reason and shows the lock banner; effort stays changeable', () => {
    mount({ route: {
      status: 'ready', notice: null, selection: null,
      constraints: {
        revision: 'r1', canChangeModel: false, canChangeProvider: false,
        locks: [{ axis: 'model', reasonCode: 'inherited', inheritedFromSessionId: 'parent' }],
        candidates: [{ provider: 'openai-codex', model: 'gpt-6.1-sol', available: false, reasonCode: 'locked', lock: { axis: 'model', reasonCode: 'inherited' } }],
      },
    } });
    expect(screen.getByRole('note').textContent).toContain('模型已固定');
    expect(screen.getByRole('note').textContent).toContain('继承自上级会话');
    const blocked = screen.getByRole('button', { name: /GPT 6\.1 Sol/ });
    expect(blocked).toHaveProperty('disabled', true);
    expect(blocked.getAttribute('aria-label')).toContain('模型已固定');
    expect(screen.getByRole('tab', { name: '高' })).toHaveProperty('disabled', false);
  });
  it('uses dynamic company/model data, searches across company filters, and omits unsupported effort', async () => {
    const { apply } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI', exact: true }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Custom Model' } });
    fireEvent.click(screen.getByRole('button', { name: 'Custom Model', exact: true }));
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith({ provider: 'custom-provider', model: 'custom-model' }));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByText('Custom route')).toBeTruthy();
  });
  it('closes provider menu on Escape before closing the parent dialog', () => {
    const { cancel } = mount();
    fireEvent.click(screen.getByRole('button', { name: '调用渠道' }));
    const menu = screen.getByRole('menu'); fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull(); expect(cancel).not.toHaveBeenCalled();
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it('never substitutes a favorite for a missing current model or guesses its effort', () => {
    mount({ current: { provider: 'gone', model: 'Old custom model', reasoningEffort: 'ultra' } });
    expect(screen.getByText('Old custom model')).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('button', { name: '调用渠道' })).toBeNull();
  });
  it('renders legacy off/default effort truthfully, independently of remembered high', () => {
    const preferences = defaultModelPreferences(); preferences.efforts[sourceKey('devin', 'gemini-4-argon')] = 'high';
    mount({ current: { ...current, reasoningEffort: 'off' }, preferences });
    expect(screen.getAllByRole('tab').every(tab => tab.getAttribute('aria-selected') !== 'true')).toBe(true);
    expect(screen.getByText('关闭')).toBeTruthy();
  });
  it('allows selecting before the first turn when current is empty', async () => {
    const { apply } = mount({ current: null });
    fireEvent.click(screen.getByRole('button', { name: 'GPT 6.1 Sol', exact: true }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  });
  it('shows an inherited route lock as localized text with the owner link and raw codes only in details (P1-11)', async () => {
    const openParent = vi.fn();
    const failure = pickerFailureOf({ kind: 'route-locked', code: 'session/route-locked', message: 'route locked by ancestor',
      lock: { axis: 'provider', reasonCode: 'inherited', inheritedFromSessionId: 'parent-7' } }, key => modelPickerZh[key]);
    mount({ onConfirm: vi.fn(async () => { throw failure; }), onOpenParentSettings: openParent });
    fireEvent.click(screen.getByRole('button', { name: 'GPT 6.1 Sol', exact: true }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('已锁定服务商');
    expect(alert.textContent).toContain('继承自上级会话');
    expect(alert.textContent).not.toContain('session/route-locked');
    expect(alert.textContent).not.toContain('routeLocked');
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(screen.getByRole('alert').textContent).toContain('session/route-locked');
    expect(screen.getByRole('alert').textContent).toContain('inheritedFromSessionId: parent-7');
    fireEvent.click(screen.getByRole('button', { name: '在上级会话设置中修改' }));
    expect(openParent).toHaveBeenCalledWith('parent-7');
  });
  it('localizes a local lock in English without the owner link (P1-11)', () => {
    const failure = pickerFailureOf({ kind: 'route-locked', code: 'session/route-locked', message: '', lock: { axis: 'model', reasonCode: 'local' } }, key => modelPickerEn[key]);
    expect(failure.text).toBe(`${modelPickerEn.routeLocked} · ${modelPickerEn.lockedModel} · ${modelPickerEn.reasonLocal}`);
    expect(failure.parentSessionId).toBeUndefined();
    expect(pickerFailureOf({ kind: 'unconfirmed', code: 'session/persistence-uncertain', message: 'x' }, key => modelPickerEn[key]).text).toBe(modelPickerEn.selectionUnconfirmed);
  });
  it('registers the source list as a child of the picker dialog: opening it keeps the dialog, closing it leaves the dialog (P1-10)', () => {
    const onCancel = vi.fn();
    mount({ onCancel });
    const base = openOverlayCount(document);
    fireEvent.click(screen.getByRole('button', { name: '调用渠道' }));
    expect(openOverlayCount(document)).toBe(base + 1);
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '调用渠道' }));
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
    expect(openOverlayCount(document)).toBe(base);
    expect(onCancel).not.toHaveBeenCalled();
  });
});
