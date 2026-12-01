/** Public failures are selected by the caller, never extracted from an exception. */

/** Shareable failure metadata. No original exception, stack, or cause is serialized. */
export interface SafeError<Code extends string = string> {
  readonly code: Code
  readonly messageId: 'operation-failed'
  readonly message: string
  readonly diagnosticId?: string
}

/** A host-authored diagnostic. Paths returned as authorized data belong in fields outside diagnosticKeys. */
export interface BusinessDiagnostic {
  readonly kind: 'business'
  readonly message: string
  readonly details?: object
  readonly diagnosticKeys?: readonly string[]
}

/**
 * Redact sensitive fragments in host-authored text. Unknown upstream text must not use this function.
 * @param message - host-authored diagnostic text.
 * @returns the diagnostic with private fragments replaced in place.
 */
export function redactDiagnostic(message: string): string {
  return message
    .replace(/^[ \t]*at[ \t]+[^\r\n]+/gm, '<stack>')
    .replace(/\b(Bearer|Basic)\s+[a-z0-9+/_=.-]+/gi, '$1 <redacted>')
    .replace(/(\b(?:password|passwd|(?:client[_-]?)?secret|api[_-]?key|(?:access|refresh|id)[_-]?token|token)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;})\]]+)/gi, '$1<redacted>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_.-]{8,})\b/g, '<redacted>')
    .replace(/((?:https?|ssh):\/\/)[^\s/@]+@/gi, '$1<redacted>@')
    .replace(/(["'])(?:file:\/\/|\/|[a-z]:[\\/]|\\\\)[^"'\r\n]+\1/gi, '$1<path>$1')
    .replace(/(^|[\s=([,:])(?:file:\/\/|\/(?!\/)|[a-z]:[\\/]|\\\\)[^\s"'<>\])},;]*/gim, '$1<path>')
    .replace(/\b[^\s"'<>()[\],;:\/\\]+\.(?:[cm]?[jt]sx?|jsonl?|ya?ml|toml)\b(?=:\d+(?::\d+)?\b)/gi, '<path>')
}

/**
 * Project an operation failure. Callers supply a declared product code, not an upstream error code.
 * @param code - product-owned failure code.
 * @param diagnosticId - optional Host-generated UUID that correlates a restricted diagnostic.
 * @param source - explicit host-authored text and diagnostic fields; omit for unknown errors.
 * @returns failure safe to copy into a tool result, wire frame, or persisted projection.
 */
export function safeError<Code extends string>(
  code: Code,
  diagnosticId?: string,
  source?: BusinessDiagnostic,
): SafeError<Code> & { details?: object } {
  const details = source?.details === undefined ? undefined : Object.fromEntries(
    Object.entries(source.details).map(([key, value]) => [key,
      source.diagnosticKeys?.includes(key) && typeof value === 'string' ? redactDiagnostic(value) : value]),
  )
  return {
    code,
    messageId: 'operation-failed',
    message: source === undefined ? 'The operation failed. Check the host diagnostics before retrying.' : redactDiagnostic(source.message),
    ...details === undefined ? {} : { details },
    ...diagnosticId !== undefined && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(diagnosticId)
      ? { diagnosticId } : {},
  }
}
