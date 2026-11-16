import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionId } from '@tandem-dsh/agent-teams-contracts';
import { authorizeRequest, deriveNativePool, inheritRouteAuthority, mainSelectionAuthority } from '@tandem-dsh/agent-teams-logic';
import { authority, childAuthority, routeA, routeB } from './fixtures.ts';

test('A01 Main primary A and inherited primary A are authorized while the child pool only allows B', () => {
  const main = authorizeRequest({
    authority: authority(),
    candidates: [{ route: routeB, origin: 'global-auto' }],
  });
  assert.equal(main.kind, 'authorized');
  if (main.kind !== 'authorized') return;
  assert.deepEqual(main.primary, routeA);
  assert.deepEqual(main.hops, []);
  assert.deepEqual(main.filteredHops, [{ route: routeB, reason: 'selection-disabled' }]);

  const inherited = authorizeRequest({
    authority: childAuthority({ enabled: true, routes: [routeB] }),
    candidates: [{ route: routeA, origin: 'role-auto' }, { route: routeB, origin: 'global-auto' }],
  });
  assert.equal(inherited.kind, 'authorized');
  if (inherited.kind !== 'authorized') return;
  assert.deepEqual(inherited.primary, routeA);
  assert.deepEqual(inherited.hops, [routeB]);
  assert.deepEqual(inherited.filteredHops, [{ route: routeA, reason: 'outside-child-pool' }]);
});

test('A01 inheritance follows the direct parent snapshot, not the root Main latest choice', () => {
  const main = mainSelectionAuthority({ sessionId: 'main' as SessionId, primary: routeA, selectionSeq: 1 });
  const manager = inheritRouteAuthority(main, 'manager' as SessionId);
  const worker = inheritRouteAuthority(manager, 'worker' as SessionId);
  assert.deepEqual(worker.primary, routeA);
  assert.equal(worker.primaryAuthority.kind, 'inherited');
  if (worker.primaryAuthority.kind !== 'inherited') return;
  assert.equal(worker.primaryAuthority.parentId, 'manager');
  assert.deepEqual(worker.primaryAuthority.inheritedAtCreation, routeA);
  // A later Main selection is a different snapshot and does not rewrite the child.
  const laterMain = mainSelectionAuthority({ sessionId: 'main' as SessionId, primary: routeB, selectionSeq: 2 });
  assert.deepEqual(worker.primaryAuthority.inheritedAtCreation, routeA);
  assert.notDeepEqual(worker.primaryAuthority.inheritedAtCreation, laterMain.primary);
});

test('A01 automatic selection cannot add the inherited primary to the native pool', () => {
  const allInherit = {
    version: 3 as const,
    roles: {
      'executor-light': { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      executor: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      mentor: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      reviewer: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      consultant: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      writer: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      frontend: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      media: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
      computer: { kind: 'inherit-parent' as const, fallback: [] as const, onUnavailable: 'stop' as const },
    },
    extraModels: [] as const,
  };
  const plan = deriveNativePool(allInherit);
  assert.deepEqual(plan, { enabled: false, allowedModels: [] });
  assert.equal(JSON.stringify(plan).includes('model-a'), false);
});
