/** CPA route syntax has one owner; account membership comes only from configuration. */
/** The CPA Claude inference pool; the dedicated Max path is an independent adapter. */
export function isCpaClaudePool(provider: string | undefined): boolean {
  return provider === 'anthropic' || provider === 'cpa-claude';
}

export type CpaAccount = `cpa${number}` | `cpa-${string}`;
export const CPA_ACCOUNT_PATTERN = /^cpa(?:[1-9]\d{0,123}|-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,122})$/;
export function isCpaAccount(value: unknown): value is CpaAccount {
  return typeof value === 'string' && CPA_ACCOUNT_PATTERN.test(value);
}
export function cpaModelAccount(model: string): CpaAccount | undefined {
  const split = model.indexOf('/');
  const account = split < 0 ? undefined : model.slice(0, split);
  return isCpaAccount(account) ? account : undefined;
}
export function cpaBaseModel(model: string): string {
  const account = cpaModelAccount(model);
  return account ? model.slice(account.length + 1) : model;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function inventoryRows(accounts: unknown, providerAccess?: unknown) {
  const bindings = record(providerAccess) && providerAccess.version === 1 && Array.isArray(providerAccess.bindings)
    ? providerAccess.bindings.filter(record).filter(row => Object.hasOwn(row, 'routeAccount') || Object.hasOwn(row, 'pairing')) : [];
  const connectors = record(providerAccess) && Array.isArray(providerAccess.connectors) ? providerAccess.connectors : undefined;
  const cpaBindings = connectors ? bindings.filter(row => connectors.some(connector => record(connector) && connector.id === row.connectorId
    && record(connector.parser) && ['cpa', 'legacy-cpa-file'].includes(String(connector.parser.id)))) : bindings;
  if (cpaBindings.length) return { source: 'providerAccess' as const, rows: cpaBindings };
  // A providerAccess declaration for unrelated providers is not an instruction to disable existing CPA routes.
  const rows = Array.isArray(accounts) ? accounts.filter(record).filter(row => Object.hasOwn(row, 'routeAccount') || (row.provider ?? row.id) === 'claude-cpa') : [];
  return { source: rows.length ? 'accounts' as const : 'none' as const, rows };
}
export function configuredCpaAccounts(accounts: unknown, providerAccess?: unknown): CpaAccount[] {
  return [...new Set(inventoryRows(accounts, providerAccess).rows.map(row => row.routeAccount).filter(isCpaAccount))];
}
export interface CpaInventoryPreflight {
  ready: boolean;
  status: 'ready' | 'not-configured' | 'pending' | 'invalid';
  source: 'providerAccess' | 'accounts' | 'none';
  inventoryCount: number;
  declarationCount: number;
  missingBindingRefs: string[];
  invalidBindingRefs: string[];
  duplicateBindingRefs: string[];
}
/** Export only configured opaque identities and optional priorities; no credential or proxy fields. */
export function exportCpaInventory(accounts: unknown, providerAccess?: unknown) {
  const { rows } = inventoryRows(accounts, providerAccess);
  const seen = new Set<CpaAccount>();
  return { version: 1, accounts: rows.flatMap(row => {
    if (!isCpaAccount(row.routeAccount) || row.pairing === 'pending' || seen.has(row.routeAccount)) return [];
    seen.add(row.routeAccount);
    const id = typeof row.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(row.id) ? row.id : row.routeAccount;
    const priority = row.poolPriority ?? row.pool_priority;
    return [{ id, routeAccount: row.routeAccount, ...(typeof priority === 'number' && Number.isFinite(priority) ? { poolPriority: priority } : {}) }];
  }) };
}
/** Pure pre-switch inference gate. Never returns credentials, endpoints, paths or unknown configuration fields. */
export function preflightCpaInventory(accounts: unknown, providerAccess?: unknown): CpaInventoryPreflight {
  const { source, rows } = inventoryRows(accounts, providerAccess);
  const missingBindingRefs: string[] = [], invalidBindingRefs: string[] = [], duplicateBindingRefs: string[] = [];
  const seen = new Set<CpaAccount>();
  rows.forEach((row, index) => {
    const ref = typeof row.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(row.id) ? row.id : `${source}:${index + 1}`;
    if (row.routeAccount === undefined || row.routeAccount === '') missingBindingRefs.push(ref);
    else if (!isCpaAccount(row.routeAccount) || row.pairing === 'pending') invalidBindingRefs.push(ref);
    else if (seen.has(row.routeAccount)) duplicateBindingRefs.push(ref);
    else seen.add(row.routeAccount);
  });
  const inventoryCount = configuredCpaAccounts(accounts, providerAccess).length;
  const status = invalidBindingRefs.length || duplicateBindingRefs.length ? 'invalid' : missingBindingRefs.length ? 'pending' : inventoryCount ? 'ready' : 'not-configured';
  return { ready: status === 'ready', status, source, inventoryCount, declarationCount: rows.length, missingBindingRefs, invalidBindingRefs, duplicateBindingRefs };
}
