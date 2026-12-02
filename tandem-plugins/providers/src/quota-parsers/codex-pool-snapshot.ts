import type { QuotaConnector, QuotaParser } from '../quota-types.js';
import { base, bindings, fail, failure, finish, instant, object, percent, result, validateIdentity } from './common.js';

const id = 'codex-pool-snapshot';
const windows = [
  { key: '5h', metric: 'codex.5h', label: 'fiveHour', durationMs: 5 * 3600_000 },
  { key: 'weekly', metric: 'codex.weekly', label: 'weekly', durationMs: 7 * 24 * 3600_000 },
] as const;

function validate(connector: QuotaConnector) {
  const errors = validateIdentity(connector, id, [], true);
  if (connector.query.length || connector.managementCredentialRef) {
    errors.push('Codex pool snapshots do not use gateway queries or credentials');
  }
  return { errors };
}

export const codexPoolSnapshotParser: QuotaParser = {
  id, version: 1, supportedProfiles: [], validate,
  async read(ctx) {
    const output = result(ctx);
    const selected = bindings(ctx);
    if (validate(ctx.connector).errors.length) { fail(output, 'schema-mismatch'); return finish(output); }
    if (!selected.length) { fail(output, 'account-unmatched'); return finish(output); }
    if (!ctx.codexPoolSnapshot) { fail(output, 'not-configured'); return finish(output); }
    let accounts: Record<string, unknown>;
    try {
      const snapshot = object(await ctx.codexPoolSnapshot());
      accounts = object(snapshot.accounts);
      if (accounts !== snapshot.accounts) { fail(output, 'schema-mismatch'); return finish(output); }
    } catch (error) { fail(output, failure(error)); return finish(output); }

    const seen = new Set<string>();
    for (const binding of selected) {
      const ref = binding.externalAccountRef;
      if (binding.scope.kind !== 'account' || binding.pairing === 'pending' || !ref || seen.has(ref)) {
        fail(output, 'account-unmatched', binding);
        continue;
      }
      seen.add(ref);
      const account = object(Object.hasOwn(accounts, ref) ? accounts[ref] : undefined);
      const updatedAt = instant(account.checked_at, 's');
      if (updatedAt === undefined || updatedAt > ctx.now || ctx.now - updatedAt >= ctx.connector.refresh.maxStaleMs) {
        fail(output, 'not-reported', binding);
        continue;
      }
      const reported = object(account.windows);
      const before = output.snapshots.length;
      for (const { key, metric, label, durationMs } of windows) {
        if (!Object.hasOwn(reported, key)) continue;
        const window = object(reported[key]);
        const remaining = percent(window.remaining_percent);
        const resetAt = instant(window.reset_at, 's');
        if (remaining === undefined || resetAt === undefined || resetAt <= updatedAt) {
          fail(output, 'schema-mismatch', binding, metric);
          continue;
        }
        if (resetAt <= ctx.now) continue;
        const value = base(ctx, binding, metric, ctx.now, { id: metric, label, startAt: resetAt - durationMs, endAt: resetAt }, false, updatedAt);
        output.snapshots.push({ ...value, kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: remaining, usedPercent: 100 - remaining });
      }
      if (output.snapshots.length === before && !output.failures.some(item => item.bindingId === binding.id)) {
        fail(output, 'not-reported', binding);
      }
    }
    return finish(output);
  },
};
