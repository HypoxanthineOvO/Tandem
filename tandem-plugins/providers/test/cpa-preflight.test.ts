import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, mkdir, copyFile, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { configuredCpaAccounts, preflightCpaInventory, type CpaAccount } from '../src/cpa-account.js';
import { projectCpaPreflightConfig, cpaSwitchPreflight } from '../src/cpa-preflight.js';
import { compileProviderAccess, projectLegacy } from '../src/provider-access.js';
import { createCpaModelScheduler } from '../src/cpa-scheduler.js';
import { DEFAULT_EXPERT_ROUTING } from '../src/delegation.js';
import { migrateModelRouting } from '../src/model-routing.js';
import { productionRoutingV1 } from './production-routing-fixture.js';
const prefix = (index: number): CpaAccount => `cpa${index * 17 + 3}`;
const accounts = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `configured-${index}`, provider: 'claude-cpa', routeAccount: prefix(index) }));
const secret = 'fixture-sensitive-do-not-print';
for (const count of [1, 5, 9]) test(`empty or unrelated providerAccess preserves explicit legacy inventory (${count})`, () => {
  const old = accounts(count);
  for (const providerAccess of [{ version: 1, bindings: [] }, { version: 1, bindings: [{ id: 'relay-binding', scope: { kind: 'token' } }] }]) {
    assert.deepEqual(configuredCpaAccounts(old, providerAccess), old.map(row => row.routeAccount));
    assert.equal(preflightCpaInventory(old, providerAccess).source, 'accounts');
    assert.equal(preflightCpaInventory(old, providerAccess).ready, true);
  }
  const migrated = compileProviderAccess({ accounts: old, providerIds: ['anthropic'], relayDirectoryAccounts: [], quotaCards: {} });
  assert.deepEqual(configuredCpaAccounts(old, migrated), old.map(row => row.routeAccount));
  assert.deepEqual(projectLegacy(migrated).accounts, old);
  assert.equal(preflightCpaInventory(old, migrated).source, 'providerAccess');
});
test('explicit v1 CPA bindings are authoritative, including invalid or pending declarations', () => {
  const old = accounts(5), selected = { version: 1, bindings: [{ id: 'new-pair', routeAccount: prefix(9), pairing: 'paired' }] };
  assert.deepEqual(configuredCpaAccounts(old, selected), [prefix(9)]);
  assert.equal(preflightCpaInventory(old, selected).ready, true);
  for (const binding of [{ id: 'needs-pairing', pairing: 'pending' }, { id: 'invalid-pair', routeAccount: 'not-a-cpa-prefix' }]) {
    const value = preflightCpaInventory(old, { version: 1, bindings: [binding] });
    assert.equal(value.ready, false); assert.equal(value.inventoryCount, 0);
    assert.equal(value.source, 'providerAccess');
    assert.equal([...value.missingBindingRefs, ...value.invalidBindingRefs][0], binding.id);
  }
});
test('preflight reports only safe local references and exact declared inference blockers', () => {
  const raw = { accounts: [{ id: 'needs-pairing', provider: 'claude-cpa', credentialFile: `/not-opened/${secret}`, credentialRef: secret, unknownKey: secret }],
    expertRouting: { version: 2, roles: { mentor: { provider: 'anthropic', model: 'claude-fixture', effort: null }, arbitraryRole: secret } }, proxyUrl: secret };
  const safe = projectCpaPreflightConfig(raw);
  const value = cpaSwitchPreflight(safe, { provider: 'anthropic', model: `${prefix(2)}/claude-fixture` });
  assert.equal(value.canSwitch, false); assert.equal(value.exitCode, 2);
  assert.deepEqual(value.inventory.missingBindingRefs, ['needs-pairing']);
  assert.deepEqual(value.blockedRoutes.map(row => row.scope), ['main', 'role:mentor']);
  assert.equal(JSON.stringify(value).includes(secret), false);
  assert.equal(JSON.stringify(safe).includes('credential'), false);
});
test('preflight rejects duplicate mappings without outputting route or secret values in diagnostics', () => {
  const old = accounts(1), value = preflightCpaInventory([...old, { ...old[0]!, id: 'duplicate' }]);
  assert.equal(value.status, 'invalid'); assert.deepEqual(value.duplicateBindingRefs, ['duplicate']);
});
test('unrelated providerAccess cannot make an existing configured CPA request fail closed', async () => {
  const old = accounts(1), now = Date.parse('2026-11-15T00:00:00Z');
  const root = await mkdtemp(join(tmpdir(), 'vsp-preflight-dispatch-'));
  const scheduler = createCpaModelScheduler({ statePath: join(root, 'pin.json'), now: () => now,
    readConfiguredPrefixes: async () => configuredCpaAccounts(old, { version: 1, bindings: [] }),
    readPlan: async () => ({ checked_at: new Date(now).toISOString(), accounts: [{ prefix: prefix(0), eligible: true, weight: 1 }] }) });
  assert.equal(await scheduler('claude-fixture', 'fixture'), `${prefix(0)}/claude-fixture`);
});
async function command(profile: string, overlays: string[] = [], entry = fileURLToPath(new URL('../scripts/check-cpa-inventory.mjs', import.meta.url)), source = true) {
  const root = await mkdtemp(join(tmpdir(), 'vsp-preflight-cli-'));
  const filename = join(root, 'profile.yml'); await writeFile(filename, profile);
  const args = [...(source ? ['--import', 'tsx'] : []), entry, '--profile', filename];
  for (const [index, text] of overlays.entries()) { const path = join(root, `overlay-${index}.yml`); await writeFile(path, text); args.push('--overlay', path); }
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(result.stderr, ''); assert.equal(result.stdout.includes(secret), false);
  return { status: result.status, output: JSON.parse(result.stdout) };
}
test('standalone profile/overlay command exits zero only with usable inventory and keeps unrelated defaults', async () => {
  const profile = `- id: vsp-providers\n  config:\n    accounts:\n      - id: paired\n        provider: claude-cpa\n        routeAccount: ${prefix(0)}\n        credentialRef: ${secret}\n- id: agent-default-model\n  config:\n    provider: anthropic\n    model: claude-fixture\n`;
  const result = await command(profile, ['- id: vsp-providers\n  config:\n    providerAccess:\n      version: 1\n      bindings: []\n']);
  assert.equal(result.status, 0); assert.equal(result.output.canSwitch, true); assert.equal(result.output.inventory.inventoryCount, 1);
});
test('standalone missing-inventory command names blocked models/roles and returns a safe suggested fragment', async () => {
  const result = await command(`- insert:\n    - id: vsp-providers\n      config:\n        accounts:\n          - id: needs-pairing\n            provider: claude-cpa\n            credentialFile: /not-opened/${secret}\n        expertRouting:\n          version: 2\n          roles:\n            mentor:\n              provider: anthropic\n              model: claude-fixture\n              effort: null\n`);
  assert.equal(result.status, 2); assert.equal(result.output.canSwitch, false);
  assert.equal(result.output.blockedRoutes[0].scope, 'role:mentor'); assert.equal(result.output.blockedRoutes[0].model, 'claude-fixture');
  assert.ok(result.output.suggestedConfig.config.accounts[0].routeAccount.startsWith('<existing-'));
});
for (const source of [true, false]) test(`Cordis platform conditions in unrelated preset tools remain opaque (${source ? 'source' : 'built'})`, async () => {
  const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
  // Sanitized production structure: anchored toolset and overlay-local platform conditions.
  const profile = `- id: vsp-providers\n  config:\n    accounts:\n      - id: paired\n        provider: claude-cpa\n        routeAccount: ${prefix(0)}\n- id: preset-standard\n  config:\n    plugins:\n      - &toolset\n        id: shared-base-toolset\n        name: cordis:group\n        group: true\n        config:\n          - id: tool-bash\n            name: '@deepseek-ai/dsh-tool-bash'\n            disabled: !!js 'process.platform === ''win32'''\n          - id: tool-pwsh\n            name: '@deepseek-ai/dsh-tool-pwsh'\n            disabled: !!js 'process.platform !== ''win32'''\n- id: preset-other\n  config:\n    plugins: [*toolset]\n`;
  const overlay = `- id: preset-writing\n  config:\n    plugins:\n      - id: tool-bash\n        disabled: !!js '(() => { throw "${secret}" })()'\n`;
  const result = await command(profile, [overlay], entry, source);
  assert.equal(result.status, 0); assert.equal(result.output.inventory.inventoryCount, 1);
});
for (const field of ['config', 'disabled', 'id', 'insert', 'plugins']) test(`dynamic ${field} affecting inventory is rejected without evaluation`, async () => {
  const profile = `- id: vsp-providers\n  config:\n    accounts: []\n  ${field}: !!js '(() => { throw "${secret}" })()'\n`;
  // Duplicate fields also fail closed; id/insert/plugins exercise entry identity/traversal.
  const unique = field === 'config' ? profile.replace('  config:\n    accounts: []\n', '') : field === 'id' ? profile.replace('- id: vsp-providers\n', '- name: dsh-vsp-providers\n') : profile;
  const result = await command(unique);
  assert.equal(result.status, 2); assert.equal(result.output.error.code, 'UNSUPPORTED_YAML');
});
for (const source of [true, false]) test(`Cordis group entries share top-level inference checks (${source ? 'source' : 'built'})`, async () => {
  const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
  const group = (model: string) => `- name: cordis:group\n  group: true\n  config:\n    - id: vsp-providers\n      config:\n        accounts:\n          - id: paired\n            provider: claude-cpa\n            routeAccount: ${prefix(0)}\n    - name: '@deepseek-ai/dsh-agent-default-model'\n      config:\n        provider: anthropic\n        model: ${model}\n`;
  const ready = await command(group('claude-fixture'), [], entry, source);
  assert.equal(ready.status, 0); assert.equal(ready.output.inventory.inventoryCount, 1);
  const dynamic = await command(group(`!!js '(() => { throw "${secret}" })()'`), [], entry, source);
  assert.equal(dynamic.status, 2); assert.equal(dynamic.output.error.code, 'UNSUPPORTED_YAML');
  const missing = await command(group(`${prefix(50)}/claude-fixture`), [], entry, source);
  assert.equal(missing.status, 2); assert.equal(missing.output.blockedRoutes[0].scope, 'main');
});
for (const position of ['metadata', 'unknown-config', 'unknown-container']) test(`unknown dynamic ${position} fails closed`, async () => {
  const base = `- id: vsp-providers\n  config:\n    accounts: []\n`;
  const expression = `!!js '(() => { throw "${secret}" })()'`;
  const unknown = position === 'metadata' ? `- id: other\n  futureContainer: ${expression}\n` : position === 'unknown-config'
    ? `- id: other\n  config:\n    arbitrary: ${expression}\n` : `- id: other\n  plugins:\n    futureContainer: ${expression}\n`;
  const result = await command(base + unknown);
  assert.equal(result.status, 2); assert.equal(result.output.error.code, 'UNSUPPORTED_YAML');
});
test('known skill directory expressions remain opaque without allowing unknown nested values', async () => {
  const profile = `- id: vsp-providers\n  config:\n    accounts:\n      - id: paired\n        provider: claude-cpa\n        routeAccount: ${prefix(0)}\n- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - !!js '(() => { throw "${secret}" })()'\n`;
  assert.equal((await command(profile)).status, 0);
  assert.equal((await command(profile.replace('customSkillDirs:', 'unknownDirectories:'))).status, 2);
});
for (const source of [true, false]) test(`id-only overlay cannot dynamically disable an inference container (${source ? 'source' : 'built'})`, async () => {
  const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
  const profile = `- id: routing-group\n  name: cordis:group\n  group: true\n  config:\n    - id: inner-group\n      name: cordis:group\n      group: true\n      config:\n        - id: vsp-providers\n          config:\n            accounts:\n              - id: paired\n                provider: claude-cpa\n                routeAccount: ${prefix(0)}\n- id: tool-bash\n  name: '@deepseek-ai/dsh-tool-bash'\n`;
  for (const id of ['routing-group', 'inner-group', 'vsp-providers', 'unknown-entry']) {
    const result = await command(profile, [`- id: ${id}\n  disabled: !!js 'true'\n`], entry, source);
    assert.equal(result.status, 2); assert.equal(result.output.error.code, 'UNSUPPORTED_YAML');
  }
  const leaf = await command(profile, [`- id: tool-bash\n  disabled: !!js 'process.platform === "win32"'\n`], entry, source);
  assert.equal(leaf.status, 0);
});
test('standalone unsupported/dynamic YAML is rejected without evaluating or echoing it', async () => {
  const result = await command(`- id: vsp-providers\n  config: !!js/function >\n    function () { throw '${secret}'; }\n`);
  assert.equal(result.status, 2); assert.equal(result.output.error.code, 'UNSUPPORTED_YAML');
});


