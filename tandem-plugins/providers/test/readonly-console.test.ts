import assert from 'node:assert/strict';
import test from 'node:test';
import { externalOptionDisabled } from '../src/client/console-policy.js';
test('readonly console options follow provider opt-in, but external fallbacks remain disabled', () => {
  for (const role of ['reviewer', 'consultant'] as const) {
    assert.equal(externalOptionDisabled({ execution: 'external' }, role, false), true);
    assert.equal(externalOptionDisabled({ execution: 'external', readonlyRoles: 'reject' }, role, false), true);
    assert.equal(externalOptionDisabled({ execution: 'external', readonlyRoles: 'trust-instructions' }, role, false), false);
    assert.equal(externalOptionDisabled({ execution: 'external', readonlyRoles: 'trust-instructions' }, role, true), true);
    assert.equal(externalOptionDisabled({}, role, false), false);
  }
  assert.equal(externalOptionDisabled({ execution: 'external' }, 'writer', false), false);
});
