/** Read-only model-facing runtime inspection, scoped by native descendant catalogs. */
import type { RouteVisibility, RouteVisibilityReply } from './route-visibility-contract.js';
import type { PolicyRouteEvent } from './route-events-contract.js';

export interface RuntimeDescendant { kind: 'child' | 'diagnostic'; id: string; parentId: string; depth: number; label?: string; reason?: string; mode?: 'one-shot' | 'continuable' | 'external' | 'unknown' }
export interface RuntimeDependencies {
  listDescendants(id: string, signal?: AbortSignal): Promise<RuntimeDescendant[]>;
  readHeader?(id: string, signal?: AbortSignal): Promise<{ id: string; origin?: string; parentSession?: string } | undefined>;
  readVisibility(input: { sessionIds: string[] }, signal?: AbortSignal): Promise<RouteVisibilityReply>;
  readExternal?(parentIds: readonly string[], signal?: AbortSignal): Promise<{ descendants: RuntimeDescendant[]; sessions: RouteVisibility[]; unavailableParents?: string[] }>;
  now?: () => number;
}
export const RUNTIME_OUTPUT_LIMIT = 24_000;
interface RuntimeInput { session_ids?: string[]; offset: number; limit: number }
export interface AgentRuntimeRow extends Omit<RouteVisibility, 'history' | 'task' | 'tokenUsage'> {
  parentId?: string; depth: number; label?: string; history?: PolicyRouteEvent[];
  /** Counts only this read's available recorded route changes, not a complete lifetime audit. */
  historyCount?: number; historyTruncated?: boolean; historyWindow?: RouteVisibility['historyWindow'];
  unavailableReason?: 'output-limit';
}
function parseInput(value: unknown): RuntimeInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agent-runtime-invalid-input');
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => !['session_ids', 'offset', 'limit'].includes(key))) throw new Error('agent-runtime-invalid-input');
  const ids = data.session_ids;
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 16
    || ids.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(id)))) throw new Error('agent-runtime-invalid-input');
  const offset = data.offset ?? 0, limit = data.limit ?? 8;
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 16) throw new Error('agent-runtime-invalid-input');
  return { ...(ids === undefined ? {} : { session_ids: [...new Set(ids as string[])] }), offset: offset as number, limit: limit as number };
}
/** Retain failure receipts even if the provider/model spelling stayed unchanged. */
function noteworthy(event: PolicyRouteEvent): boolean {
  return !['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED'].includes(event.reasonCode)
    || event.previous.provider !== event.actual.provider || event.previous.model !== event.actual.model
    || event.previous.reasoningEffort !== event.actual.reasoningEffort;
}
function visibleRow(id: string, value: RouteVisibility | undefined, identity?: RuntimeDescendant): AgentRuntimeRow {
  const lineage = identity ? { parentId: identity.parentId, depth: identity.depth, ...(identity.label ? { label: identity.label.slice(0, 160) } : {}) } : { depth: 0 };
  if (!value || value.unavailable || identity?.kind === 'diagnostic') return { sessionId: id, ...lineage, unavailable: true as const };
  const history = value.history.filter(event => event.sessionId === id && noteworthy(event));
  return {
    sessionId: id, ...lineage,
    ...(value.assigned ? { assigned: value.assigned } : {}),
    ...(value.configured ? { configured: value.configured } : {}),
    ...(value.prepared ? { prepared: value.prepared } : {}),
    ...(value.execution ? { execution: value.execution } : {}),
    ...(value.dispatched ? { dispatched: value.dispatched } : {}),
    ...(value.actual ? { actual: value.actual } : {}),
    ...(value.external ? { external: value.external } : {}),
    ...(value.role ? { role: value.role } : {}),
    ...(value.status ? { status: value.status } : {}),
    ...(value.lastTool ? { lastTool: value.lastTool } : {}),
    ...(value.lastUpdate ? { lastUpdate: value.lastUpdate.slice(0, 280) } : {}),
    ...(value.requestCount === undefined ? {} : { requestCount: value.requestCount }),
    ...(value.step === undefined ? {} : { step: value.step }),
    history: history.slice(-2), historyCount: history.length, historyTruncated: history.length > 2 || value.historyWindow?.omitted === true,
    ...(value.historyWindow ? { historyWindow: value.historyWindow } : {}),
  };
}

