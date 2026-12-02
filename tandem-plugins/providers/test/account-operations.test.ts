import { buildStatusQuotaRows } from '../src/client/status-board/quota-view.js';
import { parse as parseYaml } from 'yaml';
import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { SettingsPresentation } from '@deepseek-ai/dsh-settings';
import type { ConsoleV3Result, ConsoleV3View, ProviderBindingView } from '../src/console-v3-contract.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot } from '@deepseek-ai/dsh-app-boot';
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionId, pluginRecordOf } from '@deepseek-ai/dsh-session';
import type { SourceHealthAttempt } from '../src/source-health-attempts.js';
import { apply } from '../src/index.js';
import type { AccountBinding } from '../src/accounts.js';
import { isAccountId } from '../src/account-id.js';
import { exportCpaInventory } from '../src/cpa-account.js';
import { compileProviderAccess } from '../src/provider-access.js';
import { createProviderBindingController } from '../src/provider-binding.js';
import { parseRouteEvent } from '../src/route-events-contract.js';
import { parseQuotaPreferences, type QuotaPreferences } from '../src/quota-cards.js';
import { DEFAULT_REFRESH, type ProviderAccessModel, type QuotaCardsResponse, type SourceConnection } from '../src/quota-types.js';

const fixtureHome = await mkdtemp(join(tmpdir(), 'vsp-auth-regression-'));
const originalHome = process.env.HOME;
process.env.HOME = fixtureHome;
after(async () => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; await rm(fixtureHome, { recursive: true, force: true }); });
type RecordValue = { kind: 'grant'; payload: { access: string; expires?: number } } | { kind: 'api-key'; key: string };
type StatusRow = { id: string; provider: string; connected: boolean; configured?: boolean; revision: number; method: string; usageAvailable: boolean; connectionState?: string; source?: string };
function host(options: { reader?: 'v1' | 'legacy'; accounts?: AccountBinding[]; providers?: string[]; configurable?: string[]; nativeProfiles?: Record<string, unknown>; environmentRefs?: readonly string[]; hiddenAccounts?: string[]; hiddenProviders?: string[]; records?: Map<string, RecordValue>; references?: Map<string, string>; console?: { snapshotPath?: string }; sourceNamespace?: string; entries?: readonly { disabled?: boolean; fiber?: object; options: { id: string; name?: string } }[] } = {}) {
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  const records = options.records ?? new Map<string, RecordValue>();
  const references = options.references ?? new Map<string, string>();
  const credentialReads: string[] = [], credentialDescriptions: string[] = [], referenceWrites: string[] = [];
  const disposers: (() => unknown)[] = [];
  const effect = (setup: () => unknown) => { const value = setup(); if (typeof value === 'function') disposers.push(value as () => unknown); return value; };
  let settingsRevision = 1;
  const settingsValue: { quotaCards: QuotaPreferences } = { quotaCards: { deepseek: { name: 'Saved card', threshold: 7, hidden: true } } };
  const sourceNs = options.sourceNamespace ?? 'vsp-providers', poolNs = 'subagent-model-selection-settings';
  const consoleRows = [sourceNs, poolNs].map(id => ({ entry: { options: { id }, fiber: {} } }));
  let admission: SettingsPresentation | undefined;
  const settings = { configure: (presentation: SettingsPresentation) => { admission = presentation; return () => { admission = undefined; }; }, describe: () => [
    { ns: sourceNs, revision: settingsRevision, value: options.console ? {} : settingsValue },
    { ns: poolNs, revision: 0, value: {} },
    { ns: 'native', revision: 1, value: { providers: options.nativeProfiles ?? {} } },
  ],
    async mutate(ns: string, ops: readonly { path: readonly string[]; value: unknown }[], expected: number) {
      assert.equal(ns, sourceNs); assert.equal(expected, settingsRevision); assert.deepEqual(ops[0]!.path, ['quotaCards']);
      settingsValue.quotaCards = parseQuotaPreferences(ops[0]!.value); settingsRevision++;
    },
  };
  const connection = { fetch: { register: (route: { path: string; fetch: (request: Request) => Promise<Response> }) => { routes.set(route.path, route.fetch); return () => routes.delete(route.path); } } };
  const llm = {
    listProviders: () => (options.providers ?? ['openai-codex', 'kimi-coding']).map(id => ({ id, name: id })),
    listConfigurableProviders: () => (options.configurable ?? []).map(provider => ({ provider, settingsNs: 'native', settingsPath: ['providers', provider],
      ...(provider === 'openai-codex' ? { defaultBaseURL: 'https://chatgpt.com/backend-api', nativeAuth: { env: [], oauth: true } } : { defaultBaseURL: `https://${provider}.example` }),
    })),
    listModels: async () => { if (options.console) return []; throw new Error('Directory must not ask for models.'); }, registerAdapter: () => () => {},
  };
  const credentials = {
    async readRecord(key: string) { credentialReads.push(key); return records.get(key); },
    async describeRecord(key: string) { return { configured: records.has(key), writable: true }; },
    async describe(ref: string) { credentialDescriptions.push(ref); return { configured: references.has(ref) || options.environmentRefs?.includes(ref) === true, source: references.has(ref) ? 'store' : options.environmentRefs?.includes(ref) ? 'env' : undefined }; },
    async resolve(ref: string) { credentialReads.push(`resolve:${ref}`); const value = references.get(ref); return value === undefined ? undefined : { value }; },
    async set(ref: string, value: string) { referenceWrites.push(ref); references.set(ref, value); },
    async modifyRecord(key: string, change: () => Promise<RecordValue>) { records.set(key, await change()); },
    async deleteRecord(key: string) { records.delete(key); },
  };
  const authorization = { registerFlow: () => () => {}, cancel: () => {}, describe: () => undefined,
    async begin(input: { key: string }) { records.set(input.key, { kind: 'grant', payload: { access: 'synthetic-authorized', expires: Date.now() + 3600000 } }); return { status: 'authorized' }; },
  };
  const services: Record<string, object> = {
    settings, llm, connection,
    configEditor: { configuration: () => consoleRows, entries: () => options.entries ?? [] },
    profileContext: { home: fixtureHome, overlays: [] },
  };
  const scope = { settings, credentials, llm, authorization, effect, on: () => () => {}, get: (name: string) => services[name], systemPrompt: { section: () => () => {} } };
  const context = { ...scope, agents: { list: () => [] }, reflect: { provide: () => () => {} },
    inject: (dependencies: string[], factory: (value: typeof scope) => void) => { if (dependencies.includes('connection') || dependencies.includes('settings')) factory(scope); },
  };
  apply(context as never, { quotaSourceReader: options.reader, quotaCards: { get: () => options.console ? {} : settingsValue.quotaCards }, cpaCapacity: options.console, proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'http://127.0.0.1:3095/', accounts: options.accounts ?? [], hiddenAccounts: options.hiddenAccounts, hiddenProviders: options.hiddenProviders, syncTeams: false });
  let serial = 0;
  async function rpc<T>(method: string, payload: unknown = {}): Promise<{ ok: boolean; value: T; error?: { code: string } }> {
    const rpcMethod = method.startsWith('settings.models.') ? method : `vsp-providers.${method}`;
    const response = await routes.get(`/api/${rpcMethod}`)!(new Request('https://candidate.test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: String(++serial), method: rpcMethod, payload }) }));
    return (await response.json() as { result: { ok: boolean; value: T; error?: { code: string } } }).result;
  }
  return { rpc, nativeAdmission: () => admission!.validateEdit!, records, references, credentialReads, credentialDescriptions, referenceWrites, async close() { for (const dispose of disposers.reverse()) await dispose(); } };
}

for (const withPlan of [false, true]) {
  test(`consoleV3Read renders defaults for unconfigured official Codex ${withPlan ? 'with' : 'without'} a CPA plan`, async t => {
    const snapshotPath = join(fixtureHome, withPlan ? 'capacity.json' : 'missing-capacity.json');
    if (withPlan) await writeFile(snapshotPath, JSON.stringify({ checked_at: '2026-01-01T00:00:00Z', accounts: [{ prefix: 'cpa1', eligible: true, weight: 1 }] }));
    const state = host({ providers: ['openai-codex'], configurable: ['openai-codex'], console: { snapshotPath } });
    t.after(() => state.close());
    const response = await state.rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read');
    assert.ok(response.ok);
    assert.ok(response.value.ok, JSON.stringify(response.value));
    assert.ok(response.value.value.models.length > 0);
    assert.ok(response.value.value.roles.length > 0);
    assert.ok(response.value.value.sources.some(source => source.cards.some(card => card.provider === 'openai-codex')));
    assert.deepEqual(state.credentialReads, []);
  });
}

test('consoleV3Read keeps default definitions with an empty provider directory and empty settings', async t => {
  const state = host({ providers: [], console: {} });
  t.after(() => state.close());
  const response = await state.rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read');
  assert.ok(response.ok);
  assert.ok(response.value.ok, JSON.stringify(response.value));
  assert.ok(response.value.value.models.length > 0);
  assert.ok(response.value.value.models.every(model => !model.available));
});

function quotaInventoryFixture(): ProviderAccessModel {
  const model: ProviderAccessModel = { version: 1, origin: 'configured', sources: [], bindings: [], connectors: [], preferences: [], pending: [] };
  for (const [sourceId, enabled, specs] of [
    ['deepseek-official', true, [
      { id: 'key-one', ref: 'PRIVATE_FIXTURE_KEY_ONE' }, { id: 'key-two', ref: 'PRIVATE_FIXTURE_KEY_TWO' },
      { id: 'no-credential' }, { id: 'pending', pairing: 'pending' }, { id: 'paired', pairing: 'paired' },
      { id: 'native', owner: 'native', provider: 'fixture-native' },
      { id: 'local-env', owner: 'credentials', provider: 'kimi-coding' },
      { id: 'connector-off', ref: 'PRIVATE_FIXTURE_DISABLED' },
    ]],
    ['quota-off', false, [{ id: 'source-off', ref: 'PRIVATE_FIXTURE_DISABLED' }]],
  ] satisfies [string, boolean, { id: string; ref?: string; pairing?: 'pending' | 'paired'; owner?: SourceConnection['authOwner']; provider?: string }[]][]) {
    const source: ProviderAccessModel['sources'][number] = { id: sourceId, name: 'Same display name', kind: 'relay', enabled, deployment: 'external', inference: [], accounts: [], quotaConnectorIds: [] };
    model.sources.push(source);
    for (const spec of specs) {
      const { id, ref, pairing, owner, provider } = spec;
      const connectionId = `connection-${id}`, connectorId = `connector-${id}`, bindingId = `binding-${id}`;
      source.accounts.push({ id, name: id });
      source.inference.push({ connectionId, provider: provider ?? id, endpoint: '', protocol: 'native', adapterOwner: provider ?? id,
        authOwner: owner ?? (pairing ? 'external-gateway' : 'credentials'), ...(ref ? { credentialRef: ref } : {}), modelIds: [], quotaBindingIds: [bindingId] });
      model.bindings.push({ id: bindingId, sourceId, connectorId, connectionIds: [connectionId], scope: { kind: 'account', accountId: id },
        ...(pairing ? { pairing } : {}), ...(pairing === 'paired' ? { routeAccount: 'fixture-route', externalAccountRef: 'PRIVATE_FIXTURE_EXTERNAL_ID' } : {}) });
      source.quotaConnectorIds.push(connectorId);
      model.connectors.push({ id: connectorId, sourceId, enabled: id !== 'connector-off', parser: { id: 'fixture-no-query', version: 1 }, query: [],
        bindingIds: [bindingId], refresh: DEFAULT_REFRESH });
    }
  }
  return model;
}

async function openQuotaLoader(t: TestContext, options: {
  providerAccess?: ProviderAccessModel;
  pendingRecord?: Promise<boolean>;
  lockCapacity?: boolean;
  accounts?: AccountBinding[];
  cpaPoolProviders?: string[];
  providers?: string[];
  runtimeCpa?: boolean;
} = {}) {
  const { providerAccess, pendingRecord, lockCapacity, accounts, cpaPoolProviders, providers, runtimeCpa } = options;
  const root = await mkdtemp(join(fixtureHome, 'loader-'));
  const config = join(root, 'cordis.yml');
  const path = (module: string) => new URL(`../../../${module}`, import.meta.url).href;
  const entries = {
    llm: 'packages/llm/llm', sessions: 'packages/core/session', query: 'packages/session-query/session-query',
    authorization: 'packages/credentials/authorization', systemPrompt: 'packages/core/system-prompt',
    projections: 'packages/session/session-projection',
    configEditor: 'packages/boot/config-editor', settings: 'packages/settings/settings',
    ...(runtimeCpa ? { tools: 'packages/core/tools', agents: 'packages/core/agent', 'agent-loop': 'packages/core/agent-loop',
      nativeTools: 'packages/core/tool-registry-native' } : {}),
  };
  const patchPath = join(root, 'cordis.patch.yml');
  const overlayPath = join(root, 'higher.yml');
  const snapshotPath = join(root, 'capacity.json');
  if (runtimeCpa) await writeFile(snapshotPath, JSON.stringify({ checked_at: new Date().toISOString(), accounts: [
    { prefix: 'cpa-west', eligible: false, weight: 0, reason: 'quota-exhausted' },
    { prefix: 'cpa-east', eligible: true, weight: 1 },
  ] }));
  const overlay = lockCapacity ? [{ id: 'vsp-providers', config: { cpaCapacity: { snapshotPath: join(root, 'overlay-capacity.json') } } }] : [];
  const patches = [{ insert: [
    ...Object.entries(entries).map(([id, pkg]) => ({ id, name: path(`${pkg}/lib/index.js`) })),
    ...(runtimeCpa ? [{ id: 'session-persistence-jsonl', name: path('packages/session/session-persistence-jsonl/lib/index.js'),
      config: { root: join(root, 'sessions'), compression: 'none' } }] : []),
    { id: 'subagent-model-selection-settings', name: path('packages/subagent/tool-subagent/lib/model-selection-settings.js') },
    { id: 'vsp-providers', name: new URL('../lib/index.js', import.meta.url).href,
      config: { providerAccess, accounts, cpaPoolProviders, cpaStatePath: join(root, 'cpa-routing.json'),
        cpaCapacity: { snapshotPath, inventoryPath: join(root, 'absent-inventory.json') } } },
  ] }];
  await writeFile(config, '[]\n');
  await writeFile(patchPath, JSON.stringify(patches));
  if (lockCapacity) await writeFile(overlayPath, JSON.stringify(overlay));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'vsp-console-fixture', dsh: { profile: { bundles: [] } } }));
  type FixtureRoute = { path: string; fetch(request: Request, peer?: { principal: { kind: string } }): Promise<Response> };
  const routes = new Map<string, FixtureRoute>();
  const valueReads: string[] = [];
  const references = new Map<string, string>();
  let rejectCredentialWrite = false;
  const ctx = await boot('vsp-quota-regression', config, [...patches, ...overlay], fixture => {
    fixture.provide('profileContext', { name: 'fixture', dir: root, home: join(root, 'home'), cwd: root, patchPath,
      installAnchor: root, startedBundles: [], overlayPaths: lockCapacity ? [overlayPath] : [], telemetryDisabledEnv: '1' });
    // Only the in-process transport and credential store are fixtures; Loader mounts VSP and the Host services.
    fixture.provide('connection', { fetch: { register(route: FixtureRoute) {
      routes.set(route.path, route); return () => { routes.delete(route.path); };
    } } } as never);
    fixture.provide('credentials', {
      describeRecord: async (key: string) => ({ configured: key === 'llm-pi-ai/fixture-native' || key === 'llm-pi-ai/kimi-coding' && (await pendingRecord ?? false), writable: false }),
      describe: async (ref: string) => ({ configured: ref === 'KIMI_API_KEY' || references.has(ref), writable: ref.startsWith('PROVIDER_MGMT_') }),
      readRecord: async (key: string) => { valueReads.push(key); },
      resolve: async (ref: string) => { valueReads.push(ref); },
      set: async (ref: string, value: string) => {
        if (rejectCredentialWrite) throw new Error('Synthetic credential write rejection');
        references.set(ref, value);
      },
      unset: async (ref: string) => { references.delete(ref); },
    } as never);
  });
  t.after(() => ctx.fiber.dispose());
  const dispatches: [string, string][] = [];
  if (providers?.length) {
    const adapter = new class extends LlmAdapter {
      override async listModels(provider: string) {
        return (runtimeCpa ? ['cpa-west/claude-fixture', 'cpa-east/claude-fixture'] : []).map(id => ({ provider, id, name: id }));
      }
      override async resolveModel(provider: string, model: string) { return { provider, id: model, name: model }; }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        dispatches.push([options.provider, options.model]);
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }();
    ctx.effect(() => ctx.llm.registerAdapter(providers, adapter));
  }
  const request = async (endpoint: string, payload: object) => {
    const method = ['settings.models.', 'status.sources.'].some(prefix => endpoint.startsWith(prefix)) ? endpoint : `vsp-providers.${endpoint}`;
    const route = routes.get(`/api/${method}`);
    assert.ok(route, `VSP did not register ${method}`);
    return route.fetch(new Request('https://fixture.invalid', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method, rpcId: endpoint, payload }) }), { principal: { kind: 'owner' } });
  };
  const rpc = async <T>(endpoint: string, payload: object = {}): Promise<T> => {
    const response = await request(endpoint, payload);
    assert.equal(response.status, 200);
    const envelope = await response.json() as { result: { ok: boolean; value: T; error?: { code: string } } };
    assert.ok(envelope.result.ok, envelope.result.error?.code);
    return envelope.result.value;
  };
  const bindingSettings = () => ctx.settings.describe({ namespaces: ['vsp-providers'] }).find(row => row.ns === 'vsp-providers')!.value as {
    accounts: AccountBinding[]; providerAccess?: ProviderAccessModel; cpaPoolProviders: string[]; providerBindingRevisions: Record<string, number>;
  };
  return { rpc, request, valueReads, patchPath, root, references, bindingSettings, ctx, dispatches,
    rejectCredentialWrite: () => { rejectCredentialWrite = true; } };
}

