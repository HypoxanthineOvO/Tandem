import { LlmError } from '@deepseek-ai/dsh-llm';

export class APIProtocolError extends LlmError { constructor(message: string) { super(message, 'MALFORMED_RESPONSE'); } }
export class APIIncompleteStreamError extends LlmError { constructor(message: string) { super(message, 'STREAM_CLOSED'); } }
export class ChatProviderError extends LlmError { constructor(message: string) { super(message, 'INVALID_RESPONSE'); } }
export class APIStatusError extends LlmError {
  constructor(status: number, message: string, _requestId?: string | null, retryAfterMs?: number | null) {
    super(message, status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' : status === 402 ? 'QUOTA' : status >= 500 ? 'SERVER' : `HTTP_${status}`, { status, providerRetryAfterMs: retryAfterMs && retryAfterMs > 0 ? retryAfterMs : undefined });
  }
}
export function parseRetryAfterMs(headers: Headers): number | null {
  const value = headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : null;
}
