// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Service } from '@deepseek-ai/cordis';
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime';
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client';
import { ModelDirectoryResolver } from '@deepseek-ai/dsh-client-ui-model-selection/client';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { installModelPicker } from '../src/client/model-picker.js';
import { defaultModelPreferences, type ModelSelection } from '../src/client/model-catalog.js';
import type { ModelPreferencesDocument } from '../src/client/model-picker-preferences.js';

// Styling has its own real-browser checks. Preserve the production component,
// installer, SlotRegistry, scoped renderer and generated selector hooks here.
vi.mock('../src/client/model-picker.css', () => ({ default: '' }));
vi.mock('../src/client/model-picker-instant.css', () => ({ default: '' }));

beforeEach(() => {
  // jsdom has the element but not the browser's modal methods.
  for (const [name, value] of Object.entries({ showModal(this: HTMLDialogElement) { this.open = true; }, close(this: HTMLDialogElement) { this.open = false; } })) {
    const original = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name);
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value });
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLDialogElement.prototype, name, original);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
    });
  }
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('model picker through the native session renderer', () => {
  it('occupies the real model seat, observes native hooks, confirms once, and restores the fallback on unload', async () => {
    const runtime = await SlotTestRuntime.create();
    onTestFinished(() => runtime.dispose());
    const sessionId = SessionId('vsp-model-picker-main');
    await runtime.sessions.add({ id: sessionId });
    const session = runtime.sessions.retainFor(runtime.ctx, sessionId);
    // This harness has no Host control-stream ingress; route read-back frames
    // to its test-owned projection source, as ClientSessions does in production.
    Object.defineProperty(runtime.ctx.sessions, 'handleControlFrame', { value: (frame: { sessionId: string; key: string; value: unknown }) => {
      runtime.sessions.behavior(frame.sessionId).projections.set(frame.key, frame.value);
    } });
    const reasoning = { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' };
    const initialSelection: ModelSelection = { provider: 'devin', model: 'gpt-6-1-sol', reasoningEffort: 'low' };
    const catalog = {
      default: initialSelection,
      groups: [
        { id: 'devin', name: 'Devin', models: [{ id: 'gpt-6-1-sol', name: 'GPT 6.1 Sol', reasoning }] },
        { id: 'openai-codex', name: 'ChatGPT · Codex', models: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', reasoning }] },
        { id: 'anthropic', name: 'Claude · CPA', models: ['claude-opus-5-5', 'cpa1/claude-opus-5-5', 'cpa5/claude-opus-5-5'].map(id => ({ id, name: id, reasoning })) },
        { id: 'example-relay', name: 'example-relay', models: [{ id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon Medium', reasoning }] },
        { id: 'custom', name: 'Custom', models: [{ id: 'unknown_Model.v2', name: 'My Model', reasoning }] },
      ],
      failures: [], routableProviders: ['devin', 'openai-codex'],
    };
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: null, next: initialSelection });
    let serverSelection = initialSelection;
    let readSeq = 50;
    const readProjection = vi.fn(async () => ({ ok: true as const, value: { kind: 'sequenced' as const, asOfSeq: readSeq++, values: { modelSelection: { lastUsed: null, next: serverSelection } } } }));
    // The native session/selectModel channel must never be used by this picker (IB-2).
    const select = vi.fn(async () => ({ ok: true as const, value: undefined }));
    let selectionRevision = 7;
    const constraints = { sessionId, revision: 'c1', local: { lockProvider: false, lockModel: false, allowDifferentSummaryModel: true }, effective: { allowChannelFallback: true, allowFallback: true, allowDifferentSummaryModel: true }, locks: [], canChangeModel: true, canChangeProvider: true, applyBoundary: 'next-request' as const };
    const selectionView = () => ({ sessionId, selectionRevision, constraintRevision: 'c1', selection: { next: serverSelection, lastUsed: null }, pendingActivation: false, applyBoundary: 'next-request' as const });
    // Intent writes: the first call fails in transport to prove readback without a second channel.
    let failTransport = false;
    let failSelectionRead = false;
    const intent = vi.fn(async (_channel: string, method: string, payload: Record<string, unknown>) => {
      if (method !== 'vsp-providers.selectModelIntent') throw new Error('Unexpected RPC');
      if (failTransport) { failTransport = false; throw new Error('socket closed'); }
      const { provider, model, reasoningEffort } = payload as unknown as ModelSelection;
      serverSelection = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
      selectionRevision += 1;
      return { ok: true as const, value: selectionView() };
    });
    // A separate provider fiber matters: root-provided test services are
    // implicitly visible to descendants and would mask a missing inject.
    await runtime.mount({ apply(ctx) {
      ctx.provide('remote.subagents', { selectModelByUser: vi.fn() });
      ctx.provide('remote.session', {
        modelCatalog: vi.fn(async () => ({ ok: true as const, value: catalog })), selectModel: select, projections: readProjection,
        getConversationConstraints: vi.fn(async () => ({ ok: true as const, value: constraints })),
        getModelSelection: vi.fn(async () => failSelectionRead
          ? { ok: false as const, error: { code: 'gateway/internal', message: 'read offline', details: {} } }
          : { ok: true as const, value: selectionView() }),
      });
    } });
    // TestRemote supplies endpoint answers; the production Service tracing
    // contract makes remote.session enforce the caller's declared inject list.
    Object.defineProperty(runtime.remote, Service.tracker, { value: { associate: 'remote', property: 'ctx' } });
    await runtime.mount(ModelDirectoryResolver);
    const locale = new LocaleRuntime(runtime.ctx);
    locale.setLocale('zh');
    runtime.ctx.provide('locale', locale);
    runtime.ctx.provide('connection', { rpc: { call: intent } });
    let preferenceDocument: ModelPreferencesDocument = { revision: 0, value: defaultModelPreferences() };
    const savePreferences = vi.fn(async (document: ModelPreferencesDocument) => {
      preferenceDocument = { revision: document.revision + 1, value: document.value };
      return preferenceDocument;
    });
    const persistence = { load: vi.fn(async () => preferenceDocument), save: savePreferences };

    await runtime.root.declare({
      'conversation.input.model': { kind: 'single', scope: 'session' },
    }, ({ renderSlot, SessionProvider }) => <SessionProvider session={session}>
      {renderSlot('conversation.input.model', { locked: false })}
    </SessionProvider>);
    await runtime.mount({ inject: ['slots'], apply(ctx) {
      ctx.slots.inject('conversation.input.model', () => ctx.slots.register({ name: 'conversation.input.model' }, () => <button type="button">Native model fallback</button>));
    } });
    const view = runtime.renderRoot();
    expect(screen.getByRole('button', { name: 'Native model fallback' })).toBeTruthy();
    const picker = await runtime.mount({ apply(ctx) { installModelPicker(ctx, persistence); } });
    await waitFor(() => { expect(view.container.querySelector('.vsp-model-trigger')).toBeTruthy(); });
    expect(screen.queryByRole('button', { name: 'Native model fallback' })).toBeNull();
    expect(view.container.querySelector('.vsp-model-trigger')?.textContent).toContain('low');

    // Before opening the chooser, the directory is empty: normalize the projection itself.
    for (const [provider, model, name] of [
      ['anthropic', 'cpa1/claude-opus-5-5', 'Claude Opus 5.5'],
      ['anthropic', 'cpa4/claude-opus-5-5', 'Claude Opus 5.5'],
      ['anthropic', 'cpa5/claude-opus-5-5', 'Claude Opus 5.5'],
      ['example-relay', 'gemini-4-argon-medium', 'Gemini 4 Argon'],
    ]) {
      const current = { provider, model, reasoningEffort: 'medium' };
      await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: current, next: current });
      expect(view.container.querySelector('.vsp-model-trigger > span')?.textContent).toBe(name);
      expect(view.container.querySelector('.vsp-model-trigger > small')?.textContent).toBe(' · medium');
    }

    // A real directory subscription must update the winning seat, not abdicate.
    serverSelection = { ...initialSelection, reasoningEffort: 'high' };
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: null, next: serverSelection });
    expect(view.container.querySelector('.vsp-model-trigger')?.textContent).toContain('high');
    expect(screen.queryByRole('button', { name: 'Native model fallback' })).toBeNull();
    const trigger = view.container.querySelector<HTMLButtonElement>('.vsp-model-trigger')!;
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.pointerDown(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(trigger);
    await waitFor(() => { expect(screen.getByRole('button', { name: '移出常用 GPT 6.1 Sol' })).toHaveProperty('disabled', false); });
    fireEvent.click(screen.getByRole('button', { name: '移出常用 GPT 6.1 Sol' }));
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'GPT 6.1 Sol', exact: true })).toBeNull(); });
    expect(savePreferences).toHaveBeenCalledTimes(1);
    expect(preferenceDocument.value.starred).not.toContain('gpt-6-1-sol');
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '关闭模型选择器', exact: true }));

    // /model uses the same slot and preserves immediate select/read-back behavior.
    act(() => { (runtime.ctx.get('modelSelectionPresenter') as { open(sessionId: string): void }).open(sessionId); });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'GPT 6.1' } });
    fireEvent.click(screen.getByRole('button', { name: 'GPT 6.1 Sol', exact: true }));
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '调用渠道' }));
    await act(async () => { fireEvent.click(screen.getByRole('menuitemradio', { name: /ChatGPT · Codex/ })); });
    await waitFor(() => expect(intent).toHaveBeenCalledTimes(1));
    expect(intent.mock.calls[0]?.[2]).toMatchObject({ sessionId, provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', explicitProvider: true, ifSelectionRevision: 7, ifConstraintRevision: 'c1' });
    expect(typeof intent.mock.calls[0]?.[2].requestId).toBe('string');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(readProjection).toHaveBeenCalled();
    // Effort is a segmented control with one segment per real level (C-09).
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['低', '高']);
    // A transport failure reads the real selection back instead of writing through another channel (IB-2, H-9).
    failTransport = true;
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '低' })); });
    await waitFor(() => expect(intent).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(select).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '低' })); });
    await waitFor(() => expect(intent).toHaveBeenCalledTimes(3));
    expect(intent.mock.calls[2]?.[2]).toMatchObject({ provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'low' });
    // The manual retry of the same change repeats the request id and CAS pair (P1-1).
    expect(intent.mock.calls[2]?.[2].requestId).toBe(intent.mock.calls[1]?.[2].requestId);
    expect(intent.mock.calls[2]?.[2].ifSelectionRevision).toBe(intent.mock.calls[1]?.[2].ifSelectionRevision);
    expect(intent.mock.calls[2]?.[2].ifConstraintRevision).toBe(intent.mock.calls[1]?.[2].ifConstraintRevision);
    await waitFor(() => expect(view.container.querySelector('.vsp-model-trigger')?.textContent).toContain('low'));
    // A new change whose pre-write read fails sends nothing (P1-1).
    failSelectionRead = true;
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '高' })); });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('读取会话当前模型失败'));
    expect(intent).toHaveBeenCalledTimes(3);
    failSelectionRead = false;
    expect(screen.queryByRole('button', { name: 'Native model fallback' })).toBeNull();
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // The same native seat displays request-projected physical routes and manual aliases.
    for (const [provider, model, name] of [
      ['anthropic', 'claude-opus-5-5', 'Claude Opus 5.5'],
      ['anthropic', 'cpa1/claude-opus-5-5', 'Claude Opus 5.5'],
      ['anthropic', 'cpa4/claude-opus-5-5', 'Claude Opus 5.5'],
      ['anthropic', 'cpa5/claude-opus-5-5', 'Claude Opus 5.5'],
      ['example-relay', 'gemini-4-argon-medium', 'Gemini 4 Argon'],
      ['custom', 'unknown_Model.v2', 'My Model'],
      ['custom', 'not-in-catalog', 'not-in-catalog'],
    ]) {
      const current = { provider, model, reasoningEffort: 'medium' };
      await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: current, next: current });
      const trigger = view.container.querySelector('.vsp-model-trigger')!;
      expect(trigger.querySelector('span')?.textContent).toBe(name);
      expect(trigger.querySelector('small')?.textContent).toBe(' · medium');
      expect(trigger.textContent).not.toMatch(/cpa[15]\//i);
    }
    // A default effort can be omitted from the request projection after sending.
    // The hidden physical card must still resolve the pooled source's metadata.
    const physical = { provider: 'anthropic', model: 'cpa4/claude-opus-5-5' };
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: physical, next: physical });
    expect(view.container.querySelector('.vsp-model-trigger')?.textContent).toBe('Claude Opus 5.5 · high⌄');
    const projected = { ...physical, reasoningEffort: 'medium' };
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: projected, next: projected });
    expect(view.container.querySelector('.vsp-model-trigger')?.textContent).toBe('Claude Opus 5.5 · medium⌄');
    expect(select).not.toHaveBeenCalled();

    // The open picker shows the card route as its pool alias: current row, source and effort stay editable.
    serverSelection = { ...physical, reasoningEffort: 'low' };
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: serverSelection, next: serverSelection });
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.vsp-model-trigger')!);
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Claude Opus 5.5', exact: true }).getAttribute('aria-pressed')).toBe('true'); });
    expect(screen.getByRole('dialog').textContent).not.toContain('这个来源已不在当前目录');
    const sourceTrigger = screen.getByRole('button', { name: '调用渠道' });
    expect(sourceTrigger.textContent).toBe('Claude · CPA');
    const writes = intent.mock.calls.length;
    fireEvent.click(sourceTrigger);
    const sourceItems = screen.getAllByRole('menuitemradio');
    expect(sourceItems).toHaveLength(1);
    expect(sourceItems[0]?.getAttribute('aria-checked')).toBe('true');
    expect(sourceItems[0]?.textContent).toBe('Claude · CPA');
    fireEvent.click(sourceItems[0]!);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(intent).toHaveBeenCalledTimes(writes);
    expect(screen.getByRole('tab', { name: '低', selected: true })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '高' })); });
    await waitFor(() => expect(intent).toHaveBeenCalledTimes(writes + 1));
    expect(intent.mock.calls[writes]?.[2]).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5-5', reasoningEffort: 'high' });
    expect(intent.mock.calls[writes]?.[2]).not.toHaveProperty('explicitProvider');
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(select).not.toHaveBeenCalled();

    await picker.dispose();
    expect(view.container.querySelector('.vsp-model-trigger')).toBeNull();
    expect(screen.getByRole('button', { name: 'Native model fallback' })).toBeTruthy();
    expect(runtime.ctx.get('modelSelectionPresenter')).toBeUndefined();
  });

  it('resolves pre-0.2.13 anthropic and example-codex-gateway sessions cleanly to cpa-claude and cpa-codex without sourceUnavailable', async () => {
    const runtime = await SlotTestRuntime.create();
    onTestFinished(() => runtime.dispose());
    const sessionId = SessionId('vsp-model-picker-legacy-0213');
    await runtime.sessions.add({ id: sessionId });
    const session = runtime.sessions.retainFor(runtime.ctx, sessionId);
    Object.defineProperty(runtime.ctx.sessions, 'handleControlFrame', { value: (frame: { sessionId: string; key: string; value: unknown }) => {
      runtime.sessions.behavior(frame.sessionId).projections.set(frame.key, frame.value);
    } });
    const reasoning = { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' };
    const catalog = {
      default: { provider: 'cpa-claude', model: 'claude-opus-5-5', reasoningEffort: 'medium' },
      groups: [
        { id: 'cpa-claude', name: 'CPA · Claude', models: ['claude-opus-5-5', 'cpa3/claude-opus-5-5'].map(id => ({ id, name: id, reasoning })) },
        { id: 'example-relay-gpt', name: 'example-relay · GPT', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
        { id: 'cpa-codex', name: 'CPA · Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', reasoning }] },
      ],
      failures: [], routableProviders: ['cpa-claude', 'cpa-codex', 'example-relay-gpt'],
    };
    const aliases: Record<string, string> = { anthropic: 'cpa-claude', 'example-codex-gateway': 'cpa-codex' };
    const canonicalize = (sel: ModelSelection): ModelSelection => ({ ...sel, provider: aliases[sel.provider] ?? sel.provider });

    // Start with a pre-0.2.13 uncanonicalized client projection frame to also verify the ModelPicker route.selection fallback.
    let rawLastUsed: ModelSelection = { provider: 'anthropic', model: 'cpa3/claude-opus-5-5', reasoningEffort: 'low' };
    let canonicalNext: ModelSelection = canonicalize(rawLastUsed);
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: rawLastUsed, next: rawLastUsed });

    let selectionRevision = 1;
    let locks: { axis: 'provider' | 'model'; reasonCode: 'local' }[] = [{ axis: 'provider', reasonCode: 'local' }];
    const selectionView = () => ({
      sessionId, selectionRevision, constraintRevision: 'c-legacy',
      selection: { next: canonicalNext, lastUsed: rawLastUsed },
      pendingActivation: false, applyBoundary: 'next-request' as const,
    });
    const intent = vi.fn(async (_channel: string, _method: string, payload: Record<string, unknown>) => {
      const { provider, model, reasoningEffort } = payload as unknown as ModelSelection;
      canonicalNext = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
      selectionRevision += 1;
      return { ok: true as const, value: selectionView() };
    });

    await runtime.mount({ apply(ctx) {
      ctx.provide('remote.subagents', { selectModelByUser: vi.fn() });
      ctx.provide('remote.session', {
        modelCatalog: vi.fn(async () => ({ ok: true as const, value: catalog })),
        selectModel: vi.fn(async () => ({ ok: true as const, value: undefined })),
        projections: vi.fn(async () => ({ ok: true as const, value: { kind: 'sequenced' as const, asOfSeq: 10 + selectionRevision, values: { modelSelection: { lastUsed: rawLastUsed, next: canonicalNext } } } })),
        getConversationConstraints: vi.fn(async () => ({
          ok: true as const,
          value: { sessionId, revision: 'c-legacy', local: { lockProvider: locks.length > 0, lockModel: false, allowDifferentSummaryModel: true }, effective: { allowChannelFallback: locks.length === 0, allowFallback: true, allowDifferentSummaryModel: true }, locks, canChangeModel: true, canChangeProvider: locks.length === 0, applyBoundary: 'next-request' as const },
        })),
        getModelSelection: vi.fn(async () => ({ ok: true as const, value: selectionView() })),
      });
    } });
    Object.defineProperty(runtime.remote, Service.tracker, { value: { associate: 'remote', property: 'ctx' } });
    await runtime.mount(ModelDirectoryResolver);
    const locale = new LocaleRuntime(runtime.ctx);
    locale.setLocale('zh');
    runtime.ctx.provide('locale', locale);
    runtime.ctx.provide('connection', { rpc: { call: intent } });
    const persistence = { load: vi.fn(async () => ({ revision: 0, value: defaultModelPreferences() })), save: vi.fn(async (doc: ModelPreferencesDocument) => doc) };

    await runtime.root.declare({ 'conversation.input.model': { kind: 'single', scope: 'session' } }, ({ renderSlot, SessionProvider }) => (
      <SessionProvider session={session}>{renderSlot('conversation.input.model', { locked: false })}</SessionProvider>
    ));
    const view = runtime.renderRoot();
    await runtime.mount({ apply(ctx) { installModelPicker(ctx, persistence); } });

    // Trigger renders both lock glyph and .vsp-model-trigger-name cleanly.
    await waitFor(() => {
      const trigger = view.container.querySelector('.vsp-model-trigger');
      expect(trigger?.querySelector('.vsp-model-lock')).toBeTruthy();
      expect(trigger?.querySelector('.vsp-model-trigger-name')?.textContent).toBe('Claude Opus 5.5');
      expect(trigger?.querySelector('small')?.textContent).toBe(' · low');
    });

    // Open picker for pre-0.2.13 anthropic + cpa3/claude-opus-5-5 session.
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.vsp-model-trigger')!);
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Claude Opus 5.5', exact: true }).getAttribute('aria-pressed')).toBe('true'); });
    expect(screen.getByRole('dialog').textContent).not.toContain('这个来源已不在当前目录');
    const claudeSource = screen.getByRole('button', { name: '调用渠道' });
    expect(claudeSource.textContent).toBe('CPA · Claude');
    fireEvent.click(claudeSource);
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(1);
    expect(screen.getByRole('menuitemradio').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('menuitemradio'));
    expect(intent).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: '低', selected: true })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '高' })); });
    await waitFor(() => expect(intent).toHaveBeenCalledTimes(1));
    expect(intent.mock.calls[0]?.[2]).toMatchObject({ provider: 'cpa-claude', model: 'claude-opus-5-5', reasoningEffort: 'high' });
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));

    // Switch fixture to a pre-0.2.13 example-codex-gateway + gpt-6.2-sol session.
    locks = [];
    rawLastUsed = { provider: 'example-codex-gateway', model: 'gpt-6.2-sol', reasoningEffort: 'medium' };
    canonicalNext = canonicalize(rawLastUsed);
    await runtime.sessions.setProjection(sessionId, 'modelSelection', { lastUsed: rawLastUsed, next: rawLastUsed });
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.vsp-model-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI', exact: true }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'GPT 6.2 Sol', exact: true }).getAttribute('aria-pressed')).toBe('true'); });
    expect(screen.getByRole('dialog').textContent).not.toContain('这个来源已不在当前目录');
    const codexSource = screen.getByRole('button', { name: '调用渠道' });
    expect(codexSource.textContent).toBe('CPA · Codex');
    fireEvent.click(codexSource);
    const codexItems = screen.getAllByRole('menuitemradio');
    expect(codexItems.map(item => item.textContent)).toEqual(['CPA · Codex', 'example-relay · GPT']);
    expect(codexItems[0]?.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('tab', { name: '中', selected: true })).toBeTruthy();
  });
});
