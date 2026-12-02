import Schema from '@deepseek-ai/schemastery';
import { createNetworkResolver, providerPortBinding } from './network-resolver.mjs';
import { parseConfig } from './transport.mjs';

const ns = 'hypo-network-transport';
/** Profile-layer configuration. Do not include proxy credentials in endpoint URLs. */
export const Config = Schema.object({
  proxyUrl: Schema.string().default('').role('secret'),
  hosts: Schema.array(Schema.string()),
  connectTimeoutMs: Schema.number().min(1000).max(120000),
  network: Schema.any().role('secret').volatile(),
});

/** @param config loader Config, with optional volatile network settings.
 * @returns one configured network profile revision, if present.
 */
export function profileNetwork(config) {
  return typeof config.network?.get === 'function' ? config.network.get() : config.network;
}

/** Validate the complete candidate under the native Settings CAS lock before it is persisted. */
export function validateNetworkEdit({ current, next, expectedRevision }) {
  if (!Number.isSafeInteger(expectedRevision)) throw Object.assign(new Error('SETTINGS_CONFLICT'), { code: 'SETTINGS_CONFLICT' });
  parseConfig({ proxyUrl: next.proxyUrl, hosts: next.hosts, connectTimeoutMs: next.connectTimeoutMs });
  if (current.network && !next.network) throw Object.assign(new Error('NETWORK_CONFIG_INVALID'), { code: 'NETWORK_CONFIG_INVALID' });
  if (next.network === undefined) return;
  if (!next.network || typeof next.network !== 'object' || Array.isArray(next.network)
    || current.network && JSON.stringify(next.network) !== JSON.stringify(current.network) && next.network.revision <= current.network.revision) {
    throw Object.assign(new Error('NETWORK_CONFIG_INVALID'), { code: 'NETWORK_CONFIG_INVALID' });
  }
  for (const key of ['providerNetwork', 'modelNetwork']) {
    for (const [id, binding] of Object.entries(next.network[key] ?? {})) {
      if (binding?.mode === 'unverified' && current.network?.[key]?.[id]?.mode !== 'unverified') throw Object.assign(new Error('NETWORK_CONFIG_INVALID'), { code: 'NETWORK_CONFIG_INVALID' });
    }
  }
  if (next.network.globalNetwork?.mode === 'unverified' && current.network?.globalNetwork?.mode !== 'unverified') throw Object.assign(new Error('NETWORK_CONFIG_INVALID'), { code: 'NETWORK_CONFIG_INVALID' });
  const checked = createNetworkResolver(next.network);
  void checked.close();
}

/** @param settings native Settings owner.
 * @param current currently active network profile.
 * @returns profile-only CAS writer for the simple and advanced editors.
 */
export function networkSettings(settings, current) {
  const revision = () => settings.describe({ namespaces: [ns], redactSecrets: true }).find(row => row.ns === ns)?.revision;
  async function save(expectedRevision, value) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== revision()) throw Object.assign(new Error('SETTINGS_CONFLICT'), { code: 'SETTINGS_CONFLICT' });
    const checked = createNetworkResolver(value);
    await checked.close();
    await settings.mutate(ns, [{ op: 'set', path: ['network'], value }], expectedRevision);
    return { revision: revision() };
  }
  return { readRevision: revision, save,
    async saveProviderPort({ expectedRevision, providerId, proxyPort, origins, connectTimeoutMs }) {
      const previous = current();
      // Port edits must not guess the legacy owner or silently remove its route.
      if (!previous) throw Object.assign(new Error('NETWORK_LEGACY_UNVERIFIED'), { code: 'NETWORK_LEGACY_UNVERIFIED' });
      const value = structuredClone(previous), binding = providerPortBinding(providerId, proxyPort);
      value.revision++;
      value.providerNetwork = { ...value.providerNetwork, [providerId]: binding };
      if (binding.mode === 'group') {
        value.proxyGroups = { ...value.proxyGroups, [binding.groupId]: { origins, connectTimeoutMs, members: [{ id: 'primary', proxyUrl: new URL(`http://127.0.0.1:${proxyPort}`).origin }] } };
      }
      return save(expectedRevision, value);
    },
  };
}
