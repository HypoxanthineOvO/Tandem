import undici from 'undici';
import { createProxy, transportError } from './transport.mjs';

const bindingError = code => Object.assign(new Error(code), { code });
const invalid = () => bindingError('NETWORK_CONFIG_INVALID');
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(value);
function origin(value) {
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== value) throw invalid();
  return url.origin;
}

/** Preserve an observed legacy mode; unknown legacy observations must not be inferred from missing fields. */
export function migrateLegacyNetwork(observed) {
  if (observed?.mode === 'group' && id(observed.groupId)) return { mode: 'group', groupId: observed.groupId };
  if (observed?.mode === 'direct') return { mode: 'direct' };
  return { mode: 'unverified' };
}

/** Translate a simple Provider port edit into the same three config modes as the advanced editor. */
export function providerPortBinding(providerId, port) {
  if (!id(providerId)) throw invalid();
  if (port === undefined || port === null || port === '') return { mode: 'inherit' };
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw invalid();
  return { mode: 'group', groupId: `provider:${providerId}`, proxyPort: port };
}

/** Compile one user-layer revision. Request leases capture this revision through body completion. */
export function createNetworkResolver(config, { fetch = undici.fetch, now = Date.now, onReceipt = () => {} } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw invalid();
  const snapshot = structuredClone(config);
  if (snapshot.gatewayProviders !== undefined && (!Array.isArray(snapshot.gatewayProviders) || snapshot.gatewayProviders.some(value => !id(value)))) throw invalid();
  const groups = new Map();
  for (const [groupId, group] of Object.entries(snapshot.proxyGroups ?? {})) {
    if (!id(groupId) || !Array.isArray(group.members) || !group.members.length || group.members.length > 16
      || !Array.isArray(group.origins) || !group.origins.length || !Number.isSafeInteger(group.connectTimeoutMs)
      || group.connectTimeoutMs < 1000 || group.connectTimeoutMs > 120000
      || group.rotate !== undefined && (!Number.isSafeInteger(group.rotate.cooldownMs) || group.rotate.cooldownMs < 0)) throw invalid();
    const origins = new Set(group.origins.map(origin));
    const members = group.members.map(member => ({ id: member.id, proxyUrl: origin(member.proxyUrl), retryAt: 0, dispatcher: undefined }));
    if (members.some(member => !id(member.id)) || new Set(members.map(member => member.id)).size !== members.length
      || new Set(members.map(member => member.proxyUrl)).size !== members.length) throw invalid();
    groups.set(groupId, { origins, members, connectTimeoutMs: group.connectTimeoutMs, rotate: group.rotate === undefined ? undefined : { cooldownMs: group.rotate.cooldownMs } });
  }
  const providerNetwork = new Map(Object.entries(snapshot.providerNetwork ?? {}));
  const modelNetwork = new Map(Object.entries(snapshot.modelNetwork ?? {}));
  const accountNetwork = new Map(Object.entries(snapshot.accountNetwork ?? {}));
  const global = snapshot.globalNetwork;
  const validBinding = spec => {
    if (!spec || !['inherit', 'direct', 'group', 'unverified'].includes(spec.mode)
      || spec.mode === 'group' && !groups.has(spec.groupId)
      || spec.mode !== 'group' && spec.groupId !== undefined
      || spec.proxyPort !== undefined && (spec.mode !== 'group' || !Number.isSafeInteger(spec.proxyPort)
        || groups.get(spec.groupId)?.members.length !== 1 || Number(new URL(groups.get(spec.groupId).members[0].proxyUrl).port || (groups.get(spec.groupId).members[0].proxyUrl.startsWith('https:') ? 443 : 80)) !== spec.proxyPort)) throw invalid();
  };
  for (const bindings of [providerNetwork, modelNetwork, accountNetwork]) for (const [key, spec] of bindings) {
    if (!id(key)) throw invalid();
    validBinding(spec);
  }
  if (global !== undefined) validBinding(global);
  for (const account of accountNetwork.values()) if (account.mode !== 'direct' && account.mode !== 'group') throw invalid();
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) throw invalid();

  const direct = new undici.Agent();
  let retired = false;
  const connections = () => [direct, ...Array.from(groups.values()).flatMap(group => group.members.flatMap(member => member.dispatcher ? [member.dispatcher] : []))];
  let closing, beginClosing;
  let inFlight = 0;
  const dto = spec => ({ mode: spec.mode, ...(spec.groupId ? { groupId: spec.groupId } : {}), ...(spec.proxyPort ? { proxyPort: spec.proxyPort } : {}) });
  function describe(providerId, implementationId) {
    const model = modelNetwork.get(implementationId);
    const provider = providerNetwork.get(providerId);
    const configured = model && model.mode !== 'inherit' ? model : provider ?? { mode: 'inherit' };
    const value = configured.mode !== 'inherit' ? configured : global ?? { mode: 'inherit' };
    const { proxyPort: _port, ...effective } = dto(value);
    return { configuredNetwork: configured.mode === 'unverified' ? { mode: 'inherit' } : dto(configured), effectiveNetwork: { ...effective, ...(configured.mode === 'inherit' ? { inheritedFrom: 'global' } : {}) } };
  }
  function resolve(intent, onDispatch) {
    if (retired) throw bindingError('NETWORK_REVISION_RETIRED');
    if (!id(intent.providerId) || !['login', 'refresh', 'inference', 'quota', 'catalog'].includes(intent.purpose)) throw invalid();
    const target = origin(intent.origin);
    const { effectiveNetwork: configured } = describe(intent.providerId, intent.implementationId);
    if (intent.networkProfileRef && (intent.purpose !== 'quota' || !groups.has(intent.networkProfileRef))) throw invalid();
    if (configured.mode === 'unverified') throw bindingError('NETWORK_LEGACY_UNVERIFIED');
    const settings = intent.networkProfileRef ? { mode: 'group', groupId: intent.networkProfileRef } : configured;
    // An unconfigured global retains the pre-existing default for accounts that have no binding.
    const route = settings.mode === 'inherit' ? { mode: 'default' } : settings;
    const account = accountNetwork.get(intent.accountId);
    if (intent.accountId && (!account || account.mode !== route.mode || account.groupId !== route.groupId)) throw bindingError('NETWORK_ACCOUNT_MISMATCH');
    if (intent.browserOAuth && route.mode !== 'default') throw bindingError('NETWORK_BROWSER_BINDING_UNVERIFIED');
    const group = route.mode === 'group' ? groups.get(route.groupId) : undefined;
    if (group && !group.origins.has(target)) throw bindingError('NETWORK_ORIGIN_NOT_ALLOWED');
    const receipt = { revision: snapshot.revision, purpose: intent.purpose, mode: route.mode,
      ...(route.groupId ? { groupId: route.groupId } : {}), ...(intent.gateway ? { downstream: 'unverified' } : {}) };
    return { effectiveNetwork: settings, async fetch(input, init = {}, retry = {}) {
      if (retired) throw bindingError('NETWORK_REVISION_RETIRED');
      inFlight++;
      try { return await fetchInRevision(input, init, retry); }
      finally { if (--inFlight === 0) beginClosing?.(); }
    } };
    async function fetchInRevision(input, init, retry) {
      const request = input instanceof globalThis.Request
        ? new undici.Request(input.url, { method: input.method, headers: input.headers, body: input.body, signal: input.signal, duplex: 'half', ...init, redirect: init.redirect ?? 'follow' })
        : new undici.Request(input, { ...init, redirect: init.redirect ?? 'follow' });
      if (new URL(request.url).origin !== target) throw bindingError('NETWORK_ORIGIN_NOT_ALLOWED');
      request.signal.throwIfAborted();
      const mayRotate = !!group?.rotate && retry.safeToReplay === true && ['GET', 'HEAD'].includes(request.method)
        && Number.isSafeInteger(retry.maxAdditionalAttempts) && retry.maxAdditionalAttempts > 0;
      const members = group ? group.members.filter(member => now() >= member.retryAt) : [undefined];
      if (!members.length) throw bindingError('NETWORK_GROUP_COOLDOWN');
      for (const [index, member] of members.entries()) {
        const dispatcher = member ? member.dispatcher ??= createProxy({ proxyUrl: member.proxyUrl, connectTimeoutMs: group.connectTimeoutMs })
          : route.mode === 'direct' ? direct : undici.getGlobalDispatcher();
        const scoped = new class extends undici.Dispatcher {
          dispatch(options, handler) {
            if (retired) throw bindingError('NETWORK_REVISION_RETIRED');
            request.signal.throwIfAborted();
            // Do not forward custom credential headers to another origin on a redirect.
            if (String(options.origin) !== target) throw bindingError('NETWORK_ORIGIN_NOT_ALLOWED');
            onDispatch?.();
            return dispatcher.dispatch(options, handler);
          }
        }();
        let response;
        try { response = await fetch(request, { dispatcher: scoped }); }
        catch (cause) {
          request.signal.throwIfAborted();
          const error = transportError(cause);
          const connectFailure = ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_PRX_CONN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error.code);
          if (!member || !connectFailure || !mayRotate || retired || index + 1 >= members.length || index >= retry.maxAdditionalAttempts) throw error;
          member.retryAt = now() + group.rotate.cooldownMs;
          continue;
        }
        onReceipt({ ...receipt, ...(member ? { memberId: member.id } : {}), evidence: 'response-headers' });
        return response;
      }
      throw bindingError('NETWORK_GROUP_UNAVAILABLE');
    }
  }
  return {
    describe, resolve,
    requiresBinding(providerId, implementationId, accountId) {
      return accountNetwork.has(accountId) || describe(providerId, implementationId).effectiveNetwork.mode !== 'inherit';
    },
    hasBoundAuth(providerId) {
      if (describe(providerId).effectiveNetwork.mode !== 'inherit') return true;
      return [...modelNetwork].some(([key, spec]) => key.startsWith(`${providerId}/`) && spec.mode !== 'inherit');
    },
    listProxyGroups() {
      return [...groups].map(([groupId, group]) => ({ groupId, memberIds: group.members.map(member => member.id), connectTimeoutMs: group.connectTimeoutMs, ...(group.rotate ? { rotate: { cooldownMs: group.rotate.cooldownMs } } : {}) }));
    },
    close() {
      retired = true;
      return closing ??= new Promise((resolve, reject) => {
        beginClosing = () => { beginClosing = undefined; Promise.all(connections().map(dispatcher => dispatcher.close())).then(resolve, reject); };
        if (inFlight === 0) beginClosing();
      });
    },
  };
}
