import { quotaConfiguration, type NativeQuotaBindings } from './quota-configuration.js';
import type { ProviderAccessModel, QuotaAccountReadings, QuotaCardView } from './quota-types.js';

/** Join committed account inventory with cached quota by exact source, binding and scope. */
export function sourceAccountStatus(sourceId: string, access: ProviderAccessModel, cards: readonly QuotaCardView[], nativeBindings?: NativeQuotaBindings) {
  const source = access.sources.find(item => item.id === sourceId);
  if (!source) return { ok: false, code: 'STATUS_SOURCE_UNKNOWN' } as const;
  const bindings = access.bindings.filter(binding => binding.sourceId === source.id);
  const instanceId = source.inference.length === 1 ? source.inference[0]!.connectionId : undefined;
  const accounts = source.accounts.map(account => {
    const scoped = bindings.filter(binding => binding.scope.kind !== 'group' && binding.scope.accountId === account.id);
    const owned = scoped.filter(binding => binding.pairing !== 'pending');
    const configuration = scoped.map(binding => quotaConfiguration(access, source, binding, nativeBindings));
    const inventoryState = configuration.some(row => row.configured) ? 'configured' :
      configuration.some(row => row.configuredReason === 'credential-pending') ? 'credential-pending' :
      configuration.some(row => row.configuredReason === 'pairing-pending') ? 'pairing-pending' : 'missing-credential';
    const readings = cards.flatMap(card => {
      const reading = card.readings;
      return reading && reading.scope !== 'group' && reading.accountId === account.id && owned.some(binding => binding.id === card.bindingId && binding.scope.kind === reading.scope) ? [reading] : [];
    });
    return { sourceId, ...(instanceId ? { instanceId } : {}), accountId: account.id, label: account.name || account.id,
      membership: 'unknown' as const, inventoryState, quotaBindingIds: owned.map(binding => binding.id), readings };
  });
  const unscopedReadings: QuotaAccountReadings[] = cards.flatMap(card => {
    const reading = card.readings;
    return reading && bindings.some(binding => binding.id === card.bindingId && binding.scope.kind === 'group') && reading.scope === 'group' ? [reading] : [];
  });
  const observed = accounts.filter(account => account.readings.some(reading => reading.windows.length || reading.balances.length || reading.failures.length)).length;
  return { ok: true, sourceId, ...(instanceId ? { instanceId } : {}), accounts, unscopedReadings,
    coverage: observed === 0 ? 'unknown' : observed === accounts.length ? 'complete' : 'partial',
    pinCapability: 'none' as const, accountSelection: { mode: 'auto' as const } };
}
