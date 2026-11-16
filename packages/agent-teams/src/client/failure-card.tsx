import React from 'react'
import { defaultFailureText, failureCardData, type FailureInput, type FailureText, type TerminalFailure } from './failure-data.ts'
import { clientStyles } from './styles.ts'
/** Compact classification; Host diagnostics remain available in the disclosure. */
export function FailureCard({ failure, message, code, title, t = defaultFailureText }: { failure?: FailureInput; message?: string; code?: string; title?: string; t?: FailureText }) {
  const input = failure ?? { message, code }, data = failureCardData(input)
  return <details className="at-failure at-root"><summary><strong>{title ?? t('stopped')}</strong><span className="at-muted">{t(data.key)}</span>{data.status && <span>HTTP {data.status}</span>}</summary><div className="at-failure-detail">{input.code && <p>{t('code')}：<code>{input.code}</code></p>}{input.category && <p>{t('category')}：{input.category}</p>}{data.raw && <p>{data.raw}</p>}</div><style>{clientStyles}</style></details>
}
/** Merge only the same step's Host diagnosis; native auth text stays sanitized by Core. */
export function CompactTurnError({ node, t, useTurnData }: { node: { data: FailureInput & { step?: number } }; t?: FailureText; useTurnData?: (key: 'agent-teams-terminal-failure') => TerminalFailure | undefined }) {
  const receipt = useTurnData?.('agent-teams-terminal-failure')
  const host = receipt && receipt.step === node.data.step ? receipt.failure : undefined
  const auth = host?.category === 'auth-unavailable' || /AUTH|ACCOUNT_/i.test(node.data.code ?? '')
  const failure = host ? { ...host, code: node.data.code ?? host.code, summary: auth ? node.data.message ?? '' : host.summary ?? node.data.message } : node.data
  return <FailureCard failure={failure} t={t} />
}
