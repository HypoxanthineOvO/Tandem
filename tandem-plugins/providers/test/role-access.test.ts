import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot } from '@deepseek-ai/dsh-app-boot';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import * as vsp from '../src/index.js';
import { DEFAULT_EXPERT_ROUTING } from '../src/delegation.js';
import { materializeExpertRoutingV4, migrateModelRouting, ModelRoutingError, parseExpertRoutingConfig, resolveRoleTier } from '../src/model-routing.js';
import { configureExpertRoles, ROLE_INFO } from '../src/role-identity.js';

const readonlyRoles = ['reviewer', 'reviewer-doc', 'consultant'];

for (const version of [3, 4]) {
  const base = migrateModelRouting(DEFAULT_EXPERT_ROUTING);
  const expertRouting = version === 3 ? base.expertRouting : materializeExpertRoutingV4(base.expertRouting);
  const parse = (value: unknown) => parseExpertRoutingConfig(value, structuredClone(base.modelRouting));
  test(`v${version} rejects write access for each built-in read-only role`, () => {
    assert.deepEqual(parse(expertRouting), expertRouting);
    for (const role of readonlyRoles) {
      const invalid = structuredClone(expertRouting);
      invalid.roles[role]!.access = 'write';
      assert.throws(() => parse(invalid), (error: unknown) => error instanceof ModelRoutingError && error.issues[0]?.startsWith(`roles.${role}.access must be "read"`) === true);
      const selected = resolveRoleTier({ ...base, expertRouting: invalid }, role);
      assert.equal(selected?.mode === 'route' && selected.access, 'read');
    }
    const valid = structuredClone(expertRouting);
    valid.roles['custom-read'] = { ...valid.roles.reviewer!, label: 'Custom read-only' };
    valid.roles['custom-write'] = { ...valid.roles.executor!, label: 'Custom writable' };
    valid.roles.mentor!.access = 'read';
    assert.deepEqual(parse(valid), valid);
  });

  test(`v${version} Loader rejects the whole invalid VSP entry and keeps the last active configuration`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vsp-role-access-'));
    const file = join(dir, 'cordis.yml');
    let ctx: Awaited<ReturnType<typeof boot>> | undefined;
    t.after(async () => {
      try { await ctx?.fiber.dispose(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    });
    await writeFile(file, '[]\n');
    ctx = await boot('vsp-role-access', file, [], async owner => {
      await owner.plugin(LlmRuntime);
      owner.provide('credentials', {});
      owner.provide('authorization', { registerFlow: () => () => {} });
      owner.provide('sessions', {});
      owner.provide('sessionQuery', {});
      owner.loader.builtins['vsp-test'] = vsp;
    });
    const config = { expertRouting, modelRouting: base.modelRouting };
    const entryId = await ctx.loader.create({ name: 'cordis:vsp-test', config });
    const entry = ctx.loader.resolve(entryId);
    const fiber = entry.fiber!;
    await fiber.await();
    const active = fiber.effectiveConfig as ReturnType<typeof vsp.Config>;
    const warning = t.mock.method(ctx.logger, 'warn', (..._args: unknown[]) => {});

    const invalid = structuredClone(config);
    invalid.expertRouting.roles.reviewer!.access = 'write';
    invalid.expertRouting.roles.reviewer!.label = 'Invalid reviewer';
    invalid.modelRouting.display.hiddenCards = ['invalid-candidate'];
    await entry.update({ config: invalid });
    assert.equal(entry.fiber, fiber);
    assert.equal(fiber.effectiveConfig, active);
    assert.deepEqual(active.expertRouting.get(), expertRouting);
    assert.deepEqual(active.modelRouting.get(), config.modelRouting);
    assert.ok(warning.mock.calls.some(call => call.arguments.some(argument => argument instanceof ModelRoutingError && argument.message.startsWith('roles.reviewer.access'))));

    const valid = structuredClone(config);
    valid.expertRouting.roles.reviewer!.label = 'Renamed reviewer';
    await entry.update({ config: valid });
    assert.equal(entry.fiber, fiber);
    assert.equal(fiber.effectiveConfig, active);
    assert.deepEqual(active.expertRouting.get(), valid.expertRouting);
  });
}

test('a metadata replacement preserves the read-only ceiling without freezing normal role edits', t => {
  const previous = structuredClone(ROLE_INFO);
  t.after(() => configureExpertRoles(previous));
  configureExpertRoles({
    reviewer: { ...previous.reviewer!, access: 'write', label: 'New reviewer label' },
    executor: { ...previous.executor!, access: 'read' },
    'custom-write': { label: 'Custom writable', access: 'write', description: '' },
  });
  assert.equal(ROLE_INFO.reviewer!.access, 'read');
  assert.equal(ROLE_INFO.reviewer!.label, 'New reviewer label');
  assert.equal(ROLE_INFO.executor!.access, 'read');
  assert.equal(ROLE_INFO['custom-write']!.access, 'write');
  assert.equal(ROLE_INFO.consultant, undefined);
});