test('packaged preflight runs without source/tsx and matches sanitized source-mode exit codes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-preflight-package-'));
  await mkdir(join(root, 'lib')); await mkdir(join(root, 'node_modules'));
  const entry = join(root, 'lib', 'check-cpa-inventory.mjs');
  await copyFile(fileURLToPath(new URL('../lib/check-cpa-inventory.mjs', import.meta.url)), entry);
  const yaml = dirname(createRequire(import.meta.url).resolve('yaml/package.json'));
  await symlink(yaml, join(root, 'node_modules', 'yaml'), 'dir');
  for (const paired of [false, true]) {
    const config = [{ id: 'vsp-providers', config: { accounts: paired ? accounts(1) : [] } }];
    const source = await command(JSON.stringify(config));
    const bundled = await command(JSON.stringify(config), [], entry, false);
    assert.equal(bundled.status, paired ? 0 : 2); assert.deepEqual(bundled, source);
  }
});


for (const target of ['main', 'role'] as const) test(`model-only ${target} overlay cannot hide an unconfigured CPA account`, async () => {
  const registered = accounts(1);
  const profile = [{ id: 'vsp-providers', config: { accounts: registered, ...(target === 'role' ? { expertRouting: { version: 2, roles: { mentor: { provider: 'anthropic', model: 'claude-fixture' } } } } : {}) } },
    ...(target === 'main' ? [{ id: 'agent-default-model', config: { provider: 'anthropic', model: 'claude-fixture' } }] : [])];
  const model = `${prefix(50)}/claude-fixture`;
  const overlay = target === 'main' ? [{ id: 'agent-default-model', config: { model } }]
    : [{ id: 'vsp-providers', config: { expertRouting: { roles: { mentor: { model } } } } }];
  for (const source of [true, false]) {
    const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
    const result = await command(JSON.stringify(profile), [JSON.stringify(overlay)], entry, source);
    assert.equal(result.status, 2); assert.equal(result.output.canSwitch, false);
    assert.equal(result.output.blockedRoutes[0].model, model);
  }
});
for (const branch of ['gpt', 'other'] as const) test(`retry-only overlay preserves previously configured ${branch} fallback targets`, async () => {
  const blocked = { provider: 'anthropic', model: `${prefix(60)}/claude-fixture` };
  const profile = [{ id: 'vsp-providers', config: { accounts: accounts(1), fallbackPolicy: branch === 'gpt' ? { gpt: { other: [blocked] } } : { other: [blocked] } } }];
  const overlay = [{ id: 'vsp-providers', config: { fallbackPolicy: { retry: { maxRetries: 3 } } } }];
  const result = await command(JSON.stringify(profile), [JSON.stringify(overlay)]);
  assert.equal(result.status, 2); assert.equal(result.output.blockedRoutes[0].model, blocked.model);
  const clear = [{ id: 'vsp-providers', config: { fallbackPolicy: branch === 'gpt' ? { gpt: { other: [] } } : { other: [] } } }];
  assert.equal((await command(JSON.stringify(profile), [JSON.stringify(overlay), JSON.stringify(clear)])).status, 0);
});