test('provider-binding RPC rejects invalid input and capacity fields owned by an overlay', async t => {
  const providerId = 'openai';
  const { rpc, request, patchPath } = await openQuotaLoader(t, { lockCapacity: true, providers: [providerId] });
  const initial = await rpc<ProviderBindingView>('providerBindingRead', { providerId });
  assert.equal(initial.writable, true);
  assert.equal(initial.cpaPoolWritable, true);
  assert.equal(initial.snapshotWritable, false);
  const before = await readFile(patchPath, 'utf8');
  for (const [payload, code] of [
    [{ providerId, kind: 'cpa-pool', cpaPool: { routeAccounts: ['cpa-east'], snapshotPath: '/fixture/locked.json' } }, 'PROVIDER_BINDING_LOCKED'],
    [{ providerId, kind: 'cpa-pool', cpaPool: { routeAccounts: ['east'] } }, 'PROVIDER_BINDING_INVALID'],
    [{ providerId, kind: 'newapi', newapi: { baseUrl: 'ftp://fixture.invalid' } }, 'PROVIDER_BINDING_INVALID'],
    [{ providerId, kind: 'newapi', newapi: { baseUrl: 'https://fixture.invalid', billingMultiplier: 0 } }, 'PROVIDER_BINDING_INVALID'],
  ] as const) {
    const response = await request('providerBindingSave', payload);
    assert.equal((await response.json() as { result: { error: { code: string } } }).result.error.code, code);
  }
  assert.equal(await readFile(patchPath, 'utf8'), before);
});

