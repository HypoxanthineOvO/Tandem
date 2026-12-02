import test from 'node:test';
import assert from 'node:assert/strict';
import { compileProviderAccess, validateProviderAccess } from '../src/provider-access.js';
import { createProviderQuotaController, createQuotaCardsReader, projectQuotaCards, standardQuotaNotice, standardQuotaToolCards, relevantQuota, legacyQuotaResults, quotaCard } from '../src/quota-cards.js';
import { selectedQuotaRoute } from '../src/quota-notices.js';
import { createQuotaService } from '../src/quota-service.js';
import { createQuotaAdapterRegistry, getQuotaParser } from '../src/quota-parsers/index.js';
import type { QuotaSnapshot, QuotaReadResult, QuotaPreferenceV1 } from '../src/quota-types.js';

const makeModel = () => compileProviderAccess({ accounts: [{ id: 'card-local', provider: 'claude-cpa', credentialFile: '/fake/backend-owner-reference.json', routeAccount: 'cpa2' }], relayDirectoryAccounts: [], quotaCards: { 'card-local': { threshold: 15, name: 'Work quota' } }, providerIds: ['anthropic'] });
function fixture() {
  const model = makeModel(), binding = model.bindings[0]!, connector = model.connectors[0]!;
  const base = { id: 'sample', connectorId: connector.id, bindingId: binding.id, metricId: 'weekly', scope: binding.scope, updatedAt: 1000, fetchedAt: 1000, stale: false, sourceKind: 'upstream-subscription' as const, provenance: 'reported' as const };
  const ratio: QuotaSnapshot = { ...base, kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: 5, resetAt: 2000, window: { id: 'week', label: 'weekly', endAt: 2000 } };
  const results = (metrics: QuotaSnapshot[] = [ratio]) => new Map<string, QuotaReadResult>([[connector.id, { state: 'ready', snapshots: metrics, checkedAt: 1000, failures: [] }]]);
  return { model, binding, connector, ratio, results };
}

test('standard cards whitelist fields and preserve local binding even for unavailable/unlimited cards', () => {
  const f = fixture(); Object.assign(f.ratio, { raw: 'private', evidenceRef: '/private/path', externalAccountRef: 'real-account' });
  f.binding.externalAccountRef = 'real-account';
  const card = projectQuotaCards(f.model, f.results())[0]!;
  assert.equal(card.id, 'card-local'); assert.equal(card.bindingId, f.binding.id); assert.equal(card.metrics[0]!.scope.kind, 'account');
  assert.doesNotMatch(JSON.stringify(card), /real-account|externalAccountRef|private|credentialFile|endpoint|evidenceRef/);
  assert.equal(card.readings?.accountId, 'card-local');
  assert.equal(card.metrics[0]!.freshUntil, 2000); assert.equal(card.metrics[0]!.staleUntil, 2000);
  assert.equal(projectQuotaCards(f.model, f.results([]))[0]!.bindingId, f.binding.id);
  const unlimited = f.results([]).get(f.connector.id)!; unlimited.unbounded = [{ bindingId: f.binding.id, metricId: 'no-limit', scope: f.binding.scope, updatedAt: 1000, stale: false }];
  assert.equal(projectQuotaCards(f.model, new Map([[f.connector.id, unlimited]]))[0]!.unbounded.length, 1);
  const summary = JSON.stringify(standardQuotaToolCards([card]));
  assert.match(summary, /scopeKind|percent|remainingPercent/); assert.doesNotMatch(summary, /bindingId|connectorId|cpa2|card-local|accountId|provider|externalAccount/);
});

test('primary ratio respects exact model applicability, not lowest unrelated Opus window', () => {
  const f = fixture(); const sonnet = { ...f.ratio, id: 'sonnet', metricId: 'sonnet', remainingPercent: 45, modelIds: ['claude-sonnet-5-5'] };
  const opus = { ...f.ratio, id: 'opus', metricId: 'opus', remainingPercent: 1, modelIds: ['claude-opus-5-5'] };
  assert.equal(projectQuotaCards(f.model, f.results([sonnet, opus]), 'cpa2/claude-sonnet-5-5')[0]!.primaryMetricId, 'sonnet');
  const stale = { ...sonnet, stale: true }; assert.equal(projectQuotaCards(f.model, f.results([stale, opus]), 'claude-sonnet-5-5')[0]!.primaryMetricId, undefined);
});

