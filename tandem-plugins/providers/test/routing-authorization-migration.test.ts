import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_EXPERT_ROUTING } from '../src/delegation.js';
import { migrateModelRouting, planModelSources } from '../src/model-routing.js';
import type { FallbackPolicy } from '../src/fallback-policy.js';

const globalPolicy: FallbackPolicy = { gpt: { other: [{ provider: 'example-alt-relay', model: 'k3.1-pro' }, { provider: 'zai-coding-cn', model: 'glm-5.3' }] } };
test('production-shaped five GPT roles retain only their explicit same-model authorization', () => {
  const legacy = structuredClone(DEFAULT_EXPERT_ROUTING);
  const roles = ['executor-light', 'executor', 'mentor', 'reviewer', 'computer'];
  for (const role of roles) {
    const model = ['mentor', 'reviewer'].includes(role) ? 'gpt-6-astra' : 'gpt-6.1-sol';
    legacy.roles[role] = { provider: 'example-codex-gateway', model, effort: 'high', fallback: { provider: 'openai-codex', model, effort: 'high' }, onUnavailable: 'fallback' };
  }
  const migrated = migrateModelRouting(legacy, globalPolicy);
  for (const role of roles) {
    assert.deepEqual(migrated.expertRouting.roles[role]!.onAllSourcesDown, { mode: 'stop' }, role);
    const routes = planModelSources(migrated, legacy.roles[role]!, { role });
    assert.ok(routes.length >= 2);
    assert.ok(routes.some(route => route.provider === 'openai-codex'));
    assert.ok(routes.every(route => route.canonicalModel === migrated.expertRouting.roles[role]!.model));
  }
});
test('an explicit cross-model fallback excludes global additions even inside the same family', () => {
  const legacy = structuredClone(DEFAULT_EXPERT_ROUTING);
  legacy.roles.executor = { provider: 'example-codex-gateway', model: 'gpt-6.1-sol', effort: 'high', fallback: { provider: 'openai-codex', model: 'gpt-6-astra', effort: 'high' }, onUnavailable: 'fallback' };
  const migrated = migrateModelRouting(legacy, globalPolicy);
  assert.deepEqual(migrated.expertRouting.roles.executor!.onAllSourcesDown, { mode: 'fallback', models: ['gpt-6-astra'], returnAfterMinutes: 10 });
});
test('a role with no explicit fallback inherits global cross-canonical models rather than only their source', () => {
  const legacy = structuredClone(DEFAULT_EXPERT_ROUTING);
  legacy.roles.executor = { provider: 'example-codex-gateway', model: 'gpt-6.1-sol', effort: 'high', fallback: null };
  const policy: FallbackPolicy = { gpt: { other: [{ provider: 'openai-codex', model: 'gpt-6-astra' }, ...globalPolicy.gpt!.other!] } };
  const migrated = migrateModelRouting(legacy, policy);
  assert.deepEqual(migrated.expertRouting.roles.executor!.onAllSourcesDown, { mode: 'fallback', models: ['gpt-6-astra', 'k3.1-pro', 'glm-5.3'], returnAfterMinutes: 10 });
});
test('explicit stop and explicitly empty v2 fallback routes do not inherit a global cross-model grant', () => {
  for (const onUnavailable of ['stop', 'fallback'] as const) {
    const legacy = structuredClone(DEFAULT_EXPERT_ROUTING);
    legacy.roles.executor = { provider: 'example-codex-gateway', model: 'gpt-6.1-sol', effort: 'high', fallback: null, onUnavailable };
    assert.deepEqual(migrateModelRouting(legacy, globalPolicy).expertRouting.roles.executor!.onAllSourcesDown, { mode: 'stop' });
  }
});