test('a field-level capacity lock permits a separate account write through the binding controller', async () => {
  const providerId = 'openai';
  let revision = 1;
  let accounts: unknown = [];
  const controller = createProviderBindingController({
    read: () => ({ value: { accounts }, revision, writable: true, blockedPaths: [['cpaCapacity', 'snapshotPath']] }),
    async mutate(ops, expected) {
      assert.equal(expected, revision);
      assert.equal(ops.length, 1);
      const op = ops[0]!;
      assert.equal(op.op, 'set');
      assert.deepEqual(op.path, ['accounts']);
      accounts = op.value;
      revision++;
    },
    credentials: {
      describe: async () => ({ configured: false, writable: false }),
      set: async () => { assert.fail('No credential update requested'); },
      unset: async () => { assert.fail('No credential update requested'); },
    },
    providerIds: () => [providerId],
    inferenceRef: () => undefined,
    useProviderAccess: () => false,
    usageCacheSeconds: 300,
    changed() {},
  });
  assert.partialDeepStrictEqual(await controller.read({ providerId }), { writable: true, cpaPoolWritable: true, snapshotWritable: false });
  const saved = await controller.save({ providerId, kind: 'newapi', newapi: { baseUrl: 'https://fixture.invalid', billingMultiplier: 2 } });
  assert.equal(saved.newapi?.billingMultiplier, 2);
  await assert.rejects(controller.save({ providerId, kind: 'cpa-pool', cpaPool: { routeAccounts: ['cpa-east'], snapshotPath: '/fixture/locked.json' } }),
    { code: 'PROVIDER_BINDING_LOCKED' });
  assert.deepEqual(await controller.read({ providerId }), saved);
});

for (const configuredAccess of [false, true]) {
  const storage = configuredAccess ? 'providerAccess' : 'accounts';
  const configFor = (accounts: AccountBinding[]) => configuredAccess ? {
    providerAccess: compileProviderAccess({ accounts: accounts.map(account => ({ ...account })), relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] }),
  } : { accounts };

  test(`New API saves and clears only the selected relay in ${storage}`, async t => {
    const providerId = 'openai';
    const baseUrl = 'http://127.0.0.1:1/relay';
    const rows = [{ id: 'work', billingMultiplier: 1 }, { id: 'personal', billingMultiplier: 1.5 }]
      .map(row => ({ ...row, provider: providerId, credentialRef: 'FIXTURE_INFERENCE_REF', relayUsage: { baseUrl } }));
    const { rpc, bindingSettings } = await openQuotaLoader(t, { ...configFor(rows), providers: [providerId] });
    const save = (patch: object) => rpc<ProviderBindingView>('providerBindingSave', { providerId, ...patch });
    const before = bindingSettings();
    const saved = await save({ kind: 'newapi', newapi: { baseUrl, billingMultiplier: 2 } });
    assert.equal(saved.newapi?.billingMultiplier, 2);
    const assertRows = (expected: [string, number][]) => {
      const value = bindingSettings();
      if (configuredAccess) {
        assert.deepEqual(value.providerAccess!.connectors.map(connector => [
          connector.parserOptions?.legacyAccountId, connector.parserOptions?.billingMultiplier,
        ]), expected);
        for (const collection of ['sources', 'bindings', 'connectors'] as const) {
          assert.deepEqual(value.providerAccess![collection].find(row => row.id.endsWith(':personal')),
            before.providerAccess![collection].find(row => row.id.endsWith(':personal')));
        }
      } else {
        assert.deepEqual(value.accounts.map(account => [account.id, account.billingMultiplier]), expected);
        assert.deepEqual(value.accounts.find(account => account.id === 'personal'), before.accounts.find(account => account.id === 'personal'));
      }
    };
    assertRows([['work', 2], ['personal', 1.5]]);
    assert.equal((await save({ kind: 'none' })).newapi?.billingMultiplier, 1.5);
    assertRows([['personal', 1.5]]);
  });

  test(`Shared CPA alias edits preserve claude-cpa inventory in ${storage}`, async t => {
    const providers = ['anthropic', 'cpa-claude', 'example-cpa', 'claude-cpa'];
    const rows = [{ id: 'cpa1', provider: 'claude-cpa', routeAccount: 'cpa1', poolPriority: 4,
      credentialFile: '/fixture/account.json', credentialRef: 'FIXTURE_CPA_REF' }];
    const { rpc, bindingSettings } = await openQuotaLoader(t, {
      ...configFor(rows), providers, cpaPoolProviders: ['anthropic', 'cpa-claude', 'example-cpa'],
    });
    const read = (providerId: string) => rpc<ProviderBindingView>('providerBindingRead', { providerId });
    const save = (kind: string, patch: object = {}) => rpc<ProviderBindingView>('providerBindingSave', { providerId: 'anthropic', kind, ...patch });
    const before = bindingSettings();
    for (const provider of providers) {
      const binding = await read(provider);
      assert.equal(binding.kind, 'cpa-pool');
      assert.deepEqual(binding.cpaPool?.routeAccounts, ['cpa1']);
    }
    assert.deepEqual((await save('cpa-pool', { cpaPool: { routeAccounts: ['cpa1'] } })).cpaPool?.routeAccounts, ['cpa1']);
    assert.equal((await save('none')).kind, 'none');
    const sibling = await read('cpa-claude');
    assert.equal(sibling.kind, 'cpa-pool');
    assert.deepEqual(sibling.cpaPool?.routeAccounts, ['cpa1']);
    const after = bindingSettings();
    assert.deepEqual(after.cpaPoolProviders, ['cpa-claude', 'example-cpa']);
    assert.deepEqual(after.accounts, before.accounts);
    assert.deepEqual(after.providerAccess, before.providerAccess);
    assert.deepEqual(exportCpaInventory(after.accounts, after.providerAccess).accounts.map(account => account.routeAccount), ['cpa1']);
  });

  test(`CPA runtime restricts scheduling to the active provider's accounts in ${storage}`, async t => {
    const providers = ['pool-a', 'pool-b'];
    const rows = [
      { id: 'west', provider: 'pool-a', routeAccount: 'cpa-west' },
      { id: 'east', provider: 'pool-b', routeAccount: 'cpa-east' },
    ];
    const { ctx, dispatches } = await openQuotaLoader(t, {
      ...configFor(rows), providers, cpaPoolProviders: providers, runtimeCpa: true,
    });
    const run = async (provider: string) => {
      const handle = await ctx.agents.create({ sessionId: SessionId(provider), agentOptions: { provider, model: 'claude-fixture' } });
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'fixture' }], source: { kind: 'user' } }));
      await handle.agent.whenIdle();
      return handle.agent.session.snapshotEvents();
    };
    const westEvents = await run('pool-a');
    const westRoute = westEvents.map(pluginRecordOf).findLast(event => event?.type === 'plugin:vsp/model-route');
    assert.equal(parseRouteEvent(westRoute?.data)?.reasonCode, 'CPA_UNAVAILABLE');
    assert.deepEqual(dispatches, []);
    const eastEvents = await run('pool-b');
    assert.deepEqual(dispatches, [['pool-b', 'cpa-east/claude-fixture']], JSON.stringify(eastEvents.findLast(event => event.type === 'turn/end')));
  });

  test(`Loader round-trips provider bindings through ${configuredAccess ? 'configured providerAccess' : 'account settings'}`, async t => {
    const fixture = await openQuotaLoader(t, { providerAccess: configuredAccess ? quotaInventoryFixture() : undefined });
    const { rpc, request, patchPath, references } = fixture;
    const providerId = 'devin';
    const read = () => rpc<ProviderBindingView>('providerBindingRead', { providerId });
    const save = (patch: object) => rpc<ProviderBindingView>('providerBindingSave', { providerId, ...patch });
    const initial = await read();
    assert.deepEqual(initial, { providerId, revision: initial.revision, writable: true, cpaPoolWritable: true, snapshotWritable: true, kind: 'none' });
    const baseUrl = 'http://127.0.0.1:1/relay';
    const saved = await save({ kind: 'newapi', expectedRevision: initial.revision, newapi: {
      baseUrl: baseUrl + '///', billingMultiplier: 0.00001, managementUserId: ' 42 ', managementApiKey: ' synthetic-management ',
    } });
    assert.deepEqual(saved.newapi, { baseUrl, billingMultiplier: 0.00001, managementUserId: '42', managementKeyConfigured: true });
    assert.deepEqual(await read(), saved);
    assert.equal(references.size, 1);
    assert.doesNotMatch(await readFile(patchPath, 'utf8'), /synthetic-management/);
    const revisionBeforeRotation = fixture.bindingSettings().providerBindingRevisions[providerId]!;
    const rotate = { kind: 'newapi', expectedRevision: saved.revision, newapi: {
      baseUrl, billingMultiplier: 0.00001, managementUserId: '42', managementApiKey: 'test-dummy-value',
    } };
    const rotated = await save(rotate);
    assert.ok(rotated.revision > saved.revision);
    assert.deepEqual(rotated.newapi, saved.newapi);
    assert.equal(fixture.bindingSettings().providerBindingRevisions[providerId], revisionBeforeRotation + 1);
    const staleRotation = await request('providerBindingSave', { providerId, ...rotate,
      newapi: { ...rotate.newapi, managementApiKey: 'test-dummy-other' } });
    assert.equal((await staleRotation.json() as { result: { error: { code: string } } }).result.error.code, 'PROVIDER_BINDING_CONFLICT');
    assert.deepEqual([...references.values()], ['test-dummy-value']);
    const stale = await request('providerBindingSave', { providerId, kind: 'none', expectedRevision: initial.revision });
    assert.equal((await stale.json() as { result: { error: { code: string } } }).result.error.code, 'PROVIDER_BINDING_CONFLICT');
    const retained = await save({ kind: 'newapi', newapi: { baseUrl } });
    assert.equal(retained.newapi?.managementKeyConfigured, true);
    const cleared = await save({ kind: 'newapi', newapi: { baseUrl, clearManagementApiKey: true } });
    assert.equal(cleared.newapi?.managementKeyConfigured, false);
    assert.equal(references.size, 0);

    const snapshotPath = join(fixture.root, 'cpa-capacity.json');
    await writeFile(snapshotPath, JSON.stringify({ checked_at: new Date().toISOString(), accounts: [{ prefix: 'cpa-east', eligible: true, weight: 1 }] }));
    const pool = await save({ kind: 'cpa-pool', cpaPool: { routeAccounts: ['cpa-east'], snapshotPath } });
    assert.deepEqual(pool.cpaPool, { routeAccounts: ['cpa-east'], snapshotPath });
    assert.deepEqual(await read(), pool);
    const cards = await rpc<QuotaCardsResponse>('quotaCards');
    assert.ok(cards.cards.some(card => card.provider === providerId && card.routeAccount === 'cpa-east'));
    assert.equal((await save({ kind: 'none' })).kind, 'none');
    const removed = await rpc<QuotaCardsResponse>('quotaCards');
    assert.ok(!removed.cards.some(card => card.routeAccount === 'cpa-east'));
    assert.ok(!configuredAccess || removed.cards.some(card => card.bindingId === 'binding-key-two'));
    assert.deepEqual((await save({ kind: 'cpa-pool', cpaPool: { routeAccounts: ['cpa-east'] } })).cpaPool, pool.cpaPool);
    assert.equal((await save({ kind: 'none' })).kind, 'none');

    const rebound = await save({ ...rotate, expectedRevision: undefined });
    const beforeRejectedRotation = fixture.bindingSettings();
    fixture.rejectCredentialWrite();
    const rejectedRotation = await request('providerBindingSave', { providerId, ...rotate, expectedRevision: rebound.revision,
      newapi: { ...rotate.newapi, managementApiKey: 'test-dummy-other' } });
    assert.equal((await rejectedRotation.json() as { result: { error: { code: string } } }).result.error.code, 'PROVIDER_BINDING_WRITE_FAILED');
    assert.deepEqual(fixture.bindingSettings(), beforeRejectedRotation);
    assert.deepEqual([...references.values()], ['test-dummy-value']);
    await save({ kind: 'none' });
    const failed = await request('providerBindingSave', { providerId, kind: 'newapi', newapi: { baseUrl, managementApiKey: 'synthetic-rejection' } });
    assert.equal((await failed.json() as { result: { error: { code: string } } }).result.error.code, 'PROVIDER_BINDING_WRITE_FAILED');
    assert.equal((await read()).kind, 'none');
  });
}

