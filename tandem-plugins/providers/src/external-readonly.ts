/** Task facts from an authorized direct parent's own log, never provider configuration. */
/** Both historical event encodings are read from the same authorized parent session. */
export function isExternalTurnEventType(type: string): boolean {
  return type === 'subagent/external-turn' || type === 'plugin:subagent/external-turn';
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function descriptor(value: unknown): Record<string, unknown> | undefined {
  const d = object(value);
  if (![d.childId, d.provider, d.cwd].every(v => typeof v === 'string' && v.length > 0)
    || ['label', 'instructions'].some(k => d[k] !== undefined && typeof d[k] !== 'string')
    || d.readonlyTask !== undefined && typeof d.readonlyTask !== 'boolean'
    || d.remoteSessionId !== undefined && (typeof d.remoteSessionId !== 'string' || d.remoteSessionId.length === 0)) return undefined;
  if (d.selection !== undefined) {
    const s = object(d.selection);
    if (typeof s.model !== 'string' || s.effort !== undefined && typeof s.effort !== 'string') return undefined;
  }
  if (d.continuation !== undefined && (!d.continuation || typeof d.continuation !== 'object' || Array.isArray(d.continuation)
    || object(d.continuation).state !== undefined && typeof object(d.continuation).state !== 'string')) return undefined;
  return d;
}
/** Same semantics as core subagent/src/external-continuation.ts externalReadonlyTask.
 * The core helper is not a package export and consumes complete SessionEvents.
 * @param events Authorized direct parent's own events, excluding inherited history.
 * @param childId External child whose task facts are requested.
 * @returns Descriptor fact, explicit policy fact, known historical role, or undefined.
 */
export function externalReadonlyTask(events: readonly { type: string; data?: unknown }[], childId: string): boolean | undefined {
  let explicit: boolean | undefined, historical: boolean | undefined, role: boolean | undefined;
  for (const event of events) {
    const data = object(event.data);
    if (isExternalTurnEventType(event.type)) {
      const d = descriptor(data.descriptor);
      if (!d || d.childId !== childId) continue;
      if (typeof d.readonlyTask === 'boolean') explicit = d.readonlyTask;
      const state = object(d.continuation).state;
      if (typeof state === 'string') {
        let policy: unknown;
        try { policy = JSON.parse(state); }
        catch (_error) { continue; /* Opaque provider state has no ACP task fact. */ }
        if (typeof object(policy).readonlyTask === 'boolean') historical = object(policy).readonlyTask as boolean;
      }
    } else if (event.type === 'plugin:vsp/external-task' && data.childId === childId
      && typeof data.role === 'string' && ['executor-light', 'executor', 'mentor', 'reviewer', 'consultant', 'writer', 'frontend', 'media', 'computer'].includes(data.role)) {
      role = data.role === 'reviewer' || data.role === 'consultant';
    }
  }
  return explicit ?? historical ?? role;
}
