import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeRequest, migrateV1ToV3 } from '@tandem-dsh/agent-teams-logic';
import { childAuthority, routeA } from './fixtures.ts';

const v1 = {
  version: 1,
  roles: {
    explore: { default: { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null } },
    coder: { default: { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null } },
    frontend: { default: { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null } },
    plan: { default: { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null } },
    reviewer: { default: { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null } },
    consultant: { default: { provider: 'alpha', model: 'model-a', effort: null, fallback: null } },
  },
};

test('A03 template roles missing from a legacy config migrate to inherit-parent, and explicit unknown routes do not inherit', () => {
  const outcome = migrateV1ToV3(v1);
  assert.deepEqual(outcome.routing.roles.writer, { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' });
  assert.deepEqual(outcome.routing.roles.media, { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' });
  assert.ok(outcome.pending.some(item => item.kind === 'missing-role'));
  const unknown = authorizeRequest({
    authority: childAuthority({ enabled: true, routes: [routeA] }, routeA, 'explicit-child'),
    candidates: [],
    isRegistered: () => false,
  });
  assert.deepEqual(unknown, { kind: 'rejected', issues: [{ route: routeA, reason: 'unregistered' }] });
});