test('Loader quota exposes stable account/source ids without exposing credentials', async t => {
  const { rpc, valueReads } = await openQuotaLoader(t, { providerAccess: quotaInventoryFixture() });
  const view = await rpc<QuotaCardsResponse>('quotaCards');
  const refreshed = await rpc<QuotaCardsResponse>('refreshQuota', { cardId: 'binding-key-two' });
  const projection = (cards: QuotaCardsResponse['cards']) => cards.map(({ sourceId, accountId, configured, configuredReason }) =>
    [sourceId, accountId, configured, configuredReason]);
  assert.deepEqual(projection(view.cards), [
    ['deepseek-official', 'key-one', true, undefined], ['deepseek-official', 'key-two', true, undefined],
    ['deepseek-official', 'no-credential', false, 'no-credential'], ['deepseek-official', 'pending', false, 'pairing-pending'],
    ['deepseek-official', 'paired', true, undefined], ['deepseek-official', 'native', true, undefined],
    ['deepseek-official', 'local-env', true, undefined], ['deepseek-official', 'connector-off', false, 'connector-disabled'],
    ['quota-off', 'source-off', false, 'source-disabled'],
  ]);
  assert.deepEqual(projection(refreshed.cards), projection(view.cards));
  const settings = await rpc<ConsoleV3Result<ConsoleV3View>>('settings.models.read');
  assert.ok(settings.ok);
  assert.deepEqual(projection(settings.value.sources.find(source => source.sourceId === 'deepseek-official')?.cards ?? []), projection(view.cards.slice(0, 8)));
  const inventory = (sourceId: string) => rpc<{ ok: boolean; sourceId: string; accounts: { accountId: string; inventoryState: string; sourceId: string }[] }>(
    'status.sources.accounts.read', { sourceId });
  const credentialReads = valueReads.filter(name => name !== 'vsp-providers/devin');
  const first = await inventory('deepseek-official'), disabled = await inventory('quota-off');
  assert.ok(first.ok && disabled.ok);
  assert.deepEqual([...first.accounts, ...disabled.accounts].map(({ sourceId, accountId, inventoryState }) => [sourceId, accountId, inventoryState]), [
    ['deepseek-official', 'key-one', 'configured'], ['deepseek-official', 'key-two', 'configured'],
    ['deepseek-official', 'no-credential', 'missing-credential'], ['deepseek-official', 'pending', 'pairing-pending'],
    ['deepseek-official', 'paired', 'configured'], ['deepseek-official', 'native', 'configured'],
    ['deepseek-official', 'local-env', 'configured'], ['deepseek-official', 'connector-off', 'missing-credential'],
    ['quota-off', 'source-off', 'missing-credential'],
  ]);
  assert.doesNotMatch(JSON.stringify([view, refreshed, first, disabled, settings]), /PRIVATE_FIXTURE_|credentialRef|externalAccountRef/);
  assert.deepEqual(valueReads.filter(name => name !== 'vsp-providers/devin'), credentialReads);
  assert.deepEqual([...new Set(credentialReads)].sort(), ['PRIVATE_FIXTURE_KEY_ONE', 'PRIVATE_FIXTURE_KEY_TWO']);
});

test('cold Loader publishes a fast native credential while a different account remains pending', async t => {
  let release!: (configured: boolean) => void;
  const blocked = new Promise<boolean>(resolve => { release = resolve; });
  t.after(() => release(false));
  const { rpc } = await openQuotaLoader(t, { providerAccess: quotaInventoryFixture(), pendingRecord: blocked });
  const deadline = performance.now() + 1000;
  let cards: QuotaCardsResponse['cards'];
  do {
    cards = (await rpc<QuotaCardsResponse>('quotaCards')).cards;
    if (cards.some(card => card.accountId === 'native' && card.configured)) break;
    assert.ok(performance.now() < deadline, 'fast native owner was not independently published');
    await new Promise(resolve => setTimeout(resolve, 5));
  } while (true);
  const slow = cards.find(card => card.accountId === 'local-env')!;
  assert.equal(slow.configured, false);
  assert.equal(slow.configuredReason, 'credential-pending');
  assert.equal(cards.find(card => card.accountId === 'no-credential')?.configuredReason, 'no-credential');
  const status = buildStatusQuotaRows([], cards, [], false, true);
  assert.equal(status.mode, 'configured');
  assert.ok(status.rows.some(row => row.cardIds.includes('binding-native')));
  assert.ok(status.rows.some(row => row.cardIds.includes('binding-local-env')));
  assert.ok(status.unconfigured.every(row => !row.reasons.has('credential-pending')));
  const { accounts } = await rpc<{ accounts: { accountId: string; inventoryState: string }[] }>('status.sources.accounts.read', { sourceId: 'deepseek-official' });
  assert.equal(accounts.find(a => a.accountId === 'native')?.inventoryState, 'configured');
  assert.equal(accounts.find(a => a.accountId === 'local-env')?.inventoryState, 'credential-pending');
  release(false);
  const finalDeadline = performance.now() + 1000;
  do {
    cards = (await rpc<QuotaCardsResponse>('quotaCards')).cards;
    if (cards.find(card => card.accountId === 'local-env')?.configured) break;
    assert.ok(performance.now() < finalDeadline, 'completed metadata was not published');
    await new Promise(resolve => setTimeout(resolve, 5));
  } while (true);
});

