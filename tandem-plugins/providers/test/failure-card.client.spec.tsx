// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FailureBlock, failureReason, useFailureDetail, type FailureDetailLoader } from '../src/client/failure-card.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const enDict: Record<string, string> = {
  failureUpstreamStatus: 'Upstream HTTP {status}',
  failureUpstreamTls: 'Upstream TLS handshake failed',
  rawDetails: 'Raw record',
  copy: 'Copy',
  copied: 'Copied',
};

const zhDict: Record<string, string> = {
  failureUpstreamStatus: '上游 HTTP {status}',
  failureUpstreamTls: '与模型服务的 TLS 连接中断',
  rawDetails: '原始记录',
  copy: '复制',
  copied: '已复制',
};

function LiveFailureProbe(props: { load: FailureDetailLoader; refreshKey: string }) {
  const detail = useFailureDetail(props.load, { sessionId: 'child-1', turn: 3, step: 12 }, props.refreshKey);
  const t = (key: string) => enDict[key] ?? key;
  return (
    <FailureBlock
      headline="Model request failed"
      reason={detail ? failureReason(detail, t) : undefined}
      recovered={detail?.recovered ? 'Request failed once, recovered in a later turn' : undefined}
      t={t}
    />
  );
}

describe('FailureCard locale punctuation and live recovery auto-collapse', () => {
  it('formats status and cause with ASCII colon in English and full-width colon in Chinese', () => {
    expect(failureReason({ status: 500, cause: 'tls-handshake' }, key => enDict[key] ?? key))
      .toBe('Upstream HTTP 500: Upstream TLS handshake failed');
    expect(failureReason({ status: 500, cause: 'tls-handshake' }, key => zhDict[key] ?? key))
      .toBe('上游 HTTP 500：与模型服务的 TLS 连接中断');
  });

  it('re-checks recovery on live child state updates, collapses automatically, and stops polling once recovered', async () => {
    let recovered = false;
    const load = vi.fn<FailureDetailLoader>(async () => ({
      status: 500,
      cause: 'tls-handshake',
      recovered,
    }));

    const { container, rerender } = render(<LiveFailureProbe load={load} refreshKey="child-1:1:12:1000::false" />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container.querySelector('[data-failure-card="open"]')).not.toBeNull());
    expect(container.textContent).toContain('Upstream HTTP 500: Upstream TLS handshake failed');

    // Child finishes a subsequent turn cleanly: live refreshKey changes -> re-fetches and collapses to 1 line.
    recovered = true;
    rerender(<LiveFailureProbe load={load} refreshKey="child-1:0:16:2000:2000:true" />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector('[data-failure-card="recovered"]')).not.toBeNull());
    expect(container.textContent).toContain('Request failed once, recovered in a later turn');

    // Subsequent session updates after recovery do not re-fetch failureDetail again.
    rerender(<LiveFailureProbe load={load} refreshKey="child-1:0:20:3000:2000:true" />);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
