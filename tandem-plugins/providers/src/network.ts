import { ProxyAgent, fetch as undiciFetch } from 'undici';

const PROVIDER_HOSTS = new Set(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com', 'chatgpt.com', 'api.anthropic.com', 'api.devin.ai', 'server.codeium.com', 'server.self-serve.windsurf.com', 'api.kimi.com', 'api.kimi.ai', 'open.bigmodel.cn', 'api.z.ai', 'api.deepseek.com', 'api.minimax.cn', 'api.minimax.io']);
const PROXY_HOSTS = new Set(['chatgpt.com', 'api.anthropic.com', 'api.devin.ai', 'server.codeium.com', 'server.self-serve.windsurf.com', 'api.kimi.ai', 'api.z.ai', 'api.minimax.io']);

/** Provider requests never follow credential-bearing redirects. */
export function providerFetch(proxyUrl?: string, claudeProxyUrl?: string, antigravityProxyUrl?: string): { fetch: typeof fetch; fetchRelay(origin: string): typeof fetch; close: () => Promise<void> } {
  const validateProxy = (value?: string) => {
    if (!value) return undefined;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Account proxy must be an HTTP(S) origin without credentials.');
    return value;
  };
  // Validate both before allocating connections so rejected overrides leave no resources.
  const origins = [validateProxy(proxyUrl), validateProxy(claudeProxyUrl), validateProxy(antigravityProxyUrl)];
  const proxy = origins[0] ? new ProxyAgent(origins[0]) : undefined;
  const claudeProxy = origins[1] ? new ProxyAgent(origins[1]) : undefined;
  const antigravityProxy = origins[2] ? new ProxyAgent(origins[2]) : undefined;
  const googleProxy = antigravityProxy ?? claudeProxy;
  const send = (url: URL, options: RequestInit, dispatcher?: ProxyAgent) => {
    const init: RequestInit & { dispatcher?: ProxyAgent } = { ...options, redirect: 'error', dispatcher };
    if (!dispatcher) return fetch(url.href, init);
    return undiciFetch(url.href, init as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
  };
  const urlOf = (input: RequestInfo | URL) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  return {
    fetchRelay: origin => async (input, options = {}) => {
      const url = urlOf(input);
      if (url.origin !== origin || url.username || url.password) throw new Error('Relay quota destination is not allowed.');
      return send(url, options, url.protocol === 'https:' ? proxy : undefined);
    },
    fetch: async (input, options = {}) => {
      const url = urlOf(input);
      if (url.protocol !== 'https:' || !PROVIDER_HOSTS.has(url.hostname) || url.port || url.username || url.password) throw new Error('Provider destination is not allowed.');
      const isGoogle = url.hostname === 'cloudcode-pa.googleapis.com' || url.hostname === 'daily-cloudcode-pa.googleapis.com';
      if (isGoogle && !googleProxy) throw new Error('Antigravity requires the dedicated proxy.');
      const routedProxy = isGoogle ? googleProxy : url.hostname === 'api.anthropic.com' && claudeProxy ? claudeProxy : PROXY_HOSTS.has(url.hostname) ? proxy : undefined;
      return send(url, options, routedProxy);
    },
    close: async () => { await Promise.all([proxy?.close(), claudeProxy?.close(), antigravityProxy?.close()]); },
  };
}
