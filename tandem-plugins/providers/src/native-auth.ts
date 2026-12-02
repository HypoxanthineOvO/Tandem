import { createModels, ModelsError } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import type { Credential, CredentialStore, OAuthCredential } from '@earendil-works/pi-ai';
import { credentialKey, type CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials';

export type NativeAccountProvider = 'openai-codex' | 'anthropic';
export interface NativeAccess { token: string; expires?: number; source: 'oauth' }
export type NativeAccessErrorCode = 'oauthMissing' | 'oauthInvalid' | 'oauthRefreshFailed' | 'credentialStoreFailed' | 'NETWORK_TRANSPORT_UNSUPPORTED';

export class NativeAccessError extends Error {
  constructor(readonly code: NativeAccessErrorCode) {
    super({
      oauthMissing: 'This provider has no stored subscription login.',
      oauthInvalid: 'The stored subscription login is invalid.',
      oauthRefreshFailed: 'The subscription login could not be refreshed. Retry or sign in again.',
      credentialStoreFailed: 'The subscription credential store could not be read or updated.',
      NETWORK_TRANSPORT_UNSUPPORTED: 'The selected network cannot be applied to this operation.',
    }[code]);
    this.name = 'NativeAccessError';
  }
}

function grant(record: CredentialRecord | undefined): OAuthCredential {
  if (!record || record.kind !== 'grant') throw new NativeAccessError('oauthMissing');
  const value = record.payload as Partial<OAuthCredential> | null;
  if (!value || value.type !== 'oauth' || typeof value.access !== 'string' || !value.access
      || typeof value.refresh !== 'string' || !value.refresh || typeof value.expires !== 'number'
      || !Number.isFinite(value.expires)) throw new NativeAccessError('oauthInvalid');
  return structuredClone(value) as OAuthCredential;
}

function jsonImage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : jsonImage(item));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, jsonImage(item)]));
  }
  return value;
}

function waitForCaller<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(new DOMException('Account request cancelled.', 'AbortError'));
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    operation.then(value => {
      signal.removeEventListener('abort', cancel);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', cancel);
      reject(error);
    });
  });
}

/** Resolve only this machine's stored OAuth account, sharing the native DSH record lock. */
export async function resolveNativeAccess(credentials: CredentialProvider, provider: NativeAccountProvider, signal?: AbortSignal, admit: () => void = () => {}): Promise<NativeAccess> {
  if (signal?.aborted) throw new DOMException('Account request cancelled.', 'AbortError');
  if (provider !== 'openai-codex' && provider !== 'anthropic') throw new NativeAccessError('oauthInvalid');
  admit();
  const key = credentialKey('llm-pi-ai', provider);
  const operation = (async () => {
    let access: NativeAccess | undefined;
    let resolutionFailure: unknown;
    try {
      await credentials.modifyRecord(key, async current => {
        if (signal?.aborted) throw new DOMException('Account request cancelled.', 'AbortError');
        admit();
        let candidate = grant(current);
        let changed = false;
        const checkProvider = (id: string) => {
          if (id !== provider) throw new NativeAccessError('oauthInvalid');
        };
        // DSH owns the outer cross-process lock. The inner pi-ai store operates
        // on that locked snapshot, so refresh cannot recursively acquire it.
        const store: CredentialStore = {
          read: async id => { checkProvider(id); return candidate; },
          list: async () => [{ providerId: provider, type: 'oauth' }],
          modify: async (id, mutate) => {
            checkProvider(id);
            admit();
            const next: Credential | undefined = await mutate(candidate);
            if (next !== undefined) {
              candidate = grant({ kind: 'grant', payload: next });
              changed = true;
            }
            return candidate;
          },
          delete: async () => { throw new NativeAccessError('oauthInvalid'); },
        };
        const models = createModels({ credentials: store, authContext: { env: async () => undefined, fileExists: async () => false } });
        models.setProvider(provider === 'openai-codex' ? openaiCodexProvider() : anthropicProvider());
        // Once refresh starts, its rotated credential must be committed even if
        // the browser disconnects. pi-ai bounds that network request to 15 s.
        try {
          admit();
          const resolved = await models.getAuth(provider);
          if (resolved?.source !== 'OAuth' || resolved.auth.apiKey !== candidate.access || candidate.expires <= Date.now()) {
            throw new NativeAccessError('oauthInvalid');
          }
          access = { token: candidate.access, expires: candidate.expires, source: 'oauth' };
        } catch (error) {
          if (!changed) throw error;
          // A completed refresh may have rotated its refresh token even when
          // the returned access token cannot serve this particular request.
          resolutionFailure = error;
        }
        return changed ? { kind: 'grant', payload: jsonImage(candidate) } : undefined;
      });
      if (resolutionFailure) throw resolutionFailure;
      if (!access) throw new NativeAccessError('oauthInvalid');
      return access;
    } catch (error) {
      if (error instanceof NativeAccessError || error instanceof DOMException && error.name === 'AbortError') throw error;
      if (error instanceof ModelsError && error.code === 'oauth') throw new NativeAccessError('oauthRefreshFailed');
      throw new NativeAccessError('credentialStoreFailed');
    }
  })();
  return waitForCaller(operation, signal);
}