for (const [role, family] of [['writer', 'gemini'], ['frontend', 'opus']] as const) test(`retry-only overlay preserves explicit ${role} ${family} fallback dependencies in source and built preflight`, async () => {
  const blocked = { provider: 'anthropic', model: `${prefix(70)}/claude-fixture` };
  const profile = [{ id: 'vsp-providers', config: { accounts: accounts(1), fallbackPolicy: { roles: { [role]: { [family]: [blocked] } } } } }];
  const overlay = [{ id: 'vsp-providers', config: { fallbackPolicy: { retry: { maxRetries: 3 } } } }];
  for (const source of [true, false]) {
    const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
    const result = await command(JSON.stringify(profile), [JSON.stringify(overlay)], entry, source);
    assert.equal(result.status, 2); assert.equal(result.output.blockedRoutes[0].model, blocked.model);
    assert.equal(result.output.blockedRoutes[0].scope, `policy-role:${role}:${family}`);
    const clear = [{ id: 'vsp-providers', config: { fallbackPolicy: { roles: { [role]: { [family]: [] } } } } }];
    assert.equal((await command(JSON.stringify(profile), [JSON.stringify(overlay), JSON.stringify(clear)], entry, source)).status, 0);
  }
});
test('canonical role chain overrides a legacy alias rather than resurrecting an obsolete target', async () => {
  const profile = [{ id: 'vsp-providers', config: { accounts: accounts(1), fallbackPolicy: { roles: { writing: { gemini: [{ provider: 'anthropic', model: `${prefix(80)}/claude-fixture` }] } } } } }];
  const overlay = [{ id: 'vsp-providers', config: { fallbackPolicy: { roles: { writer: { gemini: [] } } } } }];
  for (const source of [true, false]) {
    const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
    assert.equal((await command(JSON.stringify(profile), [JSON.stringify(overlay)], entry, source)).status, 0);
  }
});
for (const selected of ['coder-hard', 'plan-default'] as const) test(`v1 preflight reuses effective mentor selection (${selected}) in source and built mode`, async () => {
  const routing = structuredClone(productionRoutingV1);
  const blocked = { provider: 'anthropic', model: `${prefix(90)}/claude-fixture`, effort: null, fallback: null };
  if (selected === 'coder-hard') routing.roles.coder.hard = blocked as typeof routing.roles.coder.hard;
  else { delete (routing.roles.coder as { hard?: unknown }).hard; routing.roles.plan.default = blocked as typeof routing.roles.plan.default; }
  const profile = [{ id: 'vsp-providers', config: { accounts: accounts(1), expertRouting: routing } }];
  for (const source of [true, false]) {
    const entry = fileURLToPath(new URL(source ? '../scripts/check-cpa-inventory.mjs' : '../lib/check-cpa-inventory.mjs', import.meta.url));
    const result = await command(JSON.stringify(profile), [], entry, source);
    assert.equal(result.status, 2); assert.ok(result.output.blockedRoutes.some((route: { scope: string; model: string }) => route.scope === 'role:mentor' && route.model === blocked.model));
  }
});
test('v1 preflight never adds undeclared optional role recommendations as new authority', () => {
  const routing = structuredClone(productionRoutingV1);
  delete (routing.roles as { writing?: unknown }).writing; delete (routing.roles as { media?: unknown }).media; delete (routing.roles as { computer?: unknown }).computer;
  const projected = projectCpaPreflightConfig({ accounts: accounts(1), expertRouting: routing });
  const names = Object.keys(projected.roles as Record<string, unknown>);
  assert.equal(names.includes('writer'), false); assert.equal(names.includes('media'), false); assert.equal(names.includes('computer'), false);
  assert.ok(names.includes('mentor'));
});


