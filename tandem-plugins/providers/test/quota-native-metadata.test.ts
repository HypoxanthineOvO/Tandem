import assert from 'node:assert/strict';
import test from 'node:test';
import { quotaConfiguration, refreshNativeQuotaBindings } from '../src/quota-configuration.js';
import { compileProviderAccess } from '../src/provider-access.js';

test('native metadata timeout is not a missing credential and never erases a different successful binding', async () => {
  const model = compileProviderAccess({ accounts: [
    { id: 'deepseek', provider: 'deepseek' },
    { id: 'openai-codex', provider: 'openai-codex' },
  ], relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['deepseek', 'openai-codex'] });
  const [healthy, slow] = model.bindings;
  assert.ok(healthy && slow);
  let unblock!: (value: { configured: boolean }) => void;
  const blocked = new Promise<{ configured: boolean }>(resolve => { unblock = resolve; });
  const credentialMetadata = {
    describeRecord: (key: string) => key.endsWith('/deepseek') ? Promise.resolve({ configured: true }) : blocked,
    describe: async () => ({ configured: false }),
  };
  const known = new Map<string, boolean>();
  await refreshNativeQuotaBindings(model, credentialMetadata, new AbortController().signal, (id, configured) => known.set(id, configured), 10);
  assert.deepEqual([...known], [[healthy.id, true]]);
  assert.deepEqual(quotaConfiguration(model, model.sources.find(s => s.id === slow.sourceId)!, slow, known), { configured: false, configuredReason: 'credential-pending' });
  unblock({ configured: true });
  await Promise.resolve();
  assert.deepEqual([...known], [[healthy.id, true]], 'late metadata cannot publish across its timeout');
});
