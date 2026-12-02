import assert from 'node:assert/strict';
import test from 'node:test';
import { compileProviderAccess } from '../src/provider-access.js';
import { createQuotaService } from '../src/quota-service.js';
import { getQuotaParser } from '../src/quota-parsers/index.js';
import { saveTypedQuota } from '../src/quota-rpc-guard.js';

test('official legacy CPA quota reads keep the existing per-account proxy owner rather than the global fetch', async () => {
  const model = compileProviderAccess({ accounts: [{ id: 'explicit-account', provider: 'claude-cpa', credentialFile: '/synthetic/not-opened', routeAccount: 'cpa37' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['anthropic'] });
  const connector = model.connectors[0]!, binding = model.bindings[0]!;
  let routedCalls = 0, ownerSelections = 0;
  const service = createQuotaService({ model: () => model, parser: getQuotaParser,
    fetch: async () => { throw new Error('Global network must not replace the explicit account owner proxy'); },
    access: async () => ({ token: 'synthetic-only', source: 'cpa' }), resolveCredential: async () => undefined,
    ownerFetch: async (current, selected, signal) => {
      assert.equal(current.id, connector.id); assert.equal(selected.id, binding.id); assert.equal(signal.aborted, false); ownerSelections++;
      return async (_url, init) => { routedCalls++; assert.equal(init?.redirect, 'error'); return Response.json({ five_hour: { utilization: 12, resets_at: new Date(Date.now() + 3600_000).toISOString() } }); };
    } });
  const result = (await service.read()).get(connector.id)!;
  assert.equal(result.state, 'ready'); assert.equal(result.snapshots[0]!.kind, 'ratio');
  assert.equal(ownerSelections, 1); assert.equal(routedCalls, 1); service.dispose();
});
for (const endpoint of ['saveQuotaPreferences', 'saveQuotaBinding'] as const) test(`legacy reader rejects ${endpoint} without invoking a v1 writer`, async () => {
  let writes = 0;
  const writer = { savePreferences: async () => { writes++; return { saved: true }; }, saveBinding: async () => { writes++; return { saved: true }; } };
  await assert.rejects(saveTypedQuota(writer, 'legacy', endpoint, {}), /quotaCardsUnavailable/);
  assert.equal(writes, 0);
  assert.deepEqual(await saveTypedQuota(writer, 'v1', endpoint, {}), { saved: true }); assert.equal(writes, 1);
});
