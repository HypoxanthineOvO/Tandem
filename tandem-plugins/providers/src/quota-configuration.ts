import { credentialKey, credentialRef, isCredentialKeySegment, type CredentialRef } from '@deepseek-ai/dsh-credentials';
import { API_ENV } from './accounts.js';
import { keyFor } from './auth.js';
import { boundedQuotaRead } from './quota-refresh-loop.js';
import type { ProviderAccessModel, ProviderSource, QuotaBinding, QuotaConfiguration } from './quota-types.js';

interface CredentialMetadata {
  describeRecord(key: ReturnType<typeof credentialKey>): Promise<{ configured: boolean }>;
  describe(ref: CredentialRef): Promise<{ configured: boolean }>;
}

type OwnerCheck = { record: ReturnType<typeof credentialKey>; fallback?: string } | { reference: string };
/** Missing entries identify metadata probes that have not produced a definitive answer. */
export type NativeQuotaBindings = ReadonlyMap<string, boolean>;

function directConfiguration(model: ProviderAccessModel, source: ProviderSource, binding: QuotaBinding): QuotaConfiguration | undefined {
  if (!source.enabled) return { configured: false, configuredReason: 'source-disabled' };
  const connector = model.connectors.find(item => item.id === binding.connectorId && item.enabled);
  if (!connector) return { configured: false, configuredReason: 'connector-disabled' };
  if (binding.pairing === 'pending') return { configured: false, configuredReason: 'pairing-pending' };
  if (connector.parser.id === 'codex-pool-snapshot') return binding.externalAccountRef ? { configured: true } : { configured: false, configuredReason: 'pairing-pending' };
  if (source.inference.some(connection => binding.connectionIds.includes(connection.connectionId) && (
    !!connection.credentialRef || connection.authOwner === 'external-gateway' &&
    (binding.pairing === 'paired' || !!binding.externalAccountRef || !!binding.routeAccount)
  ))) return { configured: true };
  return undefined;
}

function metadataChecks(model: ProviderAccessModel, source: ProviderSource, binding: QuotaBinding): OwnerCheck[] {
  const checks: OwnerCheck[] = [];
  const accountId = 'accountId' in binding.scope ? binding.scope.accountId : undefined;
  for (const connection of source.inference) {
    if (!binding.connectionIds.includes(connection.connectionId) || connection.authOwner !== 'native' && connection.authOwner !== 'credentials') continue;
    if (connection.nativeAuthRef) {
      const [scope, id, ...rest] = connection.nativeAuthRef.split('/');
      if (!rest.length && scope && id && isCredentialKeySegment(scope) && isCredentialKeySegment(id)) checks.push({ record: credentialKey(scope, id) });
      else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(connection.nativeAuthRef)) checks.push({ reference: connection.nativeAuthRef });
      continue;
    }
    // The default record cannot establish an independent account on a shared connection.
    const ownsNative = accountId === connection.provider || model.origin === 'configured' && accountId !== undefined &&
      model.bindings.every(other => other.sourceId !== source.id || !other.connectionIds.includes(connection.connectionId) ||
        !('accountId' in other.scope) || other.scope.accountId === undefined || other.scope.accountId === accountId);
    if ((!ownsNative && accountId !== undefined) || !isCredentialKeySegment(connection.provider)) continue;
    checks.push({ record: keyFor(connection.provider), fallback: API_ENV[connection.provider] });
  }
  return checks;
}

/** Classify configuration without mistaking a pending metadata probe for an absent credential. */
export function quotaConfiguration(model: ProviderAccessModel, source: ProviderSource, binding: QuotaBinding, nativeBindings?: NativeQuotaBindings): QuotaConfiguration {
  const direct = directConfiguration(model, source, binding);
  if (direct) return direct;
  const native = nativeBindings?.get(binding.id);
  if (native === true) return { configured: true };
  return { configured: false, configuredReason: native === undefined && metadataChecks(model, source, binding).length ? 'credential-pending' : 'no-credential' };
}

/** Publish positive/negative metadata per binding; any confirmed owner beats other unresolved checks. */
export async function refreshNativeQuotaBindings(model: ProviderAccessModel, credentials: CredentialMetadata, owner: AbortSignal,
  publish: (id: string, configured: boolean) => void, timeoutMs = 5_000): Promise<void> {
  const recordChecks = new Map<string, Promise<boolean | undefined>>(), refs = new Map<string, Promise<boolean | undefined>>();
  function read<K extends string>(key: K, cache: Map<string, Promise<boolean | undefined>>, describe: (key: K) => Promise<{ configured: boolean }>) {
    let work = cache.get(key);
    if (!work) {
      work = boundedQuotaRead(() => describe(key), timeoutMs, owner).then(info => info.configured, () => undefined);
      cache.set(key, work);
    }
    return work;
  }
  const named = (name: string) => read(name, refs, ref => credentials.describe(credentialRef(ref)));
  await Promise.all(model.bindings.map(async binding => {
    const source = model.sources.find(item => item.id === binding.sourceId);
    if (!source || directConfiguration(model, source, binding)) return;
    const checks = metadataChecks(model, source, binding);
    if (!checks.length) return;
    let present = false, unknown = false;
    await Promise.all(checks.map(async check => {
      const value = await (async () => {
        if ('reference' in check) return named(check.reference);
        const record = await read(check.record, recordChecks, key => credentials.describeRecord(key));
        if (record === true || !check.fallback || owner.aborted) return record;
        const fallback = await named(check.fallback);
        return fallback === true ? true : record === undefined || fallback === undefined ? undefined : false;
      })();
      if (value === true && !present && !owner.aborted) { present = true; publish(binding.id, true); }
      unknown ||= value === undefined;
    }));
    if (!owner.aborted && !present && !unknown) publish(binding.id, false);
  }));
}
