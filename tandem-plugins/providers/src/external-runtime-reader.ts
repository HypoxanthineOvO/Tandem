/** Read external receipts only from authorized native parents. */
import { externalReadonlyTask, isExternalTurnEventType } from './external-readonly.js';
import type { VisibilityQuery, VisibilityRevision, VisibilityRevisionReader } from './route-visibility.js';
import type { RuntimeDependencies, RuntimeDescendant } from './agent-runtime.js';
import type { RouteVisibility } from './route-visibility-contract.js';
import { EXTERNAL_TASK_EVENT, externalTaskVisibility, permissionDenied, type ExternalModelReceipt, type ExternalTaskRecord } from './external-runtime.js';
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function safe(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value); }
function target(value: unknown): { model: string; effort?: string } | undefined {
  const data = object(value);
  return safe(data.model) && (data.effort === undefined || safe(data.effort)) ? { model: data.model, ...(data.effort === undefined ? {} : { effort: data.effort as string }) } : undefined;
}
function parse(value: unknown): ExternalTaskRecord | undefined {
  const data = object(value);
  if (![data.childId, data.provider, data.model, data.role, data.name].every(safe) || typeof data.at !== 'number' || !Number.isFinite(data.at)
    || !['running', 'completed', 'error', 'cancelled'].includes(String(data.status))) return undefined;
  const base = target(data); if (!base) return undefined;
  const raw = object(data.modelReceipt); const receipt: ExternalModelReceipt = {};
  if (raw.sandbox === 'not-guaranteed') receipt.sandbox = 'not-guaranteed';
  const denied = permissionDenied(raw.permissionDenied); if (denied) receipt.permissionDenied = denied;
  if (raw.readonly === 'instruction-only') receipt.readonly = 'instruction-only';
  const requested = target(raw.requested), configured = target(raw.configured), actual = target(raw.actual);
  if (requested) receipt.requested = requested;
  if (configured && object(raw.configured).source === 'acp-config-options' && safe(object(raw.configured).confirmedAt)) receipt.configured = { ...configured, source: 'acp-config-options', confirmedAt: object(raw.configured).confirmedAt as string };
  if (actual && safe(object(raw.actual).source) && safe(object(raw.actual).observedAt)) receipt.actual = { ...actual, source: object(raw.actual).source as string, observedAt: object(raw.actual).observedAt as string };
  if (safe(raw.remoteSessionId)) receipt.remoteSessionId = raw.remoteSessionId;
  if (raw.continuation !== undefined && typeof object(raw.continuation).state === 'string') receipt.continuation = { state: object(raw.continuation).state as string };
  if (Array.isArray(raw.evidence)) receipt.evidence = raw.evidence.slice(-8).flatMap(value => {
    const event = object(value);
    if (!['session/new', 'session/resume', 'session/load', 'session/set_config_option', 'config_option_update'].includes(String(event.source)) || !safe(event.observedAt) || !Array.isArray(event.configOptions)) return [];
    return [{ source: event.source as NonNullable<ExternalModelReceipt['evidence']>[number]['source'], observedAt: event.observedAt, configOptions: event.configOptions.slice(0, 8).flatMap(value => { const config = object(value); return safe(config.id) && safe(config.currentValue) ? [{ id: config.id, currentValue: config.currentValue }] : []; }) }];
  });
  return { ...base, childId: data.childId as string, provider: data.provider as string, role: data.role as string, name: data.name as string, at: data.at,
    ...(typeof data.lastActivityAt === 'number' && Number.isFinite(data.lastActivityAt) && data.lastActivityAt >= 0 && data.lastActivityAt <= data.at ? { lastActivityAt: data.lastActivityAt, updateCounts: Object.fromEntries(Object.entries(object(data.updateCounts)).filter(([kind, count]) => safe(kind) && Number.isSafeInteger(count) && (count as number) >= 0)) as Record<string, number> } : {}),
    status: object(data.cleanup).status === 'failed' ? 'error' : data.status as ExternalTaskRecord['status'], ...(object(data.cleanup).status === 'failed' && object(data.cleanup).quiescence === 'unverified' ? { cleanup: { status: 'failed' as const, quiescence: 'unverified' as const } } : {}), ...(Object.keys(receipt).length ? { modelReceipt: receipt } : {}) };
}
/** Each observation is disposed; no external id is passed to the Session store. */
export function externalRuntimeReader(query: VisibilityQuery, processStartedAt = Date.now() - process.uptime() * 1000, revisionOf?: VisibilityRevisionReader): NonNullable<RuntimeDependencies['readExternal']> {
  const cache = new Map<string, { stamp: VisibilityRevision; descendants: RuntimeDescendant[]; sessions: RouteVisibility[] }>();
  return async (parentIds, signal) => {
    const descendants: Awaited<ReturnType<NonNullable<RuntimeDependencies['readExternal']>>>['descendants'] = [];
    const sessions: Awaited<ReturnType<NonNullable<RuntimeDependencies['readExternal']>>>['sessions'] = [];
    const unavailableParents: string[] = [];
    for (const parentId of parentIds) {
      signal?.throwIfAborted();
      let observed;
      let stamp;
      try {
        stamp = await revisionOf?.(parentId, signal);
        signal?.throwIfAborted();
        const cached = cache.get(parentId);
        if (stamp && cached && cached.stamp.source === stamp.source && cached.stamp.revision === stamp.revision) {
          cache.delete(parentId); cache.set(parentId, cached);
          descendants.push(...cached.descendants); sessions.push(...cached.sessions);
          continue;
        }
        observed = await query.observeSession(parentId, { projectionMode: 'none', signal });
      } catch (_error) { signal?.throwIfAborted(); cache.delete(parentId); unavailableParents.push(parentId); continue; }
      const beforeDescendants = descendants.length;
      const beforeSessions = sessions.length;
      try {
        const records = new Map<string, ExternalTaskRecord>();
        const own = observed.events.slice(observed.inheritedEventCount ?? 0);
        for (const event of own) {
          let value: unknown = event.data;
          if (isExternalTurnEventType(event.type)) {
            const data = object(event.data), descriptor = object(data.descriptor), result = object(data.result);
            if (!safe(descriptor.childId)) continue;
            const prior = records.get(descriptor.childId);
            const fresh = data.status === 'running' && data.activity === undefined;
            const { actual: _actual, evidence: _evidence, permissionDenied: _permissionDenied, ...staticReceipt } = object(prior?.modelReceipt);
            const modelReceipt = result.modelReceipt ?? (fresh ? staticReceipt : prior?.modelReceipt);
            value = { ...prior, ...object(descriptor.selection), childId: descriptor.childId, provider: descriptor.provider,
              role: prior?.role ?? 'unknown', name: descriptor.label ?? prior?.name ?? descriptor.childId,
              at: data.at, status: data.status, modelReceipt, cleanup: fresh ? undefined : result.cleanup ?? prior?.cleanup, ...(fresh ? { lastActivityAt: undefined, updateCounts: undefined } : {}), ...object(data.activity) };
          } else if (event.type !== EXTERNAL_TASK_EVENT) continue;
          const record = parse(value); if (record) records.set(record.childId, record);
        }
        for (const record of records.values()) { descendants.push({ kind: 'child', id: record.childId, parentId, depth: 1, label: record.name }); const row = externalTaskVisibility(record, externalReadonlyTask(own, record.childId));
          if (record.status === 'running' && record.at < processStartedAt) { row.status = 'interrupted'; row.external = { ...row.external!, pendingReconciliation: true, detail: '可能已中断，待根会话打开后对账；续聊暂不可用' }; }
          sessions.push(row); }
        if (stamp) {
          cache.delete(parentId);
          cache.set(parentId, { stamp, descendants: descendants.slice(beforeDescendants), sessions: sessions.slice(beforeSessions) });
          while (cache.size > 128) cache.delete(cache.keys().next().value!);
        }
      } finally { observed[Symbol.dispose](); }
    }
    return { descendants, sessions, ...(unavailableParents.length ? { unavailableParents } : {}) };
  };
}
