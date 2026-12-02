import test from 'node:test';
import assert from 'node:assert/strict';
import { failure } from '../src/quota-parsers/common.js';
import type { QueryFailure } from '../src/quota-types.js';
test('Host QueryError reasons preserve non-retryable policy/schema classification and redact messages', () => {
  for (const reason of ['not-configured', 'unsupported', 'auth-required', 'forbidden', 'rate-limited', 'network', 'timeout', 'schema-mismatch', 'account-unmatched', 'not-reported'] satisfies QueryFailure[]) {
    const e = Object.assign(new Error('sensitive upstream body'), { reason });
    assert.equal(failure(e), reason);
    assert.ok(!failure(e).includes('sensitive'));
  }
});
test('untrusted error reason values are rejected rather than copied to public failures', () => {
  assert.equal(failure(Object.assign(new Error('secret'), { reason: 'secret' })), 'network');
  assert.equal(failure({ reason: 'forbidden', message: 'not an Error' }), 'network');
  assert.equal(failure(new SyntaxError('sensitive invalid JSON')), 'schema-mismatch');
});
