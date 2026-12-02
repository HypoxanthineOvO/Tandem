import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const MAX_FILE_BYTES = 64 * 1024;
export interface CpaAccess { token: string; expires?: number; source: 'cpa'; proxyUrl?: string; projectId?: string; userAgent?: string }
export type CpaAccessErrorCode = 'cpaInvalidPath' | 'cpaUnavailable' | 'cpaNotRegular' | 'cpaTooLarge' | 'cpaInvalidCredential' | 'cpaDisabled' | 'cpaExpired';

export class CpaAccessError extends Error {
  constructor(readonly code: CpaAccessErrorCode) {
    super({
      cpaInvalidPath: 'Choose an absolute path to one CPA credential file.',
      cpaUnavailable: 'The configured CPA credential file could not be read.',
      cpaNotRegular: 'The CPA credential must be a regular file without symbolic links.',
      cpaTooLarge: 'The CPA credential file exceeds the allowed size.',
      cpaInvalidCredential: 'The configured file is not a valid Claude CPA credential.',
      cpaDisabled: 'This Claude account is disabled in CPA.',
      cpaExpired: 'The Claude credential has expired. CPA must refresh it before usage can be read.',
    }[code]);
    this.name = 'CpaAccessError';
  }
}

/** Read one explicitly selected CPA account; CPA alone owns refresh and persistence. */
export async function readCpaAccess(path: string, provider: 'claude' | 'antigravity' = 'claude'): Promise<CpaAccess> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new CpaAccessError('cpaInvalidPath');
  try {
    const filename = resolve(path);
    if ((await realpath(filename)) !== filename) throw new CpaAccessError('cpaNotRegular');
    const before = await lstat(filename);
    if (!before.isFile() || before.isSymbolicLink()) throw new CpaAccessError('cpaNotRegular');
    if (before.size > MAX_FILE_BYTES) throw new CpaAccessError('cpaTooLarge');
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new CpaAccessError('cpaNotRegular');
      if (stat.size > MAX_FILE_BYTES) throw new CpaAccessError('cpaTooLarge');
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await file.read(buffer, used, buffer.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > MAX_FILE_BYTES) throw new CpaAccessError('cpaTooLarge');
      let value: unknown;
      try { value = JSON.parse(buffer.subarray(0, used).toString('utf8')); }
      catch { throw new CpaAccessError('cpaInvalidCredential'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CpaAccessError('cpaInvalidCredential');
      const document = value as Record<string, unknown>;
      if (document.type !== provider || typeof document.access_token !== 'string' || !document.access_token
          || document.access_token.trim() !== document.access_token || /[\r\n\0]/.test(document.access_token)) {
        throw new CpaAccessError('cpaInvalidCredential');
      }
      if (document.disabled === true) throw new CpaAccessError('cpaDisabled');
      let expires: number | undefined;
      if (document.expired !== undefined) {
        if (typeof document.expired !== 'string' || !Number.isFinite(Date.parse(document.expired))) throw new CpaAccessError('cpaInvalidCredential');
        expires = Date.parse(document.expired);
        if (expires <= Date.now()) throw new CpaAccessError('cpaExpired');
      }
      let proxyUrl: string | undefined;
      if (document.proxy_url !== undefined) {
        if (typeof document.proxy_url !== 'string' || !document.proxy_url) throw new CpaAccessError('cpaInvalidCredential');
        const proxy = new URL(document.proxy_url);
        if (!['http:', 'https:'].includes(proxy.protocol) || proxy.username || proxy.password || proxy.pathname !== '/' || proxy.search || proxy.hash) throw new CpaAccessError('cpaInvalidCredential');
        proxyUrl = document.proxy_url;
      }
      return { ...(proxyUrl ? { proxyUrl } : {}), ...(provider === 'antigravity' && typeof document.user_agent === 'string' ? { userAgent: document.user_agent } : {}), token: document.access_token, expires, source: 'cpa', ...(provider === 'antigravity' && typeof document.project_id === 'string' ? { projectId: document.project_id } : {}) };
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof CpaAccessError) throw error;
    throw new CpaAccessError('cpaUnavailable');
  }
}