test('Loader Console V3 and Settings retain official Claude quota alongside the CPA alias', async t => {
  const access: ProviderAccessModel = { version: 1, origin: 'configured', sources: [], bindings: [], connectors: [], preferences: [], pending: [] };
  for (const [key, provider, parser] of [['official', 'anthropic', 'official-anthropic'], ['cpa', 'claude-cpa', 'cpa']] as const) {
    const sourceId = `syn-claude-${key}`, connectorId = `connector-${key}`, bindingId = `binding-${key}`;
    const connectionId = `connection-${key}`, accountId = `account-${key}`;
    const cpa = key === 'cpa';
    access.sources.push({ id: sourceId, name: sourceId, kind: cpa ? 'gateway' : 'official', enabled: true, deployment: cpa ? 'external' : 'native',
      accounts: [{ id: accountId, name: accountId }], quotaConnectorIds: [connectorId],
      inference: [{ connectionId, provider, endpoint: '', protocol: 'native', adapterOwner: provider,
        authOwner: cpa ? 'external-gateway' : 'credentials', ...(cpa ? {} : { credentialRef: 'PRIVATE_FIXTURE_CLAUDE_REF' }),
        modelIds: [], quotaBindingIds: [bindingId] }] });
    access.connectors.push({ id: connectorId, sourceId, parser: { id: parser, version: 1, ...(cpa ? { apiProfile: 'v8' } : {}) },
      enabled: true, query: [], bindingIds: [bindingId], refresh: DEFAULT_REFRESH });
    access.bindings.push({ id: bindingId, sourceId, connectorId, connectionIds: [connectionId], scope: { kind: 'account', accountId },
      ...(cpa ? { pairing: 'paired', routeAccount: 'cpa1' } : {}) });
    access.preferences.push({ bindingId, legacyCardId: `legacy-card-${key}` });
  }
  const { rpc } = await openQuotaLoader(t, { providerAccess: access });
  const identity = (cards: QuotaCardsResponse['cards']) => cards.map(({ bindingId, id, sourceId, configured }) =>
    [bindingId, id, sourceId, configured]).sort(([a], [b]) => String(a).localeCompare(String(b)));
  const quota = identity((await rpc<QuotaCardsResponse>('quotaCards')).cards);
  assert.deepEqual(quota, [
    ['binding-cpa', 'legacy-card-cpa', 'syn-claude-cpa', true],
    ['binding-official', 'legacy-card-official', 'syn-claude-official', true],
  ]);
  for (const method of ['consoleV3Read', 'settings.models.read']) {
    const response = await rpc<ConsoleV3Result<ConsoleV3View>>(method);
    assert.ok(response.ok, JSON.stringify(response));
    const source = response.value.sources.find(row => row.id === 'anthropic');
    assert.ok(source);
    assert.deepEqual(identity(source.cards), quota, method);
    assert.deepEqual(identity(response.value.sources.flatMap(row => row.cards)), quota, `${method}: only one placement per binding`);
    assert.deepEqual(source.accounts.map(row => row.id), ['account-cpa']);
  }
});

