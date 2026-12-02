// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TechnicalResultCard, TechnicalToolResult, type TechnicalToolResultProps } from '../src/client/technical-result.js';
import { technicalResultModel, technicalResultZh, type TechnicalTranslate } from '../src/client/technical-result-data.js';
vi.mock('../src/client/technical-result.css', () => ({ default: '' }));
vi.mock('@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/GenericToolCard.tsx', () => ({ GenericToolCard: (props: { toolName: string; phase: string; block: { isError?: boolean }; t: (key: string) => string }) => <div data-native-fallback={props.toolName} data-phase={props.phase} data-error={props.block.isError || undefined}>{props.t('native')}</div> }));
afterEach(cleanup);
const technicalT: TechnicalTranslate = (key, values = {}) => Object.entries(values).reduce((out, [name, value]) => out.replaceAll(`{${name}}`, String(value)), String(technicalResultZh[key]));
function useDisclosure() { const [expanded, setExpanded] = useState(false); return { expanded, toggle: () => setExpanded(value => !value) }; }
const block = { kind: 'tool-result', call: { name: 'configure_provider_policy', argsRaw: '{}' }, content: [{ type: 'text', text: '{"teamId":"team","memberName":"reviewer","policy":{"allowFallback":false}}' }], isError: false };
const owner = { toolName: 'configure_provider_policy', phase: 'result', callId: 'test-call', block, useDisclosure, technicalT, t: (key: string) => `conversation:${key}`, openFile: vi.fn(), loadImage: vi.fn() };

describe('technical result disclosures', () => {
  it('starts as one accessible line and mounts details only on request', () => {
    const model = technicalResultModel(owner.toolName, block, technicalT)!;
    const inspect = vi.fn();
    const view = render(<TechnicalResultCard model={model} technicalT={technicalT} useDisclosure={useDisclosure} inspect={inspect} />);
    const summary = screen.getByRole('button', { name: /模型策略.*reviewer.*固定模型/ });
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelector('pre')).toBeNull();
    expect(screen.queryByText('原始结果')).toBeNull();
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('原始结果')).toBeTruthy();
    expect(view.container.querySelector('pre')).toBeNull();
    // The raw output is a collapsed Disclosure, not a native details triangle (H-7, P1-12), and copyable.
    expect(view.container.querySelector('details')).toBeNull();
    const raw = screen.getByRole('button', { name: '原始结果' });
    expect(raw.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(raw);
    expect(raw.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.textContent).toContain('allowFallback');
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看执行记录' }));
    expect(inspect).toHaveBeenCalledTimes(1);
    fireEvent.click(summary); fireEvent.click(summary);
    expect(view.container.textContent).not.toContain('allowFallback');
    expect(view.container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
  it('renders a recognized success through the compact card', () => {
    const view = render(<TechnicalToolResult {...owner as unknown as TechnicalToolResultProps} />);
    expect(view.container.querySelector('[data-technical-kind=policy]')).toBeTruthy();
    expect(view.container.querySelector('[data-native-fallback]')).toBeNull();
  });
  it.each(['error', 'unknown', 'image', 'start', 'preparing'])('delegates %s to native without replacing its locale or error state', mode => {
    const props = mode === 'start' || mode === 'preparing' ? { ...owner, phase: mode }
      : { ...owner, block: { ...block, ...(mode === 'error' ? { isError: true } : mode === 'image' ? { content: [{ type: 'image' }] } : { content: [{ type: 'text', text: '{"unexpected":true}' }] }) } };
    const view = render(<TechnicalToolResult {...props as unknown as TechnicalToolResultProps} />);
    expect(view.container.querySelector('[data-technical-kind]')).toBeNull();
    expect(screen.getByText('conversation:native')).toBeTruthy();
    if (mode === 'error') expect(view.container.querySelector('[data-error=true]')).toBeTruthy();
  });
});
