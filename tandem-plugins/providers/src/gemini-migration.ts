/** Exact, operator-supplied migrations for native routes retained in older allowlists. */
type Route = { provider: string; model: string };
export interface RouteMigration { from: Route; to: Route; preserveEffort?: boolean }
const same = (left: Route, right: Route) => left.provider === right.provider && left.model === right.model;

export function migratedRoute<T extends Route>(route: T, migrations: readonly RouteMigration[] = []): T {
  const match = migrations.find(item => same(item.from, route));
  if (!match) return route;
  const target = { ...route, ...match.to };
  if (!match.preserveEffort) delete (target as T & { reasoningEffort?: string }).reasoningEffort;
  return target;
}

/** Native validation still checks the original durable allowlist. */
export function nativeMigrationDispatch<T extends Route>(route: T, allowed: readonly Route[] | undefined, migrations: readonly RouteMigration[] = []): T | Route {
  if (!allowed || allowed.some(item => same(item, route))) return route;
  const original = migrations.find(item => same(item.to, route) && allowed.some(entry => same(entry, item.from)))?.from;
  return original ? { ...original } : route;
}