test('Loader Console V3 projects a running Agent and remains readable when the registry unloads', async t => {
  const root = await mkdtemp(join(fixtureHome, 'loader-'));
  const config = join(root, 'cordis.yml');
  const path = (module: string) => new URL(`../../../${module}`, import.meta.url).href;
  const entries = {
    llm: 'packages/llm/llm', sessions: 'packages/core/session', query: 'packages/session-query/session-query',
    authorization: 'packages/credentials/authorization', systemPrompt: 'packages/core/system-prompt',
    configEditor: 'packages/boot/config-editor', settings: 'packages/settings/settings', tools: 'packages/core/tools',
    agents: 'packages/core/agent', 'agent-loop': 'packages/core/agent-loop', projections: 'packages/session/session-projection',
    nativeTools: 'packages/core/tool-registry-native',
  };
  const patchPath = join(root, 'cordis.patch.yml');
  const patches = [{ insert: [
    ...Object.entries(entries).map(([id, pkg]) => ({ id, name: path(`${pkg}/lib/index.js`) })),
    { id: 'subagent-model-selection-settings', name: path('packages/subagent/tool-subagent/lib/model-selection-settings.js') },
    { id: 'hypo-network-transport', name: path('tandem-plugins/network-transport/index.mjs'),
      config: { network: { revision: 1, providerNetwork: { 'deepseek-official': { mode: 'direct' } } } } },
    { id: 'vsp-providers', name: new URL('../lib/index.js', import.meta.url).href,
      config: { fallbackPolicy: { capacityPools: [{ id: 'fixture', providers: ['deepseek-official'], maxConcurrent: 1 }] }, cpaCapacity: { snapshotPath: join(root, 'absent-capacity.json'), inventoryPath: join(root, 'absent-inventory.json') } } },
  ] }];
  await writeFile(config, '[]\n');
  await writeFile(patchPath, JSON.stringify(patches));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'vsp-console-fixture', dsh: { profile: { bundles: [] } } }));
  type FixtureRoute = { path: string; fetch(request: Request, peer?: { principal: { kind: string } }): Promise<Response> };
  const routes = new Map<string, FixtureRoute>();
  const open = (layers: typeof patches) => boot('vsp-console-regression', config, layers, fixture => {
    fixture.provide('profileContext', { name: 'fixture', dir: root, home: join(root, 'home'), cwd: root, patchPath,
      installAnchor: root, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: '1' });
    // Only the in-process transport and credential store are fixtures; Loader mounts VSP and the Host services.
    fixture.provide('connection', { fetch: { register(route: FixtureRoute) {
      routes.set(route.path, route); return () => { routes.delete(route.path); };
    } } } as never);
    fixture.provide('credentials', { readRecord: async () => undefined } as never);
    fixture.on('session/flush', async () => {});
  });
  const ctx = await open(patches);
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  t.after(async () => { release(); await ctx.fiber.dispose(); });

  const rpc = async <T>(endpoint: string, payload: object = {}): Promise<T> => {
    const method = endpoint.startsWith('sourceHealth.') ? endpoint : `vsp-providers.${endpoint}`;
    const route = routes.get(`/api/${method}`);
    assert.ok(route, `VSP did not register ${method}`);
    const response = await route.fetch(new Request('https://fixture.invalid', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method, rpcId: endpoint, payload }) }), { principal: { kind: 'owner' } });
    assert.equal(response.status, 200);
    const envelope = await response.json() as { result: { ok: boolean; value: T } };
    assert.ok(envelope.result.ok);
    return envelope.result.value;
  };
  const read = async () => {
    const result = await rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read');
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
  };
  const settings = ctx.settings.describe({ redactSecrets: true });
  assert.ok(settings.some(row => row.ns === 'vsp-providers'));
  const network = settings.find(row => row.ns === 'hypo-network-transport');
  assert.partialDeepStrictEqual(network?.value, { state: 'ready', networkRevision: 1,
    providerNetwork: { 'deepseek-official': { configuredNetwork: { mode: 'direct' }, effectiveNetwork: { mode: 'direct' } } } });

  assert.ok(ctx.get('agents'));
  const before = await read();
  assert.equal(before.runningAgentsAvailable, true);
  assert.ok(before.models.every(model => model.currentSources.length === 0));

  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const provider = 'deepseek-official', model = 'deepseek-flash';
  const adapter = new class extends LlmAdapter {
    override async listModels() { return [{ provider, id: model, name: model }]; }
    override async resolveModel() { return { provider, id: model, name: model }; }
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (options.sessionId === 'vsp-local-refusal') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'FIXTURE_LOCAL_ONLY', message: 'PRIVATE_FIXTURE_BODY' } } };
        return;
      }
      if (options.sessionId === 'vsp-provider-error') {
        options.reportDispatch?.({ kind: 'transport' });
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'FIXTURE_OPAQUE', message: 'PRIVATE_FIXTURE_BODY' } } };
        return;
      }
      assert.equal(options.sessionId, 'vsp-console-running', 'cancelled queue must not call adapter');
      options.reportDispatch?.({ kind: 'response', actual: { provider: 'fixture-upstream', model: 'verified-upstream-model' } });
      markStarted();
      await released;
      yield { type: 'text-delta', index: 0, text: 'PRIVATE_FIXTURE_REPLY' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }();
  ctx.effect(() => ctx.llm.registerAdapter([provider], adapter));
  const sessionId = SessionId('vsp-console-running');
  const handle = await ctx.agents.create({ sessionId, agentOptions: { provider, model } });
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'fixture' }], source: { kind: 'user' } }));
  const idle = handle.agent.whenIdle();
  await Promise.race([started, idle.then(() => assert.fail(`Agent settled before entering the synthetic stream: ${JSON.stringify(handle.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end'))}`))]);
  const active = await read();
  const readHealth = () => rpc<{ ok: boolean; active: { sourceId: string; canonicalModelId: string; dispatchedCount: number; lastDispatchAt?: number }[];
    buckets: { startedCount: number; knownOutcomeCount: number }[] }>('sourceHealth.read', { scope: 'host-outbound', groupBy: 'source-model', window: '1h' });
  const healthDuring = await readHealth();
  assert.ok(healthDuring.ok, JSON.stringify(healthDuring));
  assert.equal(healthDuring.active.length, 1);
  assert.equal(healthDuring.active[0]?.canonicalModelId, model);
  assert.equal(healthDuring.active[0]?.dispatchedCount, 1);
  assert.equal(typeof healthDuring.active[0]?.lastDispatchAt, 'number');
  assert.deepEqual(active.models.flatMap(row => row.currentSources).map(({ sessionId, provider, model, modelId, kind }) =>
    ({ sessionId, provider, model, modelId, kind })), [{ sessionId, provider, model, modelId: model, kind: 'primary' }]);
  const run = async (id: string) => {
    const request = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider, model } });
    request.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'PRIVATE_FIXTURE_PROMPT' }], source: { kind: 'user' } }));
    return request;
  };
  let reachedQueue!: () => void;
  const queued = new Promise<void>(resolve => { reachedQueue = resolve; });
  ctx.on('session/event', (session, event) => {
    if (session.id !== 'vsp-queue-cancel') return;
    const record = pluginRecordOf(event);
    if (record?.type === 'plugin:vsp/request-execution' && (record.data as { phase?: string }).phase === 'queued') reachedQueue();
  });
  const waiting = await run('vsp-queue-cancel');
  await Promise.race([queued, waiting.agent.whenIdle().then(() => assert.fail('Attempt never entered provider capacity queue'))]);
  waiting.agent.cancel({ kind: 'user' });
  await waiting.agent.whenIdle();
  await waiting.dispose();
  release();
  await idle;
  assert.ok((await read()).models.every(row => row.currentSources.length === 0));
  assert.deepEqual((await readHealth()).active, []);
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 2_000;
    const observe = async () => {
      try {
        const { buckets } = await readHealth();
        if (buckets.some(bucket => bucket.startedCount === 1 && bucket.knownOutcomeCount === 1)) resolve();
        else if (Date.now() >= deadline) reject(new Error('Source health receipt did not commit'));
        else setTimeout(() => { void observe(); }, 20);
      } catch (error) { reject(error); }
    };
    void observe();
  });
  for (const id of ['vsp-local-refusal', 'vsp-provider-error']) {
    const running = await run(id);
    await running.agent.whenIdle();
    await running.dispose();
  }
  await t.test('source-health attempt details distinguish request facts and bind cursors to channel', async () => {
    const sourceId = healthDuring.active[0]!.sourceId;
    const request = { sourceId, canonicalModelId: model, window: '1h' };
    type Page = { ok: boolean; rows: SourceHealthAttempt[]; nextCursor?: string };
    const attempts = (patch = {}) => rpc<Page>('sourceHealth.attempts', { ...request, ...patch });
    let page = await attempts();
    const deadline = Date.now() + 2_000;
    while ((page.rows?.length !== 4 || page.rows.some(row => !row.outcome)) && Date.now() < deadline) {
      await new Promise<void>(resolve => { setTimeout(resolve, 20); });
      page = await attempts();
    }
    assert.ok(page.ok, JSON.stringify(page));
    assert.equal(page.rows.length, 4);
    const byId = Object.fromEntries(page.rows.map(row => [row.sessionId, row]));
    const success = byId['vsp-console-running']!;
    assert.deepEqual(success.configured, { provider, model });
    assert.deepEqual(success.prepared, { provider, model });
    assert.deepEqual(success.dispatched, { provider, model });
    assert.deepEqual(success.actual, { provider: 'fixture-upstream', model: 'verified-upstream-model' });
    assert.equal(success.outcome, 'success');
    assert.ok(success.phases.firstOutput !== undefined);
    const cancelled = byId['vsp-queue-cancel']!;
    assert.equal(cancelled.outcome, 'cancelled');
    assert.equal(cancelled.errorCode, 'REQUEST_CANCELLED');
    assert.ok(cancelled.phases.queued !== undefined);
    for (const row of [cancelled, byId['vsp-local-refusal']!]) {
      assert.ok(row.prepared && row.configured && row.phases.terminal !== undefined);
      assert.equal(row.dispatched, undefined);
      assert.equal(row.actual, undefined);
      assert.equal(row.phases.dispatch, undefined);
    }
    assert.equal(byId['vsp-local-refusal']!.outcome, 'error');
    assert.equal(byId['vsp-provider-error']!.outcome, 'error');
    assert.equal(byId['vsp-provider-error']!.errorCode, 'PROVIDER_FAILURE');
    assert.ok(byId['vsp-provider-error']!.dispatched);
    assert.equal(byId['vsp-provider-error']!.actual, undefined);
    assert.ok(!JSON.stringify(page).includes('PRIVATE_FIXTURE'));
    assert.ok(!JSON.stringify(page).includes('FIXTURE_OPAQUE'));
    assert.equal((await readHealth()).buckets.reduce((sum, row) => sum + row.startedCount, 0), 2);
    const first = await attempts({ limit: 2 });
    assert.equal(first.rows.length, 2);
    assert.ok(first.nextCursor);
    const second = await attempts({ limit: 2, cursor: first.nextCursor });
    assert.deepEqual([...first.rows, ...second.rows], page.rows);
    assert.equal(second.nextCursor, undefined);
    assert.deepEqual(await attempts({ limit: 101 }), { ok: false, code: 'SOURCE_HEALTH_INVALID_INPUT' });
    assert.deepEqual(await attempts({ window: '24h', cursor: first.nextCursor }), { ok: false, code: 'SOURCE_HEALTH_STALE_CURSOR' });
    const endpoint = routes.get('/api/sourceHealth.attempts')!;
    for (const peer of [undefined, { principal: { kind: 'guest' } }]) {
      const denied = await endpoint.fetch(new Request('https://fixture.invalid', { method: 'POST' }), peer);
      assert.equal(denied.status, 403);
    }
  });
  await handle.dispose();

  const registry = [...ctx.loader.entries()].find(entry => entry.options.id === 'agents');
  assert.ok(registry);
  await registry.update({ disabled: true });
  await ctx.loader.await();
  assert.equal(ctx.get('agents'), undefined);
  const absent = await read();
  assert.equal(absent.runningAgentsAvailable, false);
  assert.ok(absent.models.length > 0);
  assert.ok(absent.models.every(row => row.currentSources.length === 0));
  assert.ok(absent.roles.every(row => row.currentSources.length === 0));

  const strategy = { kind: 'expression', languageVersion: 1, text: 'else -> primary' };
  const policy = await rpc<{ ok: boolean; revision: string; strategy: unknown }>('routeStrategyRead');
  assert.ok(policy.ok);
  assert.equal(policy.strategy, null);
  const saved = await rpc<{ ok: boolean; revision?: string; strategy?: unknown }>('routeStrategySave', { expectedRevision: policy.revision, strategy });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.notEqual(saved.revision, policy.revision);
  assert.deepEqual(await rpc('routeStrategyRead'), { ok: true, revision: saved.revision, strategy, validation: [] });

  const persisted = await readFile(patchPath);
  const currentSettings = () => ctx.settings.describe({ namespaces: ['vsp-providers'] }).find(row => row.ns === 'vsp-providers')!;
  const revision = currentSettings().revision;
  await assert.rejects(ctx.settings.mutate('vsp-providers', [{ op: 'set', path: ['fallbackPolicy'], value: {
    strategy: { kind: 'expression', languageVersion: 1, text: 'else -> choose(foreign)' },
  } }], revision), { code: 'routing/invalid-strategy' });
  assert.equal(currentSettings().revision, revision);
  assert.deepEqual(await readFile(patchPath), persisted);

  await registry.update({ disabled: false });
  await ctx.loader.await();
  assert.equal((await read()).runningAgentsAvailable, true);
  await ctx.fiber.dispose();
  const reopened = await open(parseYaml(persisted.toString('utf8')));
  try {
    const result = await rpc<{ ok: boolean; strategy: unknown }>('routeStrategyRead');
    assert.ok(result.ok);
    assert.deepEqual(result.strategy, strategy);
  } finally { await reopened.fiber.dispose(); }
});

test('consoleV3Read rejects a provided malformed credential reference', async t => {
  const state = host({ providers: ['openai-codex'], configurable: ['openai-codex'], console: {},
    nativeProfiles: { 'openai-codex': { apiKeyEnv: 'not a reference' } } });
  t.after(() => state.close());
  const response = await state.rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read');
  assert.ok(response.ok);
  assert.deepEqual(response.value, { ok: false, code: 'consoleApplyFailed' });
  assert.deepEqual(state.credentialReads, []);
});

