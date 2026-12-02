/** Fixed-account OpenAI transport with a configured connection deadline. */
import undici from 'undici';
import { createProxy, hasTransportCause, matches, parseConfig, transportError } from './transport.mjs';
import { createNetworkResolver } from './network-resolver.mjs';
import { networkSettings, profileNetwork, validateNetworkEdit } from './settings.mjs';
export { Config } from './settings.mjs';
export const name = 'hypo-network-transport';

/** Own one dispatcher and fetch wrapper; delegated transports retain their owner. */
export function apply(ctx, input) {
  const legacy = parseConfig({ proxyUrl: input.proxyUrl, hosts: input.hosts, connectTimeoutMs: input.connectTimeoutMs });
  let source, resolver, writer, invalid;
  function refresh() {
    const next = profileNetwork(input);
    if (next === source) return;
    const previous = resolver;
    try {
      resolver = next === undefined ? undefined : createNetworkResolver(next, { onReceipt: receipt => { ctx.emit('provider-network/receipt', receipt); } });
      invalid = undefined;
      source = next;
      void previous?.close().catch(error => ctx.logger.warn('Unable to drain previous provider network generation', error?.code));
    } catch (error) {
      if (!previous) invalid = error;
      ctx.logger.warn('Rejected provider network generation', error?.code ?? 'NETWORK_CONFIG_INVALID');
    }
  }
  if (ctx.reflect) {
    refresh();
    const owner = {
      describe(providerId, implementationId) {
        if (invalid) throw invalid;
        return resolver?.describe(providerId, implementationId) ?? { configuredNetwork: { mode: 'inherit' }, effectiveNetwork: { mode: 'inherit', inheritedFrom: 'global' } };
      },
      ownsLegacyOrigin: origin => !!legacy && matches(origin, legacy.hosts),
      resolveRequest({ providerId, implementationId, origin, credentialOwner, purpose, networkProfileRef, relatedImplementationIds }, onDispatch) {
        if (invalid) throw invalid;
        if (resolver && !networkProfileRef && relatedImplementationIds?.length) {
          const current = resolver.describe(providerId, implementationId).effectiveNetwork;
          for (const related of relatedImplementationIds) {
            const effective = resolver.describe(providerId, related).effectiveNetwork;
            if (effective.mode !== current.mode || effective.groupId !== current.groupId) {
              throw Object.assign(new Error('Network binding differs across the selected implementations.'), { code: 'NETWORK_ACCOUNT_MISMATCH' });
            }
          }
        }
        if (!networkProfileRef && !resolver?.requiresBinding(providerId, implementationId, credentialOwner)) return undefined;
        if (!resolver) throw Object.assign(new Error('Network binding is unavailable.'), { code: 'NETWORK_CONFIG_INVALID' });
        if (!credentialOwner) throw Object.assign(new Error('Credential owner is not bound to the selected network.'), { code: 'NETWORK_ACCOUNT_MISMATCH' });
        const lease = resolver.resolve({ providerId, implementationId, origin, accountId: credentialOwner, purpose,
          networkProfileRef, gateway: source.gatewayProviders?.includes(providerId) }, onDispatch);
        return (input, init) => lease.fetch(input, { ...init, redirect: 'error' });
      },
      inference({ providerId, wireModelId, origin, credentialOwner }, onDispatch) {
        return owner.resolveRequest({ providerId, implementationId: `${providerId}/${wireModelId}`, origin,
          credentialOwner, purpose: 'inference' }, onDispatch);
      },
      catalog({ providerId, endpoint, credentialOwner, modelIds }) {
        const denied = () => Object.assign(new Error('Catalog network binding refused.'), { code: 'NETWORK_ORIGIN_NOT_ALLOWED' });
        if (invalid || !resolver) throw denied();
        const expected = new URL(endpoint);
        const { effectiveNetwork } = resolver.describe(providerId);
        for (const modelId of modelIds) {
          const actual = resolver.describe(providerId, `${providerId}/${modelId}`).effectiveNetwork;
          if (actual.mode !== effectiveNetwork.mode || actual.groupId !== effectiveNetwork.groupId) throw denied();
        }
        const lease = resolver.resolve({ providerId, origin: expected.origin, purpose: 'catalog',
          ...(resolver.requiresBinding(providerId, undefined, credentialOwner) ? { accountId: credentialOwner } : {}) });
        return (input, init = {}) => {
          if (String(input) !== expected.href || init.method !== 'GET' || init.body != null) throw denied();
          return lease.fetch(expected, { ...init, method: 'GET', redirect: 'manual' });
        };
      },
      assertLegacyEgress(providerId, credentialOwners) {
        if (invalid) throw invalid;
        if (resolver?.hasBoundAuth(providerId) || credentialOwners.some(id => resolver?.requiresBinding(providerId, undefined, id))) {
          throw Object.assign(new Error('The selected network is unsupported by this credential path.'), { code: 'NETWORK_TRANSPORT_UNSUPPORTED' });
        }
      },
      assertOAuth(providerId) {
        if (invalid) throw invalid;
        if (!resolver?.hasBoundAuth(providerId)) return;
        throw Object.assign(new Error('Cannot confirm that OAuth login and refresh use the selected network.'), { code: 'NETWORK_AUTH_UNSUPPORTED' });
      },
      settings() {
        return writer;
      },
      listProxyGroups() { return resolver?.listProxyGroups() ?? []; },
    };
    ctx.effect(() => ctx.reflect.provide('providerNetworkTransport', owner), 'Provider scoped network transport');
    ctx.on('loader/volatile-update', refresh);
    ctx.effect(() => () => resolver?.close(), 'Drain grouped provider connections');
    ctx.inject(['settings'], scope => {
      writer = networkSettings(scope.settings, () => source);
      const projectRead = () => {
        if (invalid) return { state: 'unavailable', failure: 'NETWORK_CONFIG_INVALID', providerNetwork: {}, proxyGroups: [] };
        const ids = new Set([...Object.keys(source?.providerNetwork ?? {}), ...(ctx.get('llm')?.listProviders().map(provider => provider.id) ?? [])]);
        return { state: 'ready', ...(source ? { networkRevision: source.revision } : {}), providerNetwork: Object.fromEntries([...ids].map(id => [id, owner.describe(id)])), proxyGroups: owner.listProxyGroups() };
      };
      scope.effect(() => scope.settings.configure({ auto: false, validateEdit: validateNetworkEdit }, ctx.fiber), 'Provider network Settings');
      scope.effect(() => scope.settings.registerReadProjection(projectRead, ctx.fiber), 'Provider network public Settings read');
      scope.effect(() => () => { writer = undefined; }, 'Detach provider network Settings');
    });
  }
  if (!legacy) return;
  ctx.effect(() => {
    const previous = undici.getGlobalDispatcher();
    const previousFetch = globalThis.fetch;
    const proxy = createProxy(legacy);
    let disposed = false;
    const proxyFailures = new WeakSet();
    const markFailure = error => {
      if (error && typeof error === 'object') proxyFailures.add(error);
    };
    class RoutedDispatcher extends undici.Dispatcher {
      dispatch(options, handler) {
        if (disposed || !matches(options.origin, legacy.hosts)) return previous.dispatch(options, handler);
        // Fetch may dispatch more than once. Attribute only errors emitted by the selected transport.
        const trackedHandler = new Proxy(handler, {
          get(target, key) {
            const method = Reflect.get(target, key);
            if (typeof method !== 'function') return method;
            if (key === 'onError') return error => { markFailure(error); return method.call(target, error); };
            if (key === 'onResponseError') return (controller, error) => {
              markFailure(error);
              return method.call(target, controller, error);
            };
            return method.bind(target);
          },
        });
        return proxy.dispatch(options, trackedHandler);
      }
    }
    const dispatcher = new RoutedDispatcher();
    const routedFetch = async (input, init) => {
      if (disposed) return previousFetch(input, init);
      try { return await previousFetch(input, init); }
      catch (error) {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (signal?.aborted || !hasTransportCause(error, proxyFailures)) throw error;
        throw transportError(error);
      }
    };
    undici.setGlobalDispatcher(dispatcher);
    globalThis.fetch = routedFetch;
    return async () => {
      disposed = true;
      if (globalThis.fetch === routedFetch) globalThis.fetch = previousFetch;
      if (undici.getGlobalDispatcher() === dispatcher) undici.setGlobalDispatcher(previous);
      await proxy.close();
    };
  }, 'Fixed OpenAI account transport');
}