async function localDescendant(
  readHeader: NonNullable<RuntimeDependencies['readHeader']>, id: string, caller: string, signal?: AbortSignal,
): Promise<RuntimeDescendant | null | undefined> {
  let header = await readHeader(id, signal);
  if (!header) return undefined;
  const parentId = header.parentSession;
  if (!parentId || header.id !== id) return null;
  const seen = new Set<string>();
  for (let depth = 1; header?.origin === 'subagent' && header.parentSession && !seen.has(header.id); depth++) {
    signal?.throwIfAborted();
    seen.add(header.id);
    const parent: string = header.parentSession;
    if (parent === caller) return { kind: 'child', id, parentId, depth };
    header = await readHeader(parent, signal);
    if (header?.id !== parent) return null;
  }
  return null;
}
export async function inspectAgentRuntime(deps: RuntimeDependencies, callerSessionId: string | undefined, input: unknown, signal?: AbortSignal) {
  if (!callerSessionId) throw new Error('agent-runtime-session-required');
  const args = parseInput(input);
  signal?.throwIfAborted();
  const identities = new Map<string, RuntimeDescendant>();
  const readScope = async <T>(read: () => Promise<T>): Promise<T> => {
    try { return await read(); }
    catch (_error) { signal?.throwIfAborted(); throw new Error('agent-runtime-scope-unavailable'); }
  };
  const requested = args.session_ids?.filter(id => id !== callerSessionId);
  const unresolved = new Set(requested);
  if (requested?.length && deps.readHeader) {
    const readHeader = deps.readHeader;
    const rows = await readScope(() => Promise.all(requested.map(id => localDescendant(readHeader, id, callerSessionId, signal))));
    if (rows.includes(null)) throw new Error('agent-runtime-session-forbidden');
    for (const row of rows) {
      if (!row) continue;
      identities.set(row.id, row);
      unresolved.delete(row.id);
    }
  }
  if (!requested || unresolved.size) {
    const descendants = await readScope(() => deps.listDescendants(callerSessionId, signal));
    for (const row of descendants) if (!identities.has(row.id)) identities.set(row.id, row);
  }
  signal?.throwIfAborted();
  identities.delete(callerSessionId);
  const allowed = new Set([callerSessionId, ...identities.keys()]);
  // The native catalog authorizes external IDs. A receipt alone is never a new tree edge.
  if (args.session_ids?.some(id => !allowed.has(id))) throw new Error('agent-runtime-session-forbidden');
  const ids = args.session_ids ?? [...allowed];
  const selected = ids.slice(args.offset, args.offset + args.limit);
  const selectedExternal = new Map<string, string>();
  for (const id of selected) {
    const row = identities.get(id);
    if (row?.kind !== 'child' || row.mode !== 'external') continue;
    const parent = identities.get(row.parentId);
    if (row.parentId === callerSessionId || parent?.kind === 'child' && parent.mode !== 'external') selectedExternal.set(id, row.parentId);
  }
  const externalParents = [...new Set(selectedExternal.values())];
  let external: Awaited<ReturnType<NonNullable<RuntimeDependencies['readExternal']>>> | undefined;
  if (externalParents.length && deps.readExternal) {
    try { external = await deps.readExternal(externalParents, signal); }
    catch { signal?.throwIfAborted(); external = { descendants: [], sessions: [], unavailableParents: externalParents }; }
  }
  const recordedExternal = new Set(external?.descendants.filter(row => selectedExternal.get(row.id) === row.parentId).map(row => row.id));
  const readable = selected.filter(id => identities.get(id)?.kind !== 'diagnostic' && identities.get(id)?.mode !== 'external');
  let values: RouteVisibility[] = [];
  if (readable.length) {
    try { values = (await deps.readVisibility({ sessionIds: readable }, signal)).sessions; }
    catch { signal?.throwIfAborted(); /* No previous result is retained after a read failure. */ }
  }
  signal?.throwIfAborted();
  const byId = new Map([...values, ...(external?.sessions.filter(row => recordedExternal.has(row.sessionId)) ?? [])].map(row => [row.sessionId, row]));
  const sessions: ReturnType<typeof visibleRow>[] = [];
  let size = 512;
  for (const id of selected) {
    const row = visibleRow(id, byId.get(id), identities.get(id));
    const length = JSON.stringify(row).length;
    if (size + length > RUNTIME_OUTPUT_LIMIT) {
      if (sessions.length > 0) break;
      // Always consume at least one selected row. Otherwise an oversized first
      // record returns its own offset forever and pagination cannot advance.
      const unavailable: AgentRuntimeRow = { sessionId: id, depth: identities.get(id)?.depth ?? 0, unavailable: true, unavailableReason: 'output-limit' };
      sessions.push(unavailable); size += JSON.stringify(unavailable).length + 1;
      continue;
    }
    size += length + 1; sessions.push(row);
  }
  const next = args.offset + sessions.length;
  return { scope: callerSessionId, checkedAt: (deps.now ?? Date.now)(), total: ids.length, offset: args.offset,
    sessions, ...(external?.unavailableParents?.length ? { externalReceiptsUnavailable: external.unavailableParents } : {}), truncated: next < ids.length, ...(next < ids.length ? { nextOffset: next } : {}) };
}