test('unbound native OAuth and API-key accounts report existing credentials and reread login/save results', async t => {
  const state = host({ records: new Map([
    ['llm-pi-ai/openai-codex', { kind: 'grant', payload: { access: 'synthetic-existing', expires: Date.now() + 3600000 } }],
    ['llm-pi-ai/kimi-coding', { kind: 'api-key', key: 'synthetic-existing-api' }],
  ]) }); t.after(() => state.close());
  let rows = (await state.rpc<StatusRow[]>('status')).value;
  assert.ok(rows.find(row => row.id === 'openai-codex')!.connected);
  assert.ok(rows.find(row => row.id === 'kimi-coding')!.connected);
  assert.ok((await state.rpc('logout', { provider: 'openai-codex' })).ok);
  assert.equal((await state.rpc<StatusRow[]>('status')).value.find(row => row.id === 'openai-codex')!.connected, false);
  assert.ok((await state.rpc('login', { provider: 'openai-codex' })).ok);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok((await state.rpc<StatusRow[]>('status')).value.find(row => row.id === 'openai-codex')!.connected);
  state.records.delete('llm-pi-ai/kimi-coding');
  assert.ok((await state.rpc('setKey', { provider: 'kimi-coding', value: 'synthetic-saved-api' })).ok);
  rows = (await state.rpc<StatusRow[]>('status')).value;
  assert.ok(rows.find(row => row.id === 'kimi-coding')!.connected);
});

test('saving one API account changes only its selected credential reference and revision', async t => {
  const state = host({ accounts: [{ id: 'api-a', provider: 'kimi-coding', credentialRef: 'KEY_A' }, { id: 'api-b', provider: 'kimi-coding', credentialRef: 'KEY_B' }], references: new Map([['KEY_A', 'synthetic-a'], ['KEY_B', 'synthetic-b']]) }); t.after(() => state.close());
  const before = (await state.rpc<StatusRow[]>('status')).value;
  assert.ok((await state.rpc('setKey', { provider: 'kimi-coding', accountId: 'api-b', value: 'synthetic-b-updated' })).ok);
  const after = (await state.rpc<StatusRow[]>('status')).value;
  assert.deepEqual(state.referenceWrites, ['KEY_B']);
  assert.equal(state.references.get('KEY_A'), 'synthetic-a');
  assert.equal(after.find(row => row.id === 'api-a')!.revision, before.find(row => row.id === 'api-a')!.revision);
  assert.equal(after.find(row => row.id === 'api-b')!.revision, before.find(row => row.id === 'api-b')!.revision + 1);
});

test('extra OAuth display identities cannot borrow the provider login or logout its shared record', async t => {
  const state = host({ accounts: [{ id: 'oauth-a', provider: 'openai-codex' }, { id: 'oauth-b', provider: 'openai-codex' }], records: new Map([['llm-pi-ai/openai-codex', { kind: 'grant', payload: { access: 'synthetic-shared' } }]]) }); t.after(() => state.close());
  const rows = (await state.rpc<StatusRow[]>('status')).value.filter(row => row.provider === 'openai-codex');
  assert.ok(rows.every(row => row.method === 'external' && !row.connected));
  assert.equal((await state.rpc('login', { provider: 'openai-codex', accountId: 'oauth-a' })).ok, false);
  assert.equal((await state.rpc('logout', { provider: 'openai-codex', accountId: 'oauth-b' })).ok, false);
  assert.ok(state.records.has('llm-pi-ai/openai-codex'));
});

test('configurable-only directory candidates never enlarge quota cards or trigger unknown credential reads', async t => {
  const unknown = Array.from({ length: 70 }, (_, index) => `unknown-${index}`);
  const state = host({ configurable: unknown }); t.after(() => state.close());
  const result = await state.rpc<{ cards: { id: string; name: string; threshold: number; hidden: boolean }[] }>('quotaCards');
  assert.ok(result.ok);
  const ordinary = host(); t.after(() => ordinary.close());
  const baseline = await ordinary.rpc<typeof result.value>('quotaCards');
  assert.ok(baseline.ok);
  assert.deepEqual(result.value.cards.map(card => card.id), baseline.value.cards.map(card => card.id));
  const savedCard = result.value.cards.find(card => card.id === 'deepseek');
  assert.equal(savedCard?.name, 'Saved card');
  assert.equal(savedCard?.hidden, true);
  assert.equal(savedCard?.threshold, undefined, 'a legacy threshold without units is not activated');
  assert.ok(!result.value.cards.some(card => unknown.includes(card.id)));
  assert.ok(!state.credentialReads.some(key => key.includes('unknown-')));
  const credentialReadsBeforeDirectory = state.credentialReads.length;
  const directory = await state.rpc<unknown[]>('relayDirectory');
  assert.ok(directory.ok);
  assert.equal(state.credentialReads.length, credentialReadsBeforeDirectory);
  assert.ok(!state.credentialReads.some(key => key.includes('unknown-')));
});


test('dotted and 128-character account IDs survive quotaCards, preference save, and readback', async t => {
  type QuotaView = { revision: number; preferences: QuotaPreferences; cards: { id: string; name: string; threshold?: { kind: string; belowPercent?: number }; hidden: boolean }[] };
  for (const id of ['kimi.work', 'k' + 'x'.repeat(127)]) {
    const state = host({ reader: 'legacy', accounts: [{ id, provider: 'kimi-coding', credentialRef: 'KEY_WORK' }] });
    t.after(() => state.close());
    const first = await state.rpc<QuotaView>('quotaCards');
    assert.ok(first.ok); assert.ok(first.value.cards.some(card => card.id === id));
    const expected = { name: 'Work account', threshold: 23, hidden: true };
    const saved = await state.rpc<{ revision: number; preferences: QuotaPreferences }>('saveQuotaCards', { revision: first.value.revision, preferences: { ...first.value.preferences, [id]: expected } });
    assert.ok(saved.ok); assert.deepEqual(saved.value.preferences[id], expected);
    const reread = await state.rpc<QuotaView>('quotaCards');
    assert.ok(reread.ok); assert.deepEqual(reread.value.preferences[id], expected);
    const card = reread.value.cards.find(card => card.id === id)!;
    assert.equal(card.name, expected.name); assert.deepEqual(card.threshold, { kind: 'ratio', belowPercent: expected.threshold }); assert.equal(card.hidden, true);
  }
});

test('shared account ID validation rejects the same invalid vocabulary and length', () => {
  assert.equal(isAccountId('kimi.work'), true);
  assert.equal(isAccountId('a' + 'x'.repeat(127)), true);
  for (const value of ['', '.work', 'kimi/work', 'a' + 'x'.repeat(128), null, 42]) assert.equal(isAccountId(value), false);
});

test('a registered provider without a usage adapter is rejected before credential resolve', async t => {
  const state = host({ providers: ['registered-custom'], accounts: [{ id: 'custom.work', provider: 'registered-custom', credentialRef: 'UNSUPPORTED_REF' }], references: new Map([['UNSUPPORTED_REF', 'synthetic-custom']]) });
  t.after(() => state.close());
  const readsBefore = state.credentialReads.length;
  const result = await state.rpc('usage', { provider: 'registered-custom', accountId: 'custom.work' });
  assert.equal(result.ok, false);
  assert.equal(state.credentialReads.length, readsBefore);
  assert.ok(!state.credentialReads.includes('resolve:UNSUPPORTED_REF'));
});


test('hidden providers and account IDs are absent from directory, status and quota cards without credential reads', async t => {
  const state = host({ providers: ['antigravity', 'kimi-coding'], configurable: ['antigravity', 'kimi-coding'],
    accounts: [{ id: 'antigravity', credentialRef: 'HIDDEN_GATEWAY' }, { id: 'kimi.work', provider: 'kimi-coding', credentialRef: 'HIDDEN_WORK' }, { id: 'kimi.keep', provider: 'kimi-coding', credentialRef: 'VISIBLE_WORK' }],
    nativeProfiles: { antigravity: { apiKeyEnv: 'HIDDEN_GATEWAY', baseURL: 'http://127.0.0.1:24019/v1', models: [{ id: 'gemini-4-argon' }] }, 'kimi-coding': { baseURL: 'https://kimi.example', models: [{ id: 'kimi-example' }] } },
    hiddenProviders: ['antigravity'], hiddenAccounts: ['kimi.work'],
  }); t.after(() => state.close());
  const directory = await state.rpc<{ accounts: { id: string; providerIds: string[] }[] }[]>('relayDirectory');
  assert.ok(directory.ok);
  assert.ok(directory.value.flatMap(group => group.accounts).every(account => account.id !== 'kimi.work' && !account.providerIds.includes('antigravity')));
  const status = (await state.rpc<StatusRow[]>('status')).value;
  assert.ok(status.every(account => account.id !== 'kimi.work' && account.provider !== 'antigravity'));
  const quotas = (await state.rpc<{ cards: { id: string }[] }>('quotaCards')).value.cards;
  assert.ok(!quotas.some(card => ['antigravity', 'kimi.work'].includes(card.id)));
  assert.ok(quotas.some(card => card.id === 'kimi.keep'));
  const readsBefore = state.credentialReads.length, descriptionsBefore = state.credentialDescriptions.length;
  assert.equal((await state.rpc('usage', { provider: 'antigravity', accountId: 'antigravity' })).ok, false);
  assert.equal((await state.rpc('usage', { provider: 'kimi-coding', accountId: 'kimi.work' })).ok, false);
  assert.equal(state.credentialReads.length, readsBefore);
  assert.equal(state.credentialDescriptions.length, descriptionsBefore);
  assert.ok(state.credentialReads.every(value => !/HIDDEN_GATEWAY|HIDDEN_WORK/.test(value)));
  assert.ok(state.credentialDescriptions.every(value => !/HIDDEN_GATEWAY|HIDDEN_WORK/.test(value)));
});

