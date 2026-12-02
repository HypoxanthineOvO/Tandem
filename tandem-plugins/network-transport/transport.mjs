import undici from 'undici';

/** Keep Undici's proxy/TLS handling under one deadline per tunnel, not per HTTP request. */
export function createProxy({ proxyUrl, connectTimeoutMs }) {
  const pending = new WeakMap();
  class TunnelPool extends undici.Pool {
    async connect(options) {
      const result = await super.connect(options);
      const attempt = pending.get(options.signal);
      if (attempt) attempt.socket = result.socket;
      else if (options.signal?.aborted) result.socket.destroy();
      return result;
    }
  }
  return new undici.ProxyAgent({
    uri: proxyUrl,
    connectTimeout: connectTimeoutMs,
    clientFactory: (origin, options) => new TunnelPool(origin, options),
    factory(origin, options) {
      if (new URL(origin).protocol !== 'https:') return new undici.Pool(origin, options);
      return new undici.Pool(origin, {
        ...options,
        connect(target, callback) {
          const controller = new AbortController();
          const attempt = {};
          pending.set(controller.signal, attempt);
          const finish = (error, socket) => {
            if (!pending.delete(controller.signal)) {
              socket?.destroy();
              return;
            }
            clearTimeout(timer);
            callback(error, socket);
          };
          const timer = setTimeout(() => {
            const error = new undici.errors.ConnectTimeoutError(`Proxy tunnel connect timeout (timeout: ${connectTimeoutMs}ms)`);
            controller.abort(error);
            attempt.socket?.destroy();
            finish(error);
          }, connectTimeoutMs);
          timer.unref();
          options.connect({ ...target, signal: controller.signal }, finish);
        },
      });
    },
  });
}

/** Fixed-origin proxy configuration and credential-free transport errors. */
export function parseConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Network transport config must be an object');
  if (Object.keys(value).some(key => !['proxyUrl', 'hosts', 'connectTimeoutMs'].includes(key))) throw new Error('Unknown network transport setting');
  if (value.proxyUrl === undefined || value.proxyUrl === '') return undefined;
  const proxy = new URL(value.proxyUrl);
  if (!['http:', 'https:'].includes(proxy.protocol) || proxy.username || proxy.password || proxy.pathname !== '/' || proxy.search || proxy.hash) throw new Error('Proxy must be an HTTP(S) origin without credentials');
  if (!Array.isArray(value.hosts) || !value.hosts.length || value.hosts.some(host => typeof host !== 'string' || host !== host.toLowerCase() || !/^[a-z0-9.-]+$/.test(host) || new URL('https://' + host).hostname !== host)) throw new Error('Exact lowercase destination hosts are required');
  if (!Number.isSafeInteger(value.connectTimeoutMs) || value.connectTimeoutMs < 1000 || value.connectTimeoutMs > 120000) throw new Error('connectTimeoutMs must be an integer between 1000 and 120000');
  return { proxyUrl: proxy.origin, hosts: [...value.hosts], connectTimeoutMs: value.connectTimeoutMs };
}

/** Match only HTTP(S) destination hostnames, independently of provider identity. */
export function matches(input, hosts) {
  try { const url = new URL(input instanceof Request ? input.url : String(input)); return ['http:', 'https:'].includes(url.protocol) && hosts.includes(url.hostname); }
  catch (error) { return false; } // Invalid request inputs remain fetch's responsibility.
}

/** Check whether the selected dispatcher emitted a cause of a Fetch rejection. */
export function hasTransportCause(error, failures) {
  const visited = new Set();
  for (let cause = error; cause && typeof cause === 'object' && !visited.has(cause); cause = cause.cause) {
    if (failures.has(cause)) return true;
    visited.add(cause);
  }
  return false;
}

/** Preserve a network cause code without exposing headers, URLs or socket payloads. */
export function transportError(error) {
  if (error?.name === 'AbortError' || ['UND_ERR_ABORTED', 'ERR_ABORTED', 'ABORT_ERR'].includes(error?.code)) return error;
  let current = error; const visited = new Set();
  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    if (typeof current.code === 'string' && /^(?:UND_ERR_[A-Z_]+|E[A-Z0-9_]+)$/.test(current.code)) {
      const result = new Error(`Network request failed (${current.code})`, { cause: error });
      result.code = current.code;
      return result;
    }
    current = current.cause;
  }
  return error;
}
