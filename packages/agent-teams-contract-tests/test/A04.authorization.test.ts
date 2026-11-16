import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeRequest } from '@tandem-dsh/agent-teams-logic';
import { childAuthority, routeA, routeB, routeC } from './fixtures.ts';

test('A04 automatic role, global and channel hops outside the pool are filtered one by one with reasons', () => {
  const authority = childAuthority({ enabled: true, routes: [routeB, routeC] });
  const result = authorizeRequest({
    authority,
    candidates: [
      { route: routeC, origin: 'global-auto' },
      { route: routeB, origin: 'role-auto' },
      { route: routeA, origin: 'channel-auto' },
      { route: routeB, origin: 'primary' },
    ],
    isRegistered: route => !(route.provider === 'beta' && route.model === 'model-b'),
  });
  assert.equal(result.kind, 'authorized');
  if (result.kind !== 'authorized') return;
  assert.deepEqual(result.primary, routeA);
  assert.deepEqual(result.hops, [routeC]);
  assert.deepEqual(result.filteredHops, [
    { route: routeB, reason: 'unregistered' },
    { route: routeA, reason: 'outside-child-pool' },
  ]);
});

test('A04 legal subsequent hops keep their order after filtered hops', () => {
  const b2 = { provider: 'beta', model: 'model-b2' };
  const b3 = { provider: 'beta', model: 'model-b3' };
  const result = authorizeRequest({
    authority: childAuthority({ enabled: true, routes: [routeB, b2, b3] }),
    candidates: [
      { route: b2, origin: 'role-auto' },
      { route: routeA, origin: 'global-auto' },
      { route: b3, origin: 'channel-auto' },
      { route: routeB, origin: 'global-auto' },
    ],
  });
  assert.equal(result.kind, 'authorized');
  if (result.kind !== 'authorized') return;
  assert.deepEqual(result.hops, [b2, b3, routeB]);
  assert.deepEqual(result.filteredHops, [{ route: routeA, reason: 'outside-child-pool' }]);
});