test('balance/usage thresholds require exact units; missing, stale, estimated and ended values never notify', () => {
  const f = fixture();
  const balance: QuotaSnapshot = { ...f.ratio, id: 'wallet', metricId: 'wallet', kind: 'balance', denomination: { unit: 'money', currency: 'CNY' }, remaining: 0 };
  const preference: QuotaPreferenceV1 = { bindingId: f.binding.id, metricId: 'wallet', notificationsEnabled: true, threshold: { kind: 'balance', below: 10, denomination: { unit: 'money', currency: 'CNY' } } };
  f.model.preferences = [preference];
  const card = projectQuotaCards(f.model, f.results([balance]))[0]!;
  assert.match(standardQuotaNotice(card, 1001, [preference])!.text, /0 CNY.*10 CNY/);
  assert.equal(standardQuotaNotice(card, 1001, [{ ...preference, threshold: { kind: 'balance', below: 10, denomination: { unit: 'money', currency: 'USD' } } }]), undefined);
  for (const value of [{ ...balance, stale: true }, { ...balance, provenance: 'estimated' as const }, { ...balance, updatedAt: null }]) assert.equal(standardQuotaNotice(projectQuotaCards(f.model, f.results([value]))[0]!, 1001, [preference]), undefined);
  assert.equal(standardQuotaNotice(card, 2000, [preference]), undefined);
  const usage: QuotaSnapshot = { ...f.ratio, id: 'spent', metricId: 'spent', kind: 'usage', denomination: { unit: 'tokens' }, used: 200, coverage: 'gateway-only' };
  const rule: QuotaPreferenceV1 = { bindingId: f.binding.id, metricId: 'spent', notificationsEnabled: true, threshold: { kind: 'usage', above: 100, denomination: { unit: 'tokens' }, windowId: 'week' } };
  f.model.preferences = [rule]; assert.match(standardQuotaNotice(projectQuotaCards(f.model, f.results([usage]))[0]!, 1001, [rule])!.text, /200 tokens.*100 tokens/);
});

