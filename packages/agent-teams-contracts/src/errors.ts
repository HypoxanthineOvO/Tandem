/**
 * One rejected boundary value. Decoders throw this instead of returning a partly
 * valid object, so callers cannot dispatch on a half-decoded request.
 */
export class ContractDecodeError extends Error {
  readonly code = 'invalid-contract-input' as const;
  readonly path: string;
  readonly expected: string;

  constructor(path: string, expected: string, detail?: string) {
    super(`invalid-contract-input at ${path || '<root>'}: expected ${expected}${detail === undefined ? '' : `; ${detail}`}`);
    this.name = 'ContractDecodeError';
    this.path = path;
    this.expected = expected;
  }
}
