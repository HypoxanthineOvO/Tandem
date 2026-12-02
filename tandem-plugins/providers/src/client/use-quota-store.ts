import { useMemo, useSyncExternalStore } from 'react';
import { getQuotaStore, type QuotaRpc } from './quota-store.js';
const subscribeInactive = () => () => {};
export function useQuotaStore(rpc: QuotaRpc, active = true) {
  const store = useMemo(() => getQuotaStore(rpc), [rpc]);
  return { store, ...useSyncExternalStore(active ? store.subscribe : subscribeInactive, store.getSnapshot, store.getSnapshot) };
}
