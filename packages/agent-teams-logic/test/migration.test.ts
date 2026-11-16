import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeExpertRoutingV3 } from '@tandem-dsh/agent-teams-contracts';
import { migrateV1ToV3, migrateV2ToV3, pendingExtraModels } from '../src/index.ts';
import { syntheticRoutingV1 } from './fixtures/synthetic-routing-v1.ts';
import { routingV2 } from './fixtures/routing-v2.ts';

type LegacyRouteLike = { provider: string; model: string; effort: string | null; fallback: { provider: string; model: string } | null };

/** Every model the baseline `allowedExpertModels` kept from a V1 value. */
function legacyModels(value: { roles: Record<string, Record<string, LegacyRouteLike>>; extraModels?: { provider: string; model: string }[] }): string[] {
  const models = new Set<string>();
  for (const branches of Object.values(value.roles)) {
    for (const route of Object.values(branches)) {
      models.add(`${route.provider}/${route.model}`);
      if (route.fallback) models.add(`${route.fallback.provider}/${route.fallback.model}`);
    }
  }
  for (const route of value.extraModels ?? []) models.add(`${route.provider}/${route.model}`);
  return [...models].sort();
}

function primaryOf(outcome: ReturnType<typeof migrateV1ToV3>, role: 'executor-light' | 'executor' | 'mentor' | 'writer') {
  const entry = outcome.routing.roles[role];
  assert.equal(entry.kind, 'exact');
  if (entry.kind !== 'exact') throw new Error('unreachable');
  return entry.primary;
}

test('V1 migration matches the baseline role/tier mapping and is deterministic', () => {
  const outcome = migrateV1ToV3(syntheticRoutingV1);
  assert.equal(outcome.routing.version, 3);
  assert.deepEqual(Object.keys(outcome.routing.roles).sort(), ['computer', 'consultant', 'executor', 'executor-light', 'frontend', 'media', 'mentor', 'reviewer', 'writer']);
  const shape = (route: { provider: string; model: string; effort: string | null }) => ({ provider: route.provider, model: route.model, ...(route.effort === null ? {} : { effort: route.effort }) });
  assert.deepEqual(primaryOf(outcome, 'executor-light'), shape(syntheticRoutingV1.roles.explore.default));
  assert.deepEqual(primaryOf(outcome, 'executor'), shape(syntheticRoutingV1.roles.coder.default));
  assert.deepEqual(primaryOf(outcome, 'mentor'), shape(syntheticRoutingV1.roles.coder.hard));
  assert.deepEqual(primaryOf(outcome, 'writer'), shape(syntheticRoutingV1.roles.writing.default));
  assert.deepEqual(migrateV1ToV3(syntheticRoutingV1), outcome);
  assert.doesNotThrow(() => decodeExpertRoutingV3(outcome.routing));
});

test('V1 mentor uses plan.default when coder.hard is absent', () => {
  const input = structuredClone(syntheticRoutingV1) as any;
  delete input.roles.coder.hard;
  const outcome = migrateV1ToV3(input);
  const plan = syntheticRoutingV1.roles.plan.default;
  assert.deepEqual(primaryOf(outcome, 'mentor'), { provider: plan.provider, model: plan.model, ...(plan.effort === null ? {} : { effort: plan.effort }) });
});

test('V1 dropped tiers and their fallbacks stay as pending extra models; no legacy model is lost', () => {
  const input = structuredClone(syntheticRoutingV1) as any;
  input.roles.frontend.high.fallback = { provider: 'custom', model: 'old-tier-backup', effort: null };
  const outcome = migrateV1ToV3(input);
  const retained = outcome.retainedModels.map(route => `${route.provider}/${route.model}`).sort();
  assert.deepEqual(retained, legacyModels(input));
  const pending = pendingExtraModels(outcome).map(route => `${route.provider}/${route.model}`);
  assert.ok(pending.includes('custom/old-tier-backup'), 'fallback of an unselected tier stays selectable');
  assert.ok(pending.includes('anthropic/model-large'));
  assert.equal(new Set(retained).size, retained.length);
  assert.doesNotThrow(() => decodeExpertRoutingV3(outcome.routing));
});

test('V1 optional legacy roles that were never selected become inherit-parent with no personal default model', () => {
  const input = structuredClone(syntheticRoutingV1) as any;
  // media/computer/writing were optional in the legacy parser; the baseline filled
  // personal defaults for them, while V3 must store pure inheritance instead.
  delete input.roles.writing;
  delete input.roles.media;
  const outcome = migrateV1ToV3(input);
  assert.deepEqual(outcome.routing.roles.writer, { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' });
  assert.deepEqual(outcome.routing.roles.media, { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' });
  assert.ok(outcome.pending.some(item => item.kind === 'missing-role' && item.role === 'writer'));
});

test('V2 migration keeps exact primaries, drops fallback effort and preserves onUnavailable', () => {
  const outcome = migrateV2ToV3(routingV2);
  const mentor = outcome.routing.roles.mentor;
  assert.equal(mentor.kind, 'exact');
  if (mentor.kind !== 'exact') throw new Error('unreachable');
  assert.deepEqual(mentor.primary, routingV2.roles.mentor && { provider: 'fixture-alpha', model: 'model-reasoning', effort: 'high' });
  assert.deepEqual(mentor.fallback, [{ provider: 'kimi-coding', model: 'k3.1-pro' }]);
  assert.equal(mentor.onUnavailable, 'fallback');
  assert.equal(outcome.routing.roles.reviewer.kind, 'exact');
  assert.deepEqual(outcome.routing.roles.reviewer.fallback, [{ provider: 'zai-coding-cn', model: 'glm-5.3' }]);
  assert.deepEqual(outcome.routing.extraModels, [{ provider: 'devin', model: 'swe-2' }]);
  assert.deepEqual(migrateV2ToV3(routingV2), outcome);
  assert.doesNotThrow(() => decodeExpertRoutingV3(outcome.routing));
});

test('V2 missing onUnavailable saves as stop and asks for confirmation instead of guessing', () => {
  const input = structuredClone(routingV2) as any;
  delete input.roles.consultant.onUnavailable;
  const outcome = migrateV2ToV3(input);
  const entry = outcome.routing.roles.consultant;
  assert.equal(entry.onUnavailable, 'stop');
  assert.ok(outcome.pending.some(item => item.kind === 'on-unavailable-unconfirmed' && item.role === 'consultant'));
});
