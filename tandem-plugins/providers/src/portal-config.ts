/** Public navigation settings; no deployment-specific defaults or credential fields. */
export interface PortalConfig { visibleOrigins: string[]; returnUrl: string; label?: string }
export interface PortalUi { portal?: PortalConfig }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const sensitiveParameters = new Set(['key', 'apikey', 'auth', 'authorization', 'bearer', 'password', 'passwd', 'pwd', 'credential', 'credentials', 'clientsecret', 'secret', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'sessiontoken', 'jwt']);
function publicUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value !== value.trim() || /[\u0000-\u0020\u007f\\]/.test(value)) return undefined;
  // Check the raw authority as URL normalization removes empty userinfo (https://@host).
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.hostname.includes('*') || url.username || url.password) return undefined;
    for (const key of url.searchParams.keys()) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (sensitiveParameters.has(normalized) || normalized.endsWith('token') || normalized.endsWith('secret')) return undefined;
    }
    return url;
  } catch { return undefined; }
}
/** Whitelist the public portal fields. Invalid or absent settings leave the entry hidden.
 * @param value Effective profile ui settings, not the whole plugin config.
 * @returns Only validated public navigation fields.
 */
export function projectPortalUi(value: unknown): PortalUi {
  if (!record(value) || !record(value.portal)) return {};
  const { visibleOrigins, returnUrl, label } = value.portal;
  if (!Array.isArray(visibleOrigins) || !visibleOrigins.length || !visibleOrigins.every(item => typeof item === 'string')) return {};
  const origins: string[] = [];
  for (const item of visibleOrigins) {
    const url = publicUrl(item);
    if (!url || url.href !== `${url.origin}/`) return {};
    origins.push(url.origin);
  }
  const destination = publicUrl(returnUrl);
  if (!destination || label !== undefined && (typeof label !== 'string' || !label.trim() || /[\u0000-\u001f\u007f]/.test(label))) return {};
  return { portal: { visibleOrigins: [...new Set(origins)], returnUrl: destination.href, ...(typeof label === 'string' ? { label: label.trim() } : {}) } };
}
/** Match a configured complete origin; hostnames, ports and suffixes are never inferred.
 * @param value Public ui settings from clientConfig.
 * @param currentOrigin Current browser origin.
 * @returns Validated portal navigation when enabled for this origin.
 */
export function portalForOrigin(value: unknown, currentOrigin: string): PortalConfig | undefined {
  const portal = projectPortalUi(value).portal;
  return portal?.visibleOrigins.includes(currentOrigin) ? portal : undefined;
}
