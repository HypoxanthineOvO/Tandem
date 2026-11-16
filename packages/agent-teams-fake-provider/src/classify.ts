/**
 * Neutral failure classification used by the fake Provider.
 *
 * Contract rules encoded here: an ordinary 429 is a rate limit, not exhausted
 * quota; quota is only concluded from fresh quota evidence; auth conclusions
 * come from explicit auth status/codes. The classifier never upgrades a reading
 * without evidence and never dials out.
 */
import { decodeFailureEvidence, decodeQuotaEvidence, type FailureEvidence, type QuotaEvidence } from '@tandem-dsh/agent-teams-contracts';

const AUTH_CODE = /^(?:AUTH|AUTHENTICATION_ERROR|UNAUTHORIZED|INVALID_API_KEY|INVALID_CREDENTIAL|MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|ACCOUNT_TOKEN_INVALID)$/iu;
const QUOTA_CODE = /(?:QUOTA|INSUFFICIENT_(?:QUOTA|BALANCE|CREDIT)|USAGE_LIMIT|CREDIT_EXHAUSTED)/iu;
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;"'&}]+)/giu, '$1[redacted]'],
  [/\b(?:Bearer|Basic)\s+[^\s"'<>;,}]+/giu, '[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{8,}/gu, '[redacted]'],
  [/https?:\/\/[^\s]+/giu, '[redacted-url]'],
];

/** Bounded, redacted diagnostic text; control characters collapse to spaces. */
export function sanitizeFailureSummary(text: string): string {
  let value = text.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) value = value.replace(pattern, replacement);
  return value.slice(0, 280);
}

function hasFreshQuotaExhaustion(evidence: readonly QuotaEvidence[], now: number): boolean {
  return evidence.some(item => item.state === 'quota-exhausted'
    && item.validUntil > now
    && item.validUntil >= item.observedAt);
}

export function classifyProviderFailure(input: FailureEvidence, evidence: readonly QuotaEvidence[], now = Date.now()): FailureEvidence {
  const failure = decodeFailureEvidence(input);
  const quota = evidence.map(item => decodeQuotaEvidence(item));
  const summary = failure.summary === undefined ? undefined : sanitizeFailureSummary(failure.summary);
  const base: FailureEvidence = {
    ...failure,
    ...(summary === undefined ? {} : { summary }),
  };
  if (failure.status === 401 || failure.status === 403 || AUTH_CODE.test(failure.code)) {
    return { ...base, category: 'auth-unavailable' };
  }
  if (failure.status === 429) {
    // Ordinary rate limiting never implies exhausted quota on its own.
    return { ...base, category: failure.category === 'quota-exhausted' ? 'quota-exhausted' : 'rate-limit' };
  }
  if (QUOTA_CODE.test(failure.code)) {
    return { ...base, category: hasFreshQuotaExhaustion(quota, now) ? 'quota-exhausted' : base.category };
  }
  return base;
}