test('v3 preflight compiles the effective model and rejects a missing declared CPA binding', async () => {
  const { modelRouting, expertRouting } = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  const role = expertRouting.roles.executor!;
  const blocked = 'cpa99/claude-fixture';
  modelRouting.models['preflight-missing-cpa'] = { id: 'preflight-missing-cpa', vendor: 'fixture', name: 'Synthetic CPA', family: 'gpt',
    implementations: { anthropic: { provider: 'anthropic', model: blocked } } };
  role.onAllSourcesDown = { mode: 'fallback', models: ['preflight-missing-cpa'], returnAfterMinutes: null };
  const profile = [{ id: 'vsp-providers', config: { accounts: accounts(1), modelRouting, expertRouting } }];
  const result = await command(JSON.stringify(profile), [], fileURLToPath(new URL('../scripts/check-cpa-inventory.mjs', import.meta.url)), true);
  assert.equal(result.status, 2);
  assert.equal(result.output.gatewayPairing, 'unverified');
  assert.ok(result.output.blockedRoutes.some((route: { scope: string; model: string }) => route.scope === 'role:executor' && route.model === blocked));
});

test('renamed package checks configured gateway names and named wire accounts', async () => {
  const profile = [
    { id: 'tandem-providers', name: 'tandem-providers', config: {
      cpaPoolProviders: ['example-cpa'],
      accounts: [{ id: 'cpa-acct-1', provider: 'claude-cpa', routeAccount: 'cpa-acct-1', poolPriority: 4 }],
    } },
    { id: 'agent-default-model', config: { provider: 'example-cpa', model: 'cpa-acct-1/claude-fixture' } },
  ];
  for (const built of [false, true]) {
    const ready = await command(JSON.stringify(profile), [], fileURLToPath(new URL(built ? '../lib/check-cpa-inventory.mjs' : '../scripts/check-cpa-inventory.mjs', import.meta.url)), !built);
    assert.equal(ready.status, 0);
    profile[1]!.config!.model = 'cpa-acct-2/claude-fixture';
    const missing = await command(JSON.stringify(profile), [], fileURLToPath(new URL(built ? '../lib/check-cpa-inventory.mjs' : '../scripts/check-cpa-inventory.mjs', import.meta.url)), !built);
    assert.equal(missing.status, 2);
    profile[1]!.config!.model = 'cpa-acct-1/claude-fixture';
  }
});
