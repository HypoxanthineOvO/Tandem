/** Account bindings, RPC requests and quota preferences share this identity vocabulary. */
export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
}
