import type { ProviderNetworkTransport } from '@deepseek-ai/dsh-llm/types';
import type { ProviderAccessModel } from './quota-types.js';
import type { QuotaServiceOptions } from './quota-service.js';

/** Transport only for QuerySpec operations already authorized by quota-service.
 * It is separate from the fixed official-provider network and never follows redirects. */
export const quotaQueryFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || init.redirect !== 'error') {
    throw new Error('Quota query transport requires an authorized HTTP(S) destination and disabled redirects.');
  }
  return globalThis.fetch(input, { ...init, redirect: 'error' });
};

/** Resolve only from the current authorized connector and its exact provider owner. */
export function providerQuotaQueryFetch(
  readModel: () => ProviderAccessModel,
  network: () => ProviderNetworkTransport | undefined,
): NonNullable<QuotaServiceOptions['queryFetch']> {
  return (connector, query, url) => {
    const access = readModel();
    const source = access.sources.find(item => item.id === connector.sourceId && item.enabled);
    const current = access.connectors.find(item => item.id === connector.id && item.enabled);
    const refuse = () => Object.assign(new Error('Quota network binding refused.'), { reason: 'forbidden' as const });
    if (!source || !current || JSON.stringify(current) !== JSON.stringify(connector)) throw refuse();
    const bindings = access.bindings.filter(binding => binding.connectorId === connector.id);
    const connections = source.inference.filter(connection => bindings.some(binding => binding.connectionIds.includes(connection.connectionId)));
    const providerIds = [...new Set((connections.length ? connections : source.inference).map(connection => connection.provider))];
    const refs = [...new Set(Object.values(query.headers).flatMap(header => 'credentialRef' in header ? [header.credentialRef] : []))];
    const otherRefs = [...new Set([connector.managementCredentialRef, ...connector.query.flatMap(spec =>
      Object.values(spec.headers).flatMap(header => 'credentialRef' in header ? [header.credentialRef] : []))].filter(Boolean))];
    const credentialOwner = refs.length === 1 ? refs[0] : refs.length === 0 && otherRefs.length === 1 ? otherRefs[0] : undefined;
    const owner = network();
    const groups = [...new Set(connections.flatMap(connection => connection.networkProfileRef ? [connection.networkProfileRef] : []))];
    if (groups.length > 1 && !query.networkProfileRef) throw refuse();
    const networkProfileRef = query.networkProfileRef ?? groups[0];
    if (networkProfileRef && (!owner?.resolveRequest || !providerIds.length)) throw refuse();
    try {
      const selected = providerIds.map(providerId => owner?.resolveRequest?.({ providerId,
        implementationId: `${providerId}/quota:${connector.id}`, purpose: 'quota', origin: url.origin,
        relatedImplementationIds: connections.filter(connection => connection.provider === providerId)
          .flatMap(connection => connection.modelIds.map(model => `${providerId}/${model}`)),
        ...(credentialOwner === undefined ? {} : { credentialOwner }),
        ...(networkProfileRef === undefined ? {} : { networkProfileRef }),
      })).filter(value => value !== undefined);
      if (selected.length && providerIds.length !== 1) throw refuse();
      const request = selected[0] ?? quotaQueryFetch;
      return (input, init) => {
        const live = readModel();
        if (!live.sources.some(item => item.id === source.id && item.enabled && JSON.stringify(item) === JSON.stringify(source))
          || !live.connectors.some(item => item.id === current.id && JSON.stringify(item) === JSON.stringify(current))) throw refuse();
        return request(input, init);
      };
    } catch { throw refuse(); }
  };
}