test('native custom routes report env-only keys through value-free credential descriptions without usage', async t => {
  const providers = ['example-relay-gpt', 'example-alt-relay', 'example-alt-relay-responses', 'example-alt-relay-anthropic', 'volcengine-token-plan', 'dashscope-token-plan'];
  const refs = providers.map((_provider, index) => `VSP_TEST_ENV_ONLY_${index}`);
  const nativeProfiles = Object.fromEntries(providers.map((provider, index) => [provider, { apiKeyEnv: refs[index], baseURL: `https://${provider}.example/v1`, models: [{ id: 'gpt-example' }] }]));
  const state = host({ providers, configurable: providers, nativeProfiles, environmentRefs: refs }); t.after(() => state.close());
  const status = (await state.rpc<StatusRow[]>('status')).value.filter(row => providers.includes(row.provider));
  assert.equal(status.length, providers.length);
  assert.ok(status.every(row => row.connected && row.connectionState === 'configured' && row.source === 'env' && !row.usageAvailable));
  assert.ok(refs.every(ref => state.credentialDescriptions.includes(ref)));
  assert.ok(refs.every(ref => !state.credentialReads.includes(`resolve:${ref}`)));
  const beforeReads = state.credentialReads.length, beforeDescriptions = state.credentialDescriptions.length;
  assert.equal((await state.rpc('usage', { provider: providers[0], accountId: providers[0] })).ok, false);
  assert.equal(state.credentialReads.length, beforeReads); assert.equal(state.credentialDescriptions.length, beforeDescriptions);
  const quotas = (await state.rpc<{ cards: { id: string }[] }>('quotaCards')).value.cards;
  assert.ok(quotas.every(card => !providers.includes(card.id)));
});

test('custom route status without a safe credential reference stays unknown', async t => {
  const state = host({ providers: ['unmapped-custom'] }); t.after(() => state.close());
  const row = (await state.rpc<StatusRow[]>('status')).value.find(row => row.id === 'unmapped-custom')!;
  assert.equal(row.connectionState, 'unknown'); assert.equal(row.connected, false); assert.equal(row.usageAvailable, false);
});


test('hiding the only account of a provider cannot recreate it under a provider default identity', async t => {
  const state = host({ providers: ['registered-custom'], configurable: ['registered-custom'], accounts: [{ id: 'only.work', provider: 'registered-custom', credentialRef: 'ONLY_REF' }], hiddenAccounts: ['only.work'], nativeProfiles: { 'registered-custom': { apiKeyEnv: 'ONLY_REF', baseURL: 'https://custom.example/v1' } } });
  t.after(() => state.close());
  const groups = (await state.rpc<{ accounts: { providerIds: string[] }[] }[]>('relayDirectory')).value;
  assert.ok(groups.flatMap(group => group.accounts).every(account => !account.providerIds.includes('registered-custom')));
});

test('legacy quota reads cannot overwrite v1 bindings via either console save endpoint', async t => {
  const state = host({ reader: 'legacy', providers: [], console: {} });
  t.after(() => state.close());
  const legacy = (await state.rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read')).value;
  const native = (await state.rpc<ConsoleV3Result<ConsoleV3View>>('settings.models.read')).value;
  assert.ok(legacy.ok && native.ok);
  assert.equal(legacy.value.revision, native.value.revision);
  const patch = { quotaDisplay: { ...native.value.quotaDisplay, windows: { fixture: ['monthly'] } } };
  const expectedRevision = native.value.revision;
  assert.deepEqual((await state.rpc('consoleV3Save', { ...patch, revision: expectedRevision })).value, { ok: false, code: 'consoleLocked', issues: [] });
  assert.deepEqual((await state.rpc('settings.models.patch', { patch, expectedRevision })).value, { ok: false, code: 'consoleLocked', issues: [] });
  assert.deepEqual((await state.rpc('settings.models.patch', { patch: {}, expectedRevision: 'stale' })).value, { ok: false, code: 'consoleConflict', issues: [] });
  const nativeAdmission = state.nativeAdmission();
  assert.throws(() => nativeAdmission({ current: {}, next: { providerAccess: {} }, expectedRevision: 1 }), { code: 'quotaCardsUnavailable' });
  assert.throws(() => nativeAdmission({ current: {}, next: { expertRouting: {} }, expectedRevision: undefined }), { code: 'delegationConflict' });
  assert.doesNotThrow(() => nativeAdmission({ current: {}, next: { quotaCards: {} }, expectedRevision: 1 }));
  assert.equal((await state.rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read')).value.ok, true);
});

test('resolves loader namespace tandem-providers even when entry.fiber is unattached during synchronous apply', async t => {
  const state = host({
    sourceNamespace: 'tandem-providers',
    entries: [
      { disabled: true, options: { id: 'disabled-providers', name: 'tandem-providers' } },
      { disabled: false, options: { id: 'tandem-providers', name: 'tandem-providers' } },
    ],
    providers: ['openai-codex'],
    configurable: ['openai-codex'],
    console: {},
  });
  t.after(() => state.close());
  const consoleRes = await state.rpc<ConsoleV3Result<ConsoleV3View>>('consoleV3Read');
  assert.equal(consoleRes.ok, true);
  assert.equal(consoleRes.value.ok, true, JSON.stringify(consoleRes.value));
  const quotaRes = await state.rpc<QuotaCardsResponse>('quotaCards');
  assert.equal(quotaRes.ok, true);
  const delegationRes = await state.rpc('delegation');
  assert.equal(delegationRes.ok, true);
});

for (const configuredAccess of [false, true]) {
  const storage = configuredAccess ? 'providerAccess' : 'accounts';
  test(`CPA pool switches directly to New API while preserving sibling pools in ${storage}`, async t => {
    const providers = ['pool-a', 'pool-b'];
    const rows: AccountBinding[] = [
      { id: 'west', provider: 'pool-a', routeAccount: 'cpa-west' },
      { id: 'east', provider: 'pool-b', routeAccount: 'cpa-east' },
    ];
    const access = configuredAccess ? compileProviderAccess({ accounts: rows.map(row => ({ ...row })), relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] }) : undefined;
    const { rpc, bindingSettings } = await openQuotaLoader(t, {
      ...(configuredAccess ? { providerAccess: access } : { accounts: rows }),
      providers,
      cpaPoolProviders: providers,
    });
    const baseUrl = 'http://127.0.0.1:1/relay';
    const saved = await rpc<ProviderBindingView>('providerBindingSave', {
      providerId: 'pool-a',
      kind: 'newapi',
      newapi: { baseUrl, billingMultiplier: 2 },
    });
    assert.equal(saved.kind, 'newapi');
    assert.equal(saved.newapi?.baseUrl, baseUrl);
    assert.equal(saved.newapi?.billingMultiplier, 2);
    const reread = await rpc<ProviderBindingView>('providerBindingRead', { providerId: 'pool-a' });
    assert.equal(reread.kind, 'newapi');
    assert.equal(reread.newapi?.baseUrl, baseUrl);
    assert.equal(reread.newapi?.billingMultiplier, 2);
    const sibling = await rpc<ProviderBindingView>('providerBindingRead', { providerId: 'pool-b' });
    assert.equal(sibling.kind, 'cpa-pool');
    assert.deepEqual(sibling.cpaPool?.routeAccounts, ['cpa-east']);
    assert.deepEqual(bindingSettings().cpaPoolProviders, ['pool-b']);
  });
}

test('vsp-providers.status reports configured=false for unconfigured placeholders and configured=true when bound or connected', async t => {
  const clean = host({ providers: ['unmapped-custom'] });
  t.after(() => clean.close());
  const cleanRows = (await clean.rpc<StatusRow[]>('status')).value;
  const cleanDevin = cleanRows.find(row => row.provider === 'devin');
  const cleanCustom = cleanRows.find(row => row.id === 'unmapped-custom');
  assert.equal(cleanDevin?.configured, false);
  assert.equal(cleanCustom?.configured, false);

  const { keyFor } = await import('../src/auth.js');
  const validDevinJwt = `h.${Buffer.from(JSON.stringify({ session_id: 's1' })).toString('base64url')}.s`;
  const bound = host({
    accounts: [{ id: 'custom-bound', provider: 'custom-bound', credentialRef: 'CUSTOM_REF' }],
    providers: ['custom-bound'],
    records: new Map([[keyFor('devin'), { kind: 'grant', payload: { access: validDevinJwt, expires: Date.now() + 60_000 } }]]),
  });
  t.after(() => bound.close());
  const boundRows = (await bound.rpc<StatusRow[]>('status')).value;
  assert.equal(boundRows.find(row => row.id === 'custom-bound')?.configured, true);
  assert.equal(boundRows.find(row => row.provider === 'devin')?.configured, true);
});
