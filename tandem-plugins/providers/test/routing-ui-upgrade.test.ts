import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot } from '@deepseek-ai/dsh-app-boot';
import { catalogImplementationId, createCatalogOperations } from '../src/catalog-ops.js';
import { sourceAccountStatus } from '../src/source-account-status.js';
import type { ProviderAccessModel, QuotaCardView } from '../src/quota-types.js';
import { projectSeriesCatalog } from '../src/series-catalog.js';
import { identifyModel, recommendModel, storeModelRouting } from '../src/model-routing.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXPERT_ROUTING, type DelegationHost, type DelegationSnapshot } from '../src/delegation.js';
import { addCatalogModels, canonicalModelId, migrateModelRouting, parseExpertRoutingV3, parseModelRouting, planModelSources, resolveModelRouting } from '../src/model-routing.js';
import { ConsoleV3Controller } from '../src/console-v3.js';
import { buildCanonicalGroups } from '../src/client/model-catalog.js';

test('old v3 documents acquire missing built-in roles without resurrecting deleted roles', () => {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  delete r.expertRouting.roles['reviewer-doc'];
  delete r.expertRouting.roles.media;
  const upgraded = resolveModelRouting(r.expertRouting, r.modelRouting, {}, () => DEFAULT_EXPERT_ROUTING);
  assert.equal(upgraded.expertRouting.roles['reviewer-doc']!.label, '文稿审查');
  assert.equal(upgraded.expertRouting.roles['reviewer-doc']!.access, 'read');
  assert.ok(upgraded.expertRouting.roles.media);
  r.expertRouting.removedRoles = ['reviewer-doc', 'media'];
  const deleted = parseExpertRoutingV3(r.expertRouting, r.modelRouting);
  assert.equal(deleted.roles['reviewer-doc'], undefined);
  assert.equal(deleted.roles.media, undefined);
});

test('console role deletion writes a tombstone and survives subsequent reads', async () => {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  for (const role of Object.values(r.expertRouting.roles)) role.effort = null;
  const state: DelegationSnapshot = { source: { ns: 'vsp', revision: 0, value: { modelRouting: r.modelRouting, expertRouting: r.expertRouting }, user: {} }, pool: { ns: 'pool', revision: 0, value: {}, user: {} } };
  const host: DelegationHost = { read: async () => structuredClone(state), catalog: async () => ({ models: Object.values(r.modelRouting.models).flatMap(model => Object.values(model.implementations).map(impl => ({ ...impl, execution: impl.execution === 'external' ? 'external' as const : undefined, name: model.name, efforts: [] }))) }), mutate: async (_ns, ops) => { for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value); else delete state.source.value[op.path[0]!]; state.source.revision++; state.source.user = structuredClone(state.source.value); } };
  const controller = new ConsoleV3Controller(host), before = await controller.read(); assert.ok(before.ok);
  const experts = structuredClone(before.value.config.expertRouting); delete experts.roles['reviewer-doc'];
  const saved = await controller.save({ revision: before.value.revision, expertRouting: experts }); assert.ok(saved.ok, JSON.stringify(saved));
  assert.ok(saved.value.config.expertRouting.removedRoles!.includes('reviewer-doc'));
  const after = await controller.read(); assert.ok(after.ok);
  assert.equal(after.value.roles.some(role => role.id === 'reviewer-doc'), false);
});

