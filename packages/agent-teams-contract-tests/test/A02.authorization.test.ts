import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveNativePool, validateRoutingEdit, authorizeRequest } from '@tandem-dsh/agent-teams-logic';
import { childAuthority, routeA, routeB } from './fixtures.ts';

function allInheritRouting(extraModels: readonly { provider: string; model: string }[] = []) {
  const roles = {} as Record<string, { kind: 'inherit-parent'; fallback: readonly never[]; onUnavailable: 'stop' }>;
  for (const role of ['executor-light', 'executor', 'mentor', 'reviewer', 'consultant', 'writer', 'frontend', 'media', 'computer']) {
    roles[role] = { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' };
  }
  return { version: 3 as const, roles: roles as unknown as never, extraModels };
}

test('A02 all roles inheriting can be saved without writing an empty native pool', () => {
  const routing = allInheritRouting();
  const issues = validateRoutingEdit({ routing, desiredPool: [], sourceRevision: 'rev-1', poolRevision: 1 });
  assert.deepEqual(issues, []);
  assert.deepEqual(deriveNativePool(routing), { enabled: false, allowedModels: [] });
});

test('A02 enabled:false still runs pure inheritance but rejects new fallbacks and channels', () => {
  const author = childAuthority({ enabled: false, routes: [routeA, routeB] });
  const inherited = authorizeRequest({ authority: author, candidates: [] });
  assert.equal(inherited.kind, 'authorized');
  const filtered = authorizeRequest({
    authority: author,
    candidates: [
      { route: routeB, origin: 'role-auto' },
      { route: routeB, origin: 'channel-auto' },
    ],
  });
  assert.equal(filtered.kind, 'authorized');
  if (filtered.kind !== 'authorized') return;
  assert.deepEqual(filtered.hops, []);
  assert.deepEqual(filtered.filteredHops.map(hop => hop.reason), ['selection-disabled', 'selection-disabled']);
  const explicit = authorizeRequest({ authority: author, candidates: [{ route: routeB, origin: 'task-explicit' }] });
  assert.deepEqual(explicit, { kind: 'rejected', issues: [{ route: routeB, reason: 'selection-disabled' }] });
});

test('A02 explicit child routes and effort-only changes must satisfy the enabled pool', () => {
  const inPool = childAuthority({ enabled: true, routes: [routeA] }, { provider: routeA.provider, model: routeA.model, effort: 'low' }, 'explicit-child');
  assert.equal(authorizeRequest({ authority: inPool, candidates: [] }).kind, 'authorized');
  const outside = childAuthority({ enabled: true, routes: [routeB] }, routeA, 'explicit-child');
  assert.deepEqual(authorizeRequest({ authority: outside, candidates: [] }), {
    kind: 'rejected', issues: [{ route: routeA, reason: 'outside-child-pool' }],
  });
});