test('CPA explicit routeAccount agrees with actual receipt; pending and pool alias never target all cards', () => {
  const f = fixture(), card = projectQuotaCards(f.model, f.results())[0]!;
  const own = [{ type: 'model/selection', data: { provider: 'anthropic', model: 'claude-opus-5-5' } }, { type: 'plugin:vsp/model-route', data: { sessionId: 'self', actual: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' } } }];
  assert.equal(relevantQuota(card, { provider: 'anthropic', model: 'claude-opus-5-5' }), false);
  assert.equal(relevantQuota(card, selectedQuotaRoute({ id: 'self', ownEvents: () => own })), true);
  assert.equal(relevantQuota(card, selectedQuotaRoute({ id: 'other', ownEvents: () => own })), false);
  assert.equal(relevantQuota(card, { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', account: 'different-actual-pin' }), false, 'mismatched actual pin suppresses targeted notices');
  f.binding.pairing = 'pending'; delete f.binding.routeAccount;
  const pending = projectQuotaCards(f.model, f.results())[0]!;
  assert.equal(pending.notificationsEnabled, false); assert.equal(standardQuotaNotice(pending, 1001), undefined);
});

function settingsFixture() {
  let revision = 1;
  const initial = makeModel();
  const value: Record<string, unknown> = { quotaCards: { 'card-local': { threshold: 15 } }, unrelated: 'keep' };
  const readModel = () => compileProviderAccess({ providerAccess: value.providerAccess, accounts: initial.legacy!.accounts, relayDirectoryAccounts: [], quotaCards: value.quotaCards, providerIds: ['anthropic'] });
  const controller = createProviderQuotaController({ describe: () => [{ ns: 'vsp-providers', revision, value }], async mutate(_ns, ops, expected) { assert.equal(expected, revision); for (const op of ops) value[String(op.path[0])] = op.value; revision++; } }, readModel);
  return { controller, value, readModel, initial };
}

test('typed preference save materializes one authoritative v1 writer and preserves old rollback data', async () => {
  const f = settingsFixture(), bindingId = f.initial.bindings[0]!.id;
  const preferences: QuotaPreferenceV1[] = [{ bindingId, metricId: 'weekly', notificationsEnabled: true, threshold: { kind: 'ratio', belowPercent: 9, windowId: 'week' } }, { bindingId, metricId: 'wallet', notificationsEnabled: false, threshold: { kind: 'balance', below: 20, denomination: { unit: 'money', currency: 'CNY' } } }];
  assert.deepEqual(await f.controller.savePreferences({ revision: 1, preferences }), { revision: 2 });
  assert.equal(f.readModel().origin, 'configured'); assert.deepEqual(f.controller.readPreferences().preferences, preferences);
  assert.deepEqual(f.value.quotaCards, { 'card-local': { threshold: 15 } }); assert.equal(f.value.unrelated, 'keep');
  assert.equal(validateProviderAccess(f.value.providerAccess).length, 0);
  await assert.rejects(f.controller.savePreferences({ revision: 1, preferences: [] }), /quotaCardsConflict/);
  const rollback = compileProviderAccess({ accounts: f.initial.legacy!.accounts, relayDirectoryAccounts: [], quotaCards: f.value.quotaCards, providerIds: ['anthropic'] });
  assert.equal(rollback.origin, 'legacy-projection'); assert.equal(rollback.preferences[0]!.threshold?.kind === 'ratio' && rollback.preferences[0]!.threshold.belowPercent, 15);
});

test('pairing uses explicit CPA physical prefix and opaque backend candidate, never order/email/name', async () => {
  const f = settingsFixture(), bindingId = f.initial.bindings[0]!.id;
  const read = f.controller.bindings(); assert.equal(read.bindings[0]!.candidates.length, 0);
  await f.controller.saveBinding({ revision: 1, bindingId, routeAccount: 'cpa3' });
  assert.equal(f.readModel().bindings[0]!.routeAccount, 'cpa3'); assert.equal(f.readModel().bindings[0]!.pairing, 'paired');
  assert.equal(f.controller.bindings().revision, 2);
  await assert.rejects(f.controller.saveBinding({ revision: 2, bindingId, routeAccount: 'cpa2', candidateId: 'guessed-email' }), /quotaCardsInvalid/);
  const persisted = f.value.providerAccess as ReturnType<typeof makeModel>;
  persisted.bindings[0]!.externalAccountRef = 'external-private-identity';
  const candidates = f.controller.bindings(); assert.equal(candidates.bindings[0]!.candidates.length, 1);
  assert.doesNotMatch(JSON.stringify(candidates), /external-private-identity|credentialFile|endpoint/);
  await f.controller.saveBinding({ revision: 2, bindingId, routeAccount: 'cpa4', candidateId: candidates.bindings[0]!.candidates[0]!.id });
  assert.equal(f.readModel().bindings[0]!.externalAccountRef, 'external-private-identity'); assert.equal(f.readModel().bindings[0]!.routeAccount, 'cpa4');
});

test('legacy projected card can be displayed in standard UI without reviving unknown units or stale values', () => {
  const f = fixture();
  const old = quotaCard({ id: 'card-local', provider: 'claude-cpa' }, { 'card-local': { threshold: 15 } }, { state: 'ready', checkedAt: 1000, windows: [{ label: 'weekly', usedPercent: 95, resetsAt: 2000 }] });
  const card = projectQuotaCards(f.model, legacyQuotaResults(f.model, [old]))[0]!;
  assert.equal(card.metrics[0]!.kind === 'ratio' && card.metrics[0]!.remainingPercent, 5);
  assert.equal(card.metrics[0]!.updatedAt, 1000); assert.equal(card.bindingId, f.binding.id);
});

test('preference input rejects unknown secret/projection fields, duplicate metric and wrong unit threshold', async () => {
  const f = settingsFixture(), bindingId = f.initial.bindings[0]!.id;
  for (const preferences of [ [{ bindingId, endpoint: 'https://private.example' }], [{ bindingId, threshold: { kind: 'ratio', belowPercent: 101 } }], [{ bindingId, threshold: { kind: 'balance', below: 1, denomination: { unit: 'money' } } }], [{ bindingId }, { bindingId }] ]) await assert.rejects(f.controller.savePreferences({ revision: 1, preferences }), /quotaCardsInvalid/);
});


test('quotaCards/refreshQuota returns the snapshot and routes manual refresh to the exact card', async () => {
  const f = fixture(), calls: Array<string | undefined> = [];
  const read = createQuotaCardsReader({
    cards: now => projectQuotaCards(f.model, f.results(), undefined, now),
    preferences: () => ({ revision: 7, preferences: { 'card-local': { threshold: 15 } } }),
    revision: () => 9, refresh: card => { calls.push(card?.bindingId); }, isRefreshing: () => calls.length > 0, now: () => 1001,
  });
  const signal = new AbortController().signal;
  const cards = await read({}, false, signal);
  assert.equal(cards.revision, 7); assert.equal(cards.now, 1001); assert.equal(cards.quotaRevision, 9);
  assert.equal(cards.cards[0]!.bindingId, f.binding.id);
  assert.equal(cards.snapshotUpdatedAt, 1000); assert.equal(cards.snapshotStale, false);
  assert.deepEqual(calls, []);
  const manual = await read({ cardId:'card-local' }, true, signal);
  assert.deepEqual(calls, [f.binding.id]); assert.equal(manual.refreshing, true);
  for (const payload of [{cardId:'missing'}, {cardId:1}, {url:'https://example.invalid'}, []]) await assert.rejects(read(payload, true, signal), /quotaCardsInvalid/);
  const aborted = new AbortController(); aborted.abort(); await assert.rejects(read({}, false, aborted.signal));
});

test('arbitrary configured account count keeps distinct binding and opaque candidate identities', async () => {
  const count = 13;
  const model = compileProviderAccess({ accounts: Array.from({length:count}, (_,i) => ({ id:`quota-local-${i}`,provider:'claude-cpa',credentialFile:`/fake/owner-${i}.json`,routeAccount:`physical-${i}`,externalAccountRef:`backend-private-${i}` })), relayDirectoryAccounts:[],quotaCards:{},providerIds:['anthropic'] });
  let revision = 1; const value = { providerAccess:model };
  const controller = createProviderQuotaController({describe:()=>[{ns:'vsp-providers',revision,value}],async mutate(_ns,ops) {value.providerAccess=ops[0]!.value as typeof model;revision++;}},()=>value.providerAccess);
  const result=controller.bindings(); assert.equal(result.bindings.length,count); assert.equal(new Set(result.bindings.map(b=>b.id)).size,count); assert.equal(new Set(result.bindings.flatMap(b=>b.candidates.map(c=>c.id))).size,count);
  assert.doesNotMatch(JSON.stringify(result),/backend-private/);
  await controller.saveBinding({revision:1,bindingId:result.bindings[count-1]!.id,routeAccount:'arbitrary-physical-alias',candidateId:result.bindings[count-1]!.candidates[0]!.id});
  assert.equal(value.providerAccess.bindings[count-1]!.routeAccount,'arbitrary-physical-alias');
});

test('eight-account mixed pool preserves independent 5h and 7d readings and balance', async () => {
  const { model, connector, binding, ratio } = fixture();
  model.bindings = Array.from({ length: 8 }, (_, index) => ({ ...binding, id: `binding-${index}`, scope: { kind: 'account', accountId: `account-${index}` } }));
  connector.bindingIds = model.bindings.map(b => b.id);
  model.preferences = [];
  const registry = createQuotaAdapterRegistry();
  let accesses = 0;
  const parser = { id: 'synthetic', version: 1, supportedProfiles: [], validate: () => ({ errors: [] }), async read(ctx: Parameters<NonNullable<ReturnType<typeof getQuotaParser>>['read']>[0]): Promise<QuotaReadResult> {
    assert.equal(ctx.access, undefined); assert.equal(ctx.legacy, undefined);
    await assert.rejects(ctx.request(0), /unsupported/);
    const snapshots: QuotaSnapshot[] = model.bindings.flatMap((b, index) => {
      if (index === 2) return [];
      const base = { ...ratio, bindingId: b.id, scope: b.scope };
      const five = { ...base, id: `${b.id}:5h`, metricId: '5h', kind: 'ratio' as const, denomination: { unit: 'percent' as const }, remainingPercent: 50, usedPercent: 50, resetAt: 2000, window: { id: '5h', label: '5h' } };
      const week = { ...five, id: `${b.id}:7d`, metricId: '7d', remainingPercent: 90, usedPercent: 10, resetAt: 3000, window: { id: '7d', label: '7d' } };
      return index === 0 ? [five] : index === 1 ? [five, week, { ...base, id: `${b.id}:cash`, kind: 'balance' as const, denomination: { unit: 'money' as const, currency: 'CNY' }, remaining: -3 }] : [five, week];
    });
    return { state: 'partial', snapshots, checkedAt: 1000, failures: [{ bindingId: 'binding-2', reason: 'auth-required' }, { bindingId: 'binding-0', metricId: '7d', reason: 'not-reported' }] };
  } };
  const disposeAdapter = registry.registerQuotaAdapter(parser);
  assert.throws(() => registry.registerQuotaAdapter(parser), /quotaAdapterDuplicate/);
  assert.equal(registry.getQuotaParser('synthetic', 2), undefined);
  assert.equal(getQuotaParser('synthetic', 1), undefined);
  connector.parser = { id: 'synthetic', version: 1 };
  connector.query = [{ url: 'https://mock.invalid/read', method: 'GET', allowedOrigins: ['https://mock.invalid'], headers: {} }];
  const service = createQuotaService({ model: () => model, parser: registry.getQuotaParser,
    fetch: async () => { accesses++; throw new Error('must not send'); }, resolveCredential: async () => { accesses++; return undefined; }, now: () => 1000 });
  try {
    const cards = projectQuotaCards(model, await service.read());
    assert.equal(cards.length, 8);
    assert.deepEqual(cards.map(card => card.state), ['partial', 'ready', 'unavailable', 'ready', 'ready', 'ready', 'ready', 'ready']);
    assert.deepEqual(cards[0]!.readings?.failures, [{ metricId: '7d', reason: 'not-reported' }]);
    assert.deepEqual(cards[1]!.readings?.windows.map(w => [w.id, w.percent, w.resetAt]), [['5h', 50, 2000], ['7d', 10, 3000]]);
    assert.deepEqual(cards[1]!.readings?.balances[0]?.unit, { unit: 'money', currency: 'CNY' });
    assert.equal(cards[1]!.readings?.balances[0]?.remaining, -3);
    assert.equal(cards[1]!.readings?.billingKind, 'unknown');
    assert.equal(cards[2]!.readings?.windows.length, 0);
    assert.equal(accesses, 0);
  } finally { service.dispose(); disposeAdapter(); }
  assert.equal(registry.getQuotaParser('synthetic', 1), undefined);
});

test('a read neither starts nor waits for pending work and timestamps the sample, not a failed check', async () => {
  const f = fixture();
  let peekCount = 0, queued = 0, inFlight = true, results = new Map<string, QuotaReadResult>();
  const reader = createQuotaCardsReader({
    cards: now => { peekCount++; return projectQuotaCards(f.model, results, undefined, now); },
    preferences: () => ({ revision: 1, preferences: {} }),
    revision: () => 1, refresh: () => { queued++; }, isRefreshing: () => inFlight, now: () => 1500,
  });
  const first = await reader({}, false, new AbortController().signal);
  assert.equal(peekCount, 1); assert.equal(queued, 0);
  assert.equal(first.refreshing, true);
  assert.equal(first.cards[0]!.checkedAt, undefined);
  assert.equal(first.snapshotUpdatedAt, null);
  assert.equal(first.snapshotStale, true);
  const stale = f.results([{ ...f.ratio, stale: true }]).get(f.connector.id)!;
  results = new Map([[f.connector.id, { ...stale, state: 'partial', checkedAt: 1499, failures: [{ reason: 'network' }] }]]);
  inFlight = false;
  const second = await reader({}, false, new AbortController().signal);
  assert.equal(second.refreshing, false);
  assert.equal(second.cards[0]!.state, 'partial');
  assert.equal(second.cards[0]!.failure, 'network');
  assert.equal(second.snapshotUpdatedAt, 1000);
  assert.equal(second.snapshotStale, true);
});
