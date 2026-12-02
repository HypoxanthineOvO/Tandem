import React, { useEffect, useState } from 'react';
import { DetailsBlock } from '@deepseek-ai/dsh-client-ui-primitives';
import { failureCardData } from './failure-data.js';
import type { FailureCause } from '../route-events-contract.js';

/** Fill `{name}` placeholders of a localized string. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match);
}

const CAUSE_KEYS: Record<FailureCause, string> = {
  'tls-handshake': 'failureUpstreamTls', 'connect-timeout': 'failureConnectTimeout', 'content-timeout': 'failureContentTimeout',
  'rate-limit': 'failureLimited', quota: 'failureQuota', subscription: 'failureSubscription', auth: 'failureAuth',
  connection: 'failureConnection', empty: 'failureEmpty', 'invalid-request': 'failureInvalidRequest', server: 'failureServer',
};

/**
 * @param facts - HTTP status, recognised cause and a parsed provider sentence. @param t - localizer.
 * @returns one readable sentence, or undefined when nothing was recognised.
 */
export function failureReason(facts: { status?: number; cause?: FailureCause; description?: string }, t: (key: string) => string): string | undefined {
  const cause = facts.cause ? t(CAUSE_KEYS[facts.cause]) : undefined;
  const status = facts.status !== undefined ? fill(t('failureUpstreamStatus'), { status: facts.status }) : undefined;
  if (status && cause) {
    const colon = /[\u3400-\u9fff]/.test(`${status}${cause}`) ? '：' : ': ';
    return `${status}${colon}${cause}`;
  }
  return cause ?? status ?? facts.description;
}

export interface FailureBlockProps {
  /** First line: what happened, in the reader's words. */
  headline: string;
  code?: string;
  /** Right-aligned position, e.g. "第 40 步 · 19:35". */
  when?: string;
  reason?: string;
  /** Redacted provider text shown under "原始记录". */
  raw?: string;
  /** A later turn or request succeeded: the block starts as this one line. */
  recovered?: string;
  tone?: 'error' | 'warn';
  t(key: string): string;
}

/** A failure as a left-aligned block as wide as the message text; the raw record opens below it. */
export function FailureBlock(props: FailureBlockProps) {
  const [open, setOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const { t } = props;
  if (props.recovered && !open) {
    return <div className="vsp-fcard vsp-fcard-recovered" role="status" data-failure-card="recovered">
      <button type="button" className="vsp-fcard-line" aria-expanded={false} onClick={() => setOpen(true)}>
        <span className="vsp-fcard-mark" aria-hidden="true">✓</span><span>{props.recovered}</span><span className="vsp-fcard-chevron" aria-hidden="true">▸</span>
      </button>
    </div>;
  }
  return <div className={`vsp-fcard vsp-fcard-${props.tone ?? 'error'}`} role="status" data-failure-card={props.recovered ? 'recovered-open' : 'open'}>
    <div className="vsp-fcard-head">
      <strong>{props.headline}</strong>
      {props.code && <code className="vsp-fcard-code">{props.code}</code>}
      {props.when && <span className="vsp-fcard-when">{props.when}</span>}
      {props.recovered && <button type="button" className="vsp-fcard-fold" aria-expanded={true} aria-label={props.recovered} onClick={() => setOpen(false)}>▾</button>}
    </div>
    {props.reason && <p className="vsp-fcard-reason">{props.reason}</p>}
    {props.raw && <>
      <button type="button" className="vsp-fcard-toggle" aria-expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>{rawOpen ? '▾' : '▸'} {t('rawDetails')}</button>
      {rawOpen && <div className="vsp-fcard-raw"><DetailsBlock text={props.raw} copyLabel={t('copy')} copiedLabel={t('copied')} /></div>}
    </>}
  </div>;
}

/** Failure facts known locally (a turn error carries its redacted text). */
export function FailureCard({ message, code, title, t }: { message: string; code?: string; title?: string; t(key: string): string }) {
  const data = failureCardData(message, code);
  return <FailureBlock headline={title ?? t('failureStopped')} code={data.code} reason={failureReason(data, t)} raw={data.raw || undefined} t={t} />;
}

/** Preserve the native terminal error's message and code in the shared failure layout. */
export function CompactTurnError({ node, t }: { node: { data: { message: string; code?: string } }; t(key: string): string }) {
  return <FailureCard message={node.data.message} code={node.data.code} t={t} />;
}

/** Reply of `vsp-providers.failureDetail`. */
export interface FailureDetailReply { message?: string; status?: number; cause?: FailureCause; recovered: boolean }
export type FailureDetailLoader = (input: { sessionId: string; turn: number; step: number }) => Promise<FailureDetailReply | undefined>;

/**
 * Read the failing Session's own record; re-checks on live child updates while unrecovered.
 * @param load - RPC loader, absent in previews. @param key - session, turn and step. @param refreshKey - live state witness while unrecovered.
 */
export function useFailureDetail(load: FailureDetailLoader | undefined, key: { sessionId: string; turn: number; step: number }, refreshKey?: string | number): FailureDetailReply | undefined {
  const [state, setState] = useState<{ id: string; reply: FailureDetailReply } | undefined>();
  const id = `${key.sessionId}:${key.turn}:${key.step}`;
  const reply = state?.id === id ? state.reply : undefined;
  const recovered = reply?.recovered === true;
  useEffect(() => {
    if (!load || recovered) return;
    let active = true;
    load({ sessionId: key.sessionId, turn: key.turn, step: key.step }).then(
      value => { if (active && value !== undefined) setState({ id, reply: value }); },
      () => { /* The block keeps the shared category; the raw record stays unavailable. */ },
    );
    return () => { active = false; };
  }, [load, id, key.sessionId, key.turn, key.step, recovered, refreshKey]);
  return reply;
}
