import { failureCause, failureStatus, redactRouteText, type FailureCause } from '../route-events-contract.js';
export interface FailureCardData { summaryKey: string; code?: string; status?: number; cause?: FailureCause; description?: string; raw: string }
/** Normalize known provider error envelopes without interpreting arbitrary model output. */
export function failureCardData(message: string, code?: string): FailureCardData {
  const raw = redactRouteText(message, 4096);
  const prefix = /^(\d{3})\s+([\s\S]+)$/.exec(raw);
  let description = raw;
  let providerCode: string | undefined;
  try {
    const parsed: unknown = JSON.parse(prefix?.[2] ?? raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const outer = parsed as Record<string, unknown>;
      const error = outer.error && typeof outer.error === 'object' && !Array.isArray(outer.error) ? outer.error as Record<string, unknown> : outer;
      if (typeof error.message === 'string') description = error.message;
      if (typeof error.type === 'string') providerCode = error.type;
    }
  } catch (_error) { /* Plain-text failures retain their diagnostic text. */ }
  const text = `${code ?? ''} ${description}`;
  const summaryKey = code === 'INTERRUPTED' ? 'failureInterrupted'
    : code === 'ACCOUNT_SIGNED_OUT' ? 'failureSignedOut'
    : code === 'ROUTE_RECEIPT_INVALID' ? 'failureRouteReceiptInvalid'
    : code === 'ROUTE_RECEIPT_ANCESTRY' ? 'failureRouteReceiptAncestry'
    : code === 'ROUTE_RECEIPT_APPEND' || code === 'ROUTE_RECEIPT_UNAVAILABLE' ? 'failureRouteReceiptStorage'
    : /handshake upstream/i.test(text) ? 'failureUpstreamTls'
    : /UND_ERR_CONNECT_TIMEOUT|connect timeout/i.test(text) ? 'failureConnectTimeout'
    : /subscription.*(?:access|plan)|订阅.*(?:失效|过期)/i.test(text) ? 'failureSubscription'
    : /quota|usage.limit|insufficient.credit|额度|余额/i.test(text) ? 'failureQuota'
    : /rate.limit|concurrency.limit|cooldown|429/i.test(text) ? 'failureLimited'
    : /TIMEOUT|idle timeout/i.test(text) ? 'failureContentTimeout'
    : /AUTH|ACCOUNT_|401|403/i.test(text) ? 'failureAuth'
    : /TRANSPORT|ECONNRESET|UND_ERR_SOCKET|terminated|unexpected EOF|other side closed/i.test(text) ? 'failureConnection'
    : /EMPTY_RESPONSE|empty.response/i.test(text) ? 'failureEmpty'
    : /INVALID_REQUEST/i.test(text) ? 'failureInvalidRequest'
    : 'failureProvider';
  const status = prefix && Number(prefix[1]) >= 100 && Number(prefix[1]) <= 599 ? Number(prefix[1]) : failureStatus(raw);
  const cause = failureCause(raw, status);
  return { summaryKey, code: code || providerCode, status, ...(cause ? { cause } : {}),
    description: description !== raw ? description.slice(0,1200) : undefined, raw };
}
