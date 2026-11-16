import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractDecodeError, decodeExpertRoutingV3 } from '@tandem-dsh/agent-teams-contracts';
import { authorizeRequest, deriveNativePool, migrateV2ToV3, validateRoutingEdit } from '@tandem-dsh/agent-teams-logic';
import { childAuthority, routeA, routeB } from './fixtures.ts';

function routingWith(roleEntry: unknown, extraModels: readonly { provider: string; model: string }[] = []) {
  const base = {
    'executor-light': { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    executor: roleEntry,
    mentor: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    reviewer: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    consultant: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    writer: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    frontend: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    media: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
    computer: { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' },
  };
  return { version: 3, roles: base, extraModels };
}

function decodePath(run: () => unknown): string {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ContractDecodeError);
    return true;
  });
  try { run(); } catch (error) { return (error as ContractDecodeError).path; }
  throw new Error('unreachable');
}

test('A05 explicit illegal chains, duplicate hops and fallback effort are rejected before any write', () => {
  const fourHops = routingWith({ kind: 'exact', primary: routeA, fallback: [
    { provider: 'h1', model: 'm' }, { provider: 'h2', model: 'm' }, { provider: 'h3', model: 'm' }, { provider: 'h4', model: 'm' },
  ], onUnavailable: 'fallback' });
  assert.equal(decodePath(() => decodeExpertRoutingV3(fourHops)), 'routing.roles.executor.fallback');
  const withEffort = routingWith({ kind: 'exact', primary: routeA, fallback: [{ provider: 'h1', model: 'm', effort: 'high' }], onUnavailable: 'fallback' });
  assert.equal(decodePath(() => decodeExpertRoutingV3(withEffort)), 'routing.roles.executor.fallback[0].effort');
  const duplicate = routingWith({ kind: 'exact', primary: routeA, fallback: [{ provider: routeA.provider, model: routeA.model }], onUnavailable: 'fallback' });
  assert.equal(decodePath(() => decodeExpertRoutingV3(duplicate)), 'routing.roles.executor.fallback[0]');
  const repeatedHop = routingWith({ kind: 'exact', primary: routeA, fallback: [{ provider: 'h1', model: 'm' }, { provider: 'h1', model: 'm' }], onUnavailable: 'fallback' });
  assert.equal(decodePath(() => decodeExpertRoutingV3(repeatedHop)), 'routing.roles.executor.fallback[1]');
});

test('A05 an explicit task chain with an illegal hop rejects the whole request', () => {
  const authority = childAuthority({ enabled: true, routes: [routeB] });
  const result = authorizeRequest({
    authority,
    candidates: [
      { route: routeB, origin: 'task-explicit' },
      { route: routeA, origin: 'task-explicit' },
    ],
  });
  assert.deepEqual(result, { kind: 'rejected', issues: [{ route: routeA, reason: 'outside-child-pool' }] });
});

test('A05 changing a model without Effort uses the model default', () => {
  const v2 = {
    version: 2,
    roles: {
      'executor-light': { provider: 'alpha', model: 'model-a', effort: 'high', fallback: null },
      executor: { provider: 'alpha', model: 'model-a', effort: null, fallback: { provider: 'beta', model: 'model-b', effort: 'medium' }, onUnavailable: 'fallback' },
      mentor: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
      reviewer: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
      consultant: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
      writer: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
      frontend: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
      media: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
      computer: { provider: 'alpha', model: 'model-a', effort: null, fallback: null },
    },
  };
  const outcome = migrateV2ToV3(v2);
  const executor = outcome.routing.roles.executor;
  assert.equal(executor.kind, 'exact');
  if (executor.kind !== 'exact') return;
  assert.equal(executor.primary.effort, undefined);
  assert.deepEqual(executor.fallback, [{ provider: 'beta', model: 'model-b' }]);
  assert.equal('effort' in executor.fallback[0]!, false);
});

test('A05 a save draft whose pool dropped a referenced model fails and is not repaired in place', () => {
  const routing = routingWith({ kind: 'exact', primary: routeB, fallback: [], onUnavailable: 'stop' });
  const issues = validateRoutingEdit({ routing, desiredPool: [], sourceRevision: 'rev-1', poolRevision: 1 });
  assert.deepEqual(issues, [{ code: 'primary-not-in-desired-pool', role: 'executor', route: routeB }]);
  // The routing value still references the model; nothing may silently re-add it to the pool.
  assert.deepEqual(deriveNativePool(routing as unknown as never).allowedModels, [routeB]);
});
