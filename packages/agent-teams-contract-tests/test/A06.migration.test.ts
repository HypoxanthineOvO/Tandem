import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeExpertRoutingV3 } from '@tandem-dsh/agent-teams-contracts';
import { migrateV1ToV3, migrateV2ToV3, validateRoutingEdit } from '@tandem-dsh/agent-teams-logic';
import { routeA, routeB } from './fixtures.ts';

function v2(executor: unknown) {
  const inherit = { provider: 'alpha', model: 'model-a', effort: null, fallback: null };
  return {
    version: 2,
    roles: {
      'executor-light': inherit, executor, mentor: inherit, reviewer: inherit, consultant: inherit,
      writer: inherit, frontend: inherit, media: inherit, computer: inherit,
    },
  };
}

test('A06 V1 and V2 imports keep missing roles as pure inheritance and never lose models', () => {
  const v1 = {
    version: 1,
    roles: {
      explore: { default: { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null } },
      coder: { default: { provider: 'alpha', model: 'model-a', effort: null, fallback: null } },
      frontend: { default: { provider: 'alpha', model: 'model-a', effort: null, fallback: null } },
      plan: { default: { provider: 'alpha', model: 'model-a', effort: null, fallback: null } },
      reviewer: { default: { provider: 'alpha', model: 'model-a', effort: null, fallback: null } },
      consultant: { default: { provider: 'alpha', model: 'model-a', effort: null, fallback: null } },
    },
  };
  const v1Outcome = migrateV1ToV3(v1);
  assert.deepEqual(v1Outcome.routing.roles.writer, { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' });
  assert.ok(v1Outcome.pending.some(item => item.kind === 'missing-role'));
  const v2Outcome = migrateV2ToV3(v2({ provider: 'beta', model: 'model-b', effort: 'low', fallback: null }));
  assert.equal(v2Outcome.routing.roles.executor.kind, 'exact');
  assert.deepEqual(v2Outcome.retainedModels.map(route => `${route.provider}/${route.model}`), ['alpha/model-a', 'beta/model-b']);
});

test('A06 V3 fallback chains accept zero, one and three hops and reject four', () => {
  const inherit = { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' };
  const baseRoles = {
    'executor-light': inherit, mentor: inherit, reviewer: inherit, consultant: inherit,
    writer: inherit, frontend: inherit, media: inherit, computer: inherit,
  };
  const v3 = (chain: unknown) => ({
    version: 3,
    roles: { ...baseRoles, executor: { kind: 'exact', primary: { provider: 'alpha', model: 'model-a' }, fallback: chain, onUnavailable: 'stop' } },
    extraModels: [],
  });
  assert.equal(decodeExpertRoutingV3(v3([])).roles.executor.kind === 'exact' ? decodeExpertRoutingV3(v3([])).roles.executor.fallback.length : -1, 0);
  assert.equal((decodeExpertRoutingV3(v3([{ provider: 'b1', model: 'm' }])).roles.executor as { fallback: readonly unknown[] }).fallback.length, 1);
  assert.equal((decodeExpertRoutingV3(v3([{ provider: 'b1', model: 'm' }, { provider: 'b2', model: 'm' }, { provider: 'b3', model: 'm' }])).roles.executor as { fallback: readonly unknown[] }).fallback.length, 3);
  assert.throws(
    () => decodeExpertRoutingV3(v3([{ provider: 'b1', model: 'm' }, { provider: 'b2', model: 'm' }, { provider: 'b3', model: 'm' }, { provider: 'b4', model: 'm' }])),
    /routing\.roles\.executor\.fallback/u,
  );
});

test('A06 deleting a referenced model fails the save and is not added back automatically', () => {
  const inherit = { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' };
  const routing = {
    version: 3,
    roles: {
      'executor-light': inherit,
      executor: { kind: 'exact', primary: routeA, fallback: [routeB], onUnavailable: 'fallback' },
      mentor: inherit, reviewer: inherit, consultant: inherit, writer: inherit, frontend: inherit, media: inherit, computer: inherit,
    },
    extraModels: [],
  };
  const issues = validateRoutingEdit({ routing, desiredPool: [{ provider: routeB.provider, model: routeB.model }], sourceRevision: 'rev-1', poolRevision: 2 });
  assert.deepEqual(issues, [{ code: 'primary-not-in-desired-pool', role: 'executor', route: { provider: routeA.provider, model: routeA.model } }]);
});
