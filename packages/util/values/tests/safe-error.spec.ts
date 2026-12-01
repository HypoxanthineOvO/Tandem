import { describe, expect, it } from 'vitest'
import { safeError } from '../src/safe-error.ts'

describe('safeError', () => {
  it('replaces private fragments in diagnostic fields without deleting authored wording or authorized data', () => {
    const result = safeError('file/refused', undefined, {
      kind: 'business',
      message: 'Could not open "/home/test/private.json" (token=synthetic-only).',
      details: {
        path: '/authorized/workspace/report.md',
        outcome: { retry: false },
        explanation: 'Reader failed at file:///tmp/synthetic/private.json\n    at loader (boot.ts:12:4)',
      },
      diagnosticKeys: ['explanation'],
    })
    expect(result).toMatchObject({
      code: 'file/refused',
      message: 'Could not open "<path>" (token=<redacted>).',
      details: { path: '/authorized/workspace/report.md', outcome: { retry: false }, explanation: 'Reader failed at <path>\n<stack>' },
    })
  })

  it('does not accept exception data in unknown failure mode', () => {
    expect(safeError('gateway/internal')).toEqual({
      code: 'gateway/internal', messageId: 'operation-failed',
      message: 'The operation failed. Check the host diagnostics before retrying.',
    })
  })
})