test('display-name-is-not-series: unknown same-name sources stay separate and declared identities remain usable', () => {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  addCatalogModels(r, [
    { provider: 'old-a', model: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash · AGY', efforts: [] },
    { provider: 'old-b', model: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: [] },
    { provider: 'old-a', model: 'gpt-6.1-sol', name: 'Sol', efforts: [] },
    { provider: 'old-b', model: 'gpt-6-astra', name: 'Astra', efforts: [] },
  ]);
  const grouped = Object.values(r.modelRouting.models).filter(model => Object.values(model.implementations).some(impl => impl.model === 'gemini-3.8-flash'));
  assert.equal(grouped.length, 2);
  assert.deepEqual(grouped.flatMap(model => Object.keys(model.implementations)).sort(), ['old-a', 'old-b']);
  assert.ok(r.modelRouting.models['gpt-6.1-sol']!.implementations['old-a']);
  assert.ok(r.modelRouting.models['gpt-6-astra']!.implementations['old-b']);
  const picker = buildCanonicalGroups([{ id: 'agy-acp', models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash · AGY' }] }]);
  assert.equal(picker[0]!.name, 'Gemini 3.8 Flash');
});

test('historical isolated references normalize without losing exact pinned routes', () => {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  for (const provider of ['legacy-a', 'legacy-b']) {
    const id = `local/${provider}/gpt-6-astra`;
    r.modelRouting.sources[provider] = { id: provider, name: provider, kind: 'custom', enabled: true, accounts: [] };
    r.modelRouting.models[id] = { id, name: 'gpt-6-astra', vendor: provider, family: 'gpt', implementations: { [provider]: { provider, model: 'gpt-6-astra' } } };
    r.modelRouting.subagentPool.models.push(id);
  }
  r.modelRouting = parseModelRouting(r.modelRouting);
  assert.equal(canonicalModelId(r.modelRouting, 'local/legacy-b/gpt-6-astra'), 'gpt-6-astra');
  assert.equal(Object.keys(r.modelRouting.models).filter(id => id.includes('legacy-')).length, 0);
  const route = { provider: 'legacy-b', model: 'gpt-6-astra' };
  const plan = planModelSources(r, route, { model: 'local/legacy-b/gpt-6-astra', explicitProvider: true, session: { allowChannelFallback: false } });
  assert.deepEqual(plan.map(({ provider, model }) => ({ provider, model })), [route]);
});

function releaseFixture() {
  const r = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  const old = 'gpt-6-astra', next = 'gpt-6.2-astra', series = 'astra-generation-six';
  r.modelRouting.catalog = { series: { [series]: { modelSeriesId: series, vendorId: 'OpenAI', productLine: 'Astra', variant: 'standard', compatibilityClass: 'astra-v6' } }, descriptionLibrary: { revision: 'fixture', models: { [next]: 'Default description' }, series: {} } };
  const original = r.modelRouting.models[old]!;
  original.vendor = 'OpenAI';
  original.release = { modelSeriesId: series, metadataSource: 'verified-catalog', versionTuple: [6, 0], track: 'stable' };
  r.modelRouting.models[next] = { ...structuredClone(original), id: next, implementations: { 'openai-codex': { provider: 'openai-codex', model: next } }, release: {
    ...original.release, versionTuple: [6, 2], declaredReplacesModelId: old, releaseDate: '2026-01-01',
  } };
  return { r, old, next, original, available: [{ provider: 'openai-codex', model: next, efforts: ['high'] }] };
}

test('declared-minor-series-upgrade changes only the recommendation', () => {
  const { r, old, next, available } = releaseFixture();
  const role = { access: 'write' as const, effort: 'high' };
  assert.equal(recommendModel(r.modelRouting, old, role, available), next);
  assert.equal(recommendModel(r.modelRouting, old, { ...role, effort: 'max' }, available), old);
  const projected = projectSeriesCatalog(r.modelRouting);
  assert.equal(projected.row(old).releaseDate, null);
  assert.equal(projected.row(next).releaseDate, '2026-01-01');
  assert.equal(projected.row(next).changeId, projected.row(old).changeId);
  const exact = { provider: 'openai-codex', model: old };
  assert.deepEqual(identifyModel(r.modelRouting, exact)?.model, old);
});

test('description-precedence and user-override-and-restore are independent of route identity', () => {
  const { r, old, next, original, available } = releaseFixture();
  original.description = { mode: 'override', text: 'User original' };
  const view = () => projectSeriesCatalog(r.modelRouting).row(next);
  assert.equal(view().description, 'User original');
  assert.equal(view().descriptionInheritedFromModelId, old);
  const model = r.modelRouting.models[next]!;
  model.description = { mode: 'clear' };
  assert.equal(view().description, undefined);
  assert.equal(view().descriptionSource, 'user');
  model.description = { mode: 'library' };
  assert.equal(view().description, 'Default description');
  delete model.description;
  assert.equal(view().description, 'User original');
  r.modelRouting.catalog!.replacementOverrides = { [old]: { disabled: true } };
  assert.equal(recommendModel(r.modelRouting, old, { access: 'write', effort: 'high' }, available), old);
  assert.equal(view().description, 'Default description');
  const restored = parseModelRouting(storeModelRouting(r.modelRouting));
  assert.equal(projectSeriesCatalog(restored).row(old).replacementState, 'restored');
});


test('catalog preview and apply preserve manual priority, suppression, and CAS', async () => {
  const fixture = releaseFixture();
  const sourceId = 'openai-codex', signal = new AbortController().signal, newWire = 'fixture-wire';
  let revision = 0, routing = fixture.r.modelRouting, failed = false, verified = true;
  let writes = 0;
  const actions = createCatalogOperations({
    read: async () => ({ revision: String(revision), routing: structuredClone(routing) }),
    apply: async (before, next) => {
      assert.equal(before.revision, String(revision));
      routing = parseModelRouting(storeModelRouting(next)); writes++; revision++;
      return { revision: String(revision), routing };
    },
    registered: provider => provider === sourceId,
    discovery: () => ({
      supports: () => verified,
      read: async provider => {
        assert.equal(provider, sourceId);
        if (!verified) return { ok: false, code: 'CATALOG_DISCOVERY_UNSUPPORTED' };
        if (failed) throw new Error('raw provider message');
        return { ok: true, models: [{ id: newWire, name: 'Upstream' }] };
      },
    }),
  });
  const preview = (op: unknown) => actions('preview', { sourceId, expectedRevision: String(revision), op }, signal);
  const apply = (previewId: string, expectedRevision = String(revision)) => actions('apply', { sourceId, expectedRevision, previewId }, signal);
  async function commit(op: unknown) {
    const result = await preview(op);
    assert.ok(result.ok && 'previewId' in result && result.previewId);
    const saved = await apply(result.previewId);
    assert.ok(saved.ok && 'catalog' in saved && saved.catalog);
    return saved;
  }
  const suggested = await preview({ kind: 'syncLatest' });
  assert.ok(suggested.ok && 'recommendationChanges' in suggested && suggested.recommendationChanges?.some(item => item.replacedByModelId === fixture.next));
  assert.equal(writes, 0);
  await commit({ kind: 'syncUpstream' });
  const implementationId = catalogImplementationId(sourceId, newWire);
  const edited = await commit({ kind: 'edit', changes: [{ action: 'upsert', implementationId, wireModelId: newWire, patch: { displayName: 'Manual' } }] });
  assert.equal(edited.catalog!.rows.find(row => row.implementationId === implementationId)?.displayName, 'Manual');
  const synced = await commit({ kind: 'syncUpstream' });
  assert.equal(synced.catalog!.rows.find(row => row.implementationId === implementationId)?.displayName, 'Manual');
  const removed = await commit({ kind: 'edit', changes: [{ action: 'remove', implementationId }] });
  assert.equal(removed.catalog!.rows.find(row => row.implementationId === implementationId)?.suppressed, true);
  const restored = await commit({ kind: 'edit', changes: [{ action: 'unsuppress', implementationId }] });
  assert.equal(restored.catalog!.rows.find(row => row.implementationId === implementationId)?.suppressed, false);
  const cleared = await commit({ kind: 'clear', target: 'manualOverrides' });
  assert.equal(cleared.catalog!.rows.find(row => row.implementationId === implementationId)?.displayName, 'Upstream');
  const stale = await preview({ kind: 'clear', target: 'all' });
  assert.ok(stale.ok && 'previewId' in stale && stale.previewId);
  const before = revision; revision++;
  assert.match(JSON.stringify(await apply(stale.previewId, String(before))), /CATALOG_REVISION_CONFLICT/);
  const all = await commit({ kind: 'clear', target: 'all' });
  assert.equal(all.restorePreviewAvailable, true);
  assert.ok(all.catalog!.rows.every(row => row.suppressed));
  const savedWrites = writes;
  failed = true;
  const failure = await preview({ kind: 'syncUpstream' });
  assert.match(JSON.stringify(failure), /UPSTREAM_TRANSPORT/);
  assert.doesNotMatch(JSON.stringify(failure), /raw provider message/);
  verified = false;
  assert.match(JSON.stringify(await preview({ kind: 'syncUpstream' })), /CATALOG_DISCOVERY_UNSUPPORTED/);
  assert.equal(writes, savedWrites);
});

test('source account status never repeats pool readings or invents windows and pin capability', () => {
  const source: ProviderAccessModel['sources'][number] = { id: 'gateway', kind: 'gateway', name: 'Gateway', enabled: true, deployment: 'external', inference: [], quotaConnectorIds: [], accounts: [{ id: 'a', name: 'First' }, { id: 'b', name: 'Second' }] };
  const access: ProviderAccessModel = { version: 1, origin: 'configured', sources: [source], connectors: [], preferences: [], pending: [], bindings: [
    { id: 'one', sourceId: 'gateway', connectorId: 'fixture', connectionIds: [], scope: { kind: 'account', accountId: 'a' } },
    { id: 'pool', sourceId: 'gateway', connectorId: 'fixture', connectionIds: [], scope: { kind: 'group', groupId: 'p' } },
  ] };
  const reading = (scope: 'account' | 'group', accountId?: string) => ({ scope, ...(accountId ? { accountId } : {}), billingKind: 'unknown' as const, windows: [{ id: 'five-hour', label: '5h', state: 'ready' as const, percent: 12 }], balances: [], failures: [] });
  const cards = [{ bindingId: 'one', readings: reading('account', 'a') }, { bindingId: 'pool', readings: reading('group') }] as Partial<QuotaCardView>[] as QuotaCardView[];
  const result = sourceAccountStatus('gateway', access, cards);
  assert.ok(result.ok);
  assert.equal(result.coverage, 'partial');
  assert.equal(result.pinCapability, 'none');
  assert.deepEqual(result.accounts.map(account => [account.accountId, account.membership, account.readings.length]), [['a', 'unknown', 1], ['b', 'unknown', 0]]);
  assert.equal(result.accounts[0]!.readings[0]!.windows.length, 1);
  assert.equal(result.unscopedReadings.length, 1);
});


test('Loader catalog discovery uses stored route, safe egress, and preview-only I/O', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-catalog-discovery-'));
  let reply = 'ok', revokeDuringRead: (() => void) | undefined;
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    if (reply === 'redirect') { res.writeHead(302, { location: '/wrong-destination' }).end(); return; }
    if (reply === '401' || reply === '429') { res.writeHead(Number(reply)).end(); return; }
    if (reply === 'disconnect') { req.socket.destroy(); return; }
    if (reply === 'large') { res.end('x'.repeat(4 * 1024 * 1024 + 1)); return; }
    revokeDuringRead?.();
    res.end(JSON.stringify({ data: [{ id: 'stored-model' }, { id: 'new-model' }], has_more: reply === 'partial' }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const module = (path: string) => new URL('../../../' + path, import.meta.url).href;
  const profile = (api: string, catalogDiscovery = true) => ({ api, baseURL: endpoint, apiKeyEnv: 'VSP_SYNTHETIC_CATALOG_KEY', catalogDiscovery, models: [{ id: 'stored-model' }] });
  const config = join(root, 'cordis.yml');
  const providers = { open: profile('openai-responses'), anthropicFixture: profile('anthropic-messages'), disabled: profile('openai-completions', false), denied: profile('openai-completions') };
  const direct = { mode: 'direct' };
  await writeFile(config, JSON.stringify([
    { id: 'llm', name: module('packages/llm/llm/lib/index.js') },
    { id: 'network', name: module('tandem-plugins/network-transport/index.mjs'), config: { network: { revision: 1,
      providerNetwork: { ...Object.fromEntries(Object.keys(providers).map(provider => [provider, direct])), denied: { mode: 'unverified' } }, accountNetwork: { VSP_SYNTHETIC_CATALOG_KEY: direct } } } },
    { id: 'llm-pi-ai', name: module('packages/llm/llm-pi-ai/lib/index.js'), config: { providers } },
  ]));
  let ctx: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    ctx = await boot('vsp-catalog-discovery-test', config, undefined, fixture => {
      fixture.provide('credentials', { resolve: async (ref: string) => ref === 'VSP_SYNTHETIC_CATALOG_KEY' ? { value: 'synthetic' } : undefined } as never);
    });
    const service = ctx.get('providerCatalogDiscovery'); assert.ok(service);
    const routing = releaseFixture().r.modelRouting;
    for (const provider of [...Object.keys(providers), 'unsupported']) {
      routing.sources[provider] = { id: provider, name: provider, kind: 'custom', enabled: true, accounts: [] };
      routing.models[provider] = { id: provider, name: provider, vendor: 'fixture', family: 'gpt', implementations: { [provider]: { provider, model: 'stored-model' } } };
    }
    let revision = 0, writes = 0;
    const actions = createCatalogOperations({
      read: async () => ({ revision: String(revision), routing: structuredClone(routing) }),
      apply: async (_old, next) => { routing.sourceCatalogs = next.sourceCatalogs; writes++; revision++; return { revision: String(revision), routing }; },
      registered: provider => ctx!.llm.listProviders().some(row => row.id === provider),
      discovery: () => service,
    });
    const signal = new AbortController().signal;
    const preview = (sourceId: string) => actions('preview', { sourceId, expectedRevision: String(revision), op: { kind: 'syncUpstream', providerId: 'denied' } }, signal);
    for (const sourceId of ['open', 'anthropicFixture']) {
      assert.match(JSON.stringify(await actions('read', { sourceId }, signal)), /"discoveryCapability":"readonly"/);
      const before = seen.length, result = await preview(sourceId);
      assert.ok(result.ok && 'previewId' in result && result.previewId, JSON.stringify(result));
      assert.equal(seen.length, before + 1);
      assert.ok((await actions('apply', { sourceId, expectedRevision: String(revision), previewId: result.previewId }, signal)).ok);
      assert.equal(seen.length, before + 1);
    }
    assert.deepEqual(seen, ['/models', '/v1/models?limit=1000']);
    for (const sourceId of ['disabled', 'unsupported', 'denied']) {
      assert.match(JSON.stringify(await actions('read', { sourceId }, signal)), /"discoveryCapability":"none"/);
      assert.match(JSON.stringify(await preview(sourceId)), sourceId === 'denied' ? /SOURCE_NETWORK_DENIED/ : /CATALOG_DISCOVERY_UNSUPPORTED/);
    }
    assert.equal(seen.length, 2);
    for (const [behavior, code] of Object.entries({ redirect: 'SOURCE_NETWORK_DENIED', large: 'UPSTREAM_INCOMPLETE', partial: 'UPSTREAM_INCOMPLETE',
      '401': 'UPSTREAM_AUTH', '429': 'UPSTREAM_RATE_LIMIT', disconnect: 'UPSTREAM_TRANSPORT' })) {
      reply = behavior;
      const before: number = seen.length;
      assert.match(JSON.stringify(await preview('open')), new RegExp(code));
      assert.equal(seen.length, before + 1);
    }
    assert.ok(!seen.includes('/wrong-destination'));
    reply = 'ok'; revokeDuringRead = () => { routing.sources.open!.enabled = false; revision++; };
    assert.match(JSON.stringify(await preview('open')), /CATALOG_REVISION_CONFLICT/);
    const done = seen.length;
    assert.match(JSON.stringify(await preview('open')), /SOURCE_DISABLED/);
    assert.equal(seen.length, done);
    assert.equal(writes, 2);
  } finally {
    await ctx?.fiber.dispose();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rm(root, { recursive: true, force: true });
  }
});
