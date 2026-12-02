import { DISPATCH_RECEIPT, type DispatchReceipt } from './dispatch-receipts.js';
/** Read exact native request metadata; never infer an actual route from a configured default. */
import { parseRouteEvent, routeTarget, ROUTE_EVENT_TYPE } from './route-events-contract.js';
import type { RouteTarget } from './route-events-contract.js';
import type { RouteVisibility, RouteVisibilityReply } from './route-visibility-contract.js';
import { normalizeExpertRole, roleFromExpertLabel, ROLE_INFO } from './role-identity.js';
import { summarizeOwnUsage } from './route-visibility-usage.js';
import { parsePolicySettings, POLICY_SETTINGS_EVENT } from './policy-session.js';

interface ObservedEvent { type: string; time?: number; data?: unknown }
interface Observation {
  cursor: unknown;
  inheritedEventCount?: number;
  source?: string;
  revision?: unknown;
  header: unknown;
  events: readonly ObservedEvent[];
  projections?: { values: unknown };
  [Symbol.dispose](): void;
}
export interface VisibilityQuery {
  observeSession(id: string, options: { projectionMode?: 'all' | 'none'; projectionKeys?: readonly 'modelSelection'[]; signal?: AbortSignal }): Promise<Observation>;
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function route(value: unknown): RouteTarget | undefined {
  const data = object(value);
  if (typeof data.provider !== 'string' || typeof data.model !== 'string' || !data.provider || !data.model
      || data.provider.length > 128 || data.model.length > 256 || /[\r\n\0]/.test(data.provider + data.model)) return undefined;
  return routeTarget({ provider: data.provider, model: data.model,
    ...(typeof data.reasoningEffort === 'string' && data.reasoningEffort.length <= 64 && !/[\r\n\0]/.test(data.reasoningEffort) ? { reasoningEffort: data.reasoningEffort } : {}) });
}
function parseDispatchReceipt(data: Record<string, unknown>, sessionId: string): DispatchReceipt | undefined {
  const id = (value: unknown, max = 128) => typeof value === 'string' && value.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value) ? value : undefined;
  const logicalRequestId = id(data.logicalRequestId, 320), attemptId = id(data.attemptId);
  const target = route(data.route);
  const phase = data.phase;
  if (data.version !== 1 || !logicalRequestId || !attemptId || !target || typeof data.at !== 'number' || !Number.isSafeInteger(data.at) || data.at < 0 || typeof data.dispatched !== 'boolean'
      || phase !== 'planned' && phase !== 'queued' && phase !== 'admitted' && phase !== 'dispatch' && phase !== 'firstOutput' && phase !== 'terminal') return undefined;
  const evidence = data.evidence === 'transport' || data.evidence === 'response' ? data.evidence : undefined;
  const dispatched = data.dispatched && evidence !== undefined && ['dispatch', 'firstOutput', 'terminal'].includes(phase);
  const identity = ({ provider, model, reasoningEffort }: RouteTarget) => ({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) });
  const actual = dispatched ? route(data.actual) : undefined;
  const outcome = data.outcome, requestedAccountId = id(data.requestedAccountId), selectedAccountId = id(data.selectedAccountId);
  const actualAccountId = dispatched ? id(data.actualAccountId) : undefined;
  return { version: 1, sessionId, logicalRequestId, attemptId, phase, route: identity(target), at: data.at, dispatched,
    ...(dispatched ? { evidence } : {}), ...(actual ? { actual: identity(actual) } : {}),
    ...(requestedAccountId ? { requestedAccountId } : {}), ...(selectedAccountId ? { selectedAccountId } : {}), ...(actualAccountId ? { actualAccountId } : {}),
    ...(phase === 'terminal' && (outcome === 'success' || outcome === 'error' || outcome === 'cancelled' || outcome === 'unknown') ? { outcome } : {}),
  };
}
function snippet(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.replace(/\b(?:sk-|eyJ)[A-Za-z0-9_.-]{12,}/g, '[已隐藏]')
    .replace(/(Bearer\s+)\S+/gi, '$1[已隐藏]').replace(/\s+/g, ' ').trim().slice(0, 280);
}
function text(value: unknown): string | undefined {
  const message = object(value);
  const content = message.content;
  if (typeof content === 'string') return snippet(content);
  if (!Array.isArray(content)) return undefined;
  return snippet(content.filter(part => object(part).type === 'text').map(part => object(part).text).filter(part => typeof part === 'string').join(' '));
}
/** Native independent spawn selections precede the child's first own descriptor.
 * The preset projection and creation header alone can both describe inherited
 * parent composition. A later selection can belong to a historical fork, so
 * neither may relabel the original delegation here.
 */
function delegatedRole(events: readonly ObservedEvent[]): RouteVisibility['role'] {
  let selected: string | undefined;
  for (const event of events) {
    if (event.type === 'subagent/descriptor') {
      const labeled = roleFromExpertLabel(object(event.data).label);
      if (labeled) return { id: labeled, label: ROLE_INFO[labeled].label, source: 'delegation' };
      const role = normalizeExpertRole(selected);
      return selected === undefined ? undefined : { id: role ?? selected, label: role ? ROLE_INFO[role].label : selected, source: 'agent-preset/selected' };
    }
    if (event.type !== 'agent-preset/selected') continue;
    const value = object(event.data).agentPreset;
    selected = typeof value === 'string' && value.length > 0 && value.length <= 128
      && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
  }
  return undefined;
}
export function parseVisibilityRequest(value: unknown): string[] {
  const data = object(value);
  if (Object.keys(data).some(key => key !== 'sessionIds') || !Array.isArray(data.sessionIds)
      || !data.sessionIds.length || data.sessionIds.length > 64
      || data.sessionIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(id))) {
    throw new Error('routeVisibilityInvalidInput');
  }
  return [...new Set(data.sessionIds as string[])];
}
export function summarizeRouteVisibility(sessionId: string, observation: Pick<Observation, 'header' | 'events' | 'projections' | 'inheritedEventCount'>): RouteVisibility {
  const values = object(observation.projections?.values);
  const selection = object(values.modelSelection);
  const result: RouteVisibility = { sessionId, history: [], requestCount: 0 };
  const inherited = observation.inheritedEventCount ?? 0;
  const ownEvents = observation.events.slice(inherited);
  const descriptor = object(ownEvents.find(event => event.type === 'subagent/descriptor')?.data);
  const assigned = route({ provider: descriptor.agentProvider, model: descriptor.agentModel, reasoningEffort: descriptor.agentReasoningEffort });
  if (assigned) result.assigned = assigned;
  const role = delegatedRole(ownEvents);
  if (role) result.role = role;
  const ownsSelection = ownEvents.some(event => event.type === 'model/selection');
  result.configured = inherited === 0 || ownsSelection ? route(selection.next) ?? route(object(observation.header).config) : undefined;
  const calls = new Map<string, { name: string; at?: number }>();
  let lastCallId: string | undefined;
  for (const event of ownEvents) {
    const data = object(event.data);
    if (event.type === POLICY_SETTINGS_EVENT || event.type === 'plugin:vsp/policy-identity') {
      const identity = parsePolicySettings(event.type === POLICY_SETTINGS_EVENT ? event.data : { identity: data.identity ?? data }).identity;
      const role = normalizeExpertRole(identity?.role, identity?.tier);
      if (identity && role) result.role = { id: role, label: ROLE_INFO[role].label, source: identity.source };
    } else if (event.type === ROUTE_EVENT_TYPE) {
      const receipt = parseRouteEvent(event.data);
      if (receipt) result.history.push(receipt);
    } else if (event.type === DISPATCH_RECEIPT && data.sessionId === sessionId) {
      const execution = parseDispatchReceipt(data, sessionId);
      if (!execution) continue;
      result.execution = execution;
      if (execution.phase === 'planned') {
        delete result.dispatched;
        delete result.actual;
      }
      if (execution.dispatched) {
        result.dispatched = execution.route;
        if (execution.actual) result.actual = { ...execution.actual, ...(execution.actualAccountId === undefined ? {} : { account: execution.actualAccountId }) };
      }
    } else if (event.type === 'user/message' && !result.task) {
      result.task = text(data) ?? text(data.message);
    } else if (event.type === 'subagent/descriptor' && !result.configured) {
      result.configured = route({ provider: data.agentProvider, model: data.agentModel, reasoningEffort: data.agentReasoningEffort });
    } else if (event.type === 'request/header') {
      result.configured ??= route(object(data.header).config);
      result.prepared = route(object(data.header).config) ?? result.prepared;
    } else if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      result.requestCount!++;
      if (event.type === 'assistant/message') result.lastUpdate = text(data.message) ?? result.lastUpdate;
      if (typeof data.step === 'number') result.step = data.step;
    } else if (event.type === 'step/start' && typeof data.step === 'number') {
      result.step = data.step;
    } else if (event.type === 'turn/start') {
      result.status = 'running';
    } else if (event.type === 'turn/end') {
      const kind = object(data.reason).kind;
      if (kind === 'aborted') result.status = 'cancelled';
      else if (kind === 'forked') result.status = 'interrupted';
      else if (kind === 'completed' || kind === 'error' || kind === 'blocked' || kind === 'interrupted' || kind === 'max-tokens') result.status = kind;
    } else if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
      lastCallId = data.callId;
      calls.set(data.callId, { name: data.name.slice(0, 100), at: event.time });
      result.lastTool = { name: data.name.slice(0, 100), status: 'running', at: event.time };
    } else if (event.type === 'tool/result') {
      const message = object(data.message);
      const id = message.toolCallId ?? message.callId;
      if (typeof id === 'string') {
        if (id === lastCallId) {
          const call = calls.get(id);
          if (call) result.lastTool = { ...call, status: message.isError === true ? 'error' : 'completed' };
        }
        calls.delete(id);
      }
    }
  }
  result.historyWindow = { retained: Math.min(result.history.length, 40), omitted: result.history.length > 40 };
  result.history = result.history.slice(-40);
  result.tokenUsage = summarizeOwnUsage(ownEvents);
  return result;
}
export interface VisibilityRevision { source: unknown; revision: unknown }
export type VisibilityRevisionReader = (id: string, signal?: AbortSignal) => Promise<VisibilityRevision | undefined>;
/** Check lightweight source revisions before acquiring a potentially cold observation. */
export function createRouteVisibilityReader(query: VisibilityQuery, revisionOf?: VisibilityRevisionReader) {
  const cache = new Map<string, { cursor: unknown; generation: string; stamp?: VisibilityRevision; value: RouteVisibility }>();
  return async (input: unknown, signal?: AbortSignal): Promise<RouteVisibilityReply> => {
    const ids = parseVisibilityRequest(input);
    const sessions: RouteVisibility[] = [];
    // Bounded batches avoid materializing dozens of cold histories concurrently.
    for (let offset = 0; offset < ids.length; offset += 4) {
      signal?.throwIfAborted();
      const batch = await Promise.all(ids.slice(offset, offset + 4).map(async sessionId => {
        let observed: Observation | undefined;
        try {
          const previous = cache.get(sessionId);
          const stamp = await revisionOf?.(sessionId, signal);
          signal?.throwIfAborted();
          if (previous?.stamp && stamp && previous.stamp.source === stamp.source && previous.stamp.revision === stamp.revision) {
            cache.delete(sessionId); cache.set(sessionId, previous);
            return previous.value;
          }
          observed = await query.observeSession(sessionId, { projectionKeys: ['modelSelection'], signal });
          const generation = JSON.stringify([observed.source, observed.revision]);
          if (!revisionOf && previous && previous.cursor === observed.cursor && previous.generation === generation) return previous.value;
          const value = summarizeRouteVisibility(sessionId, observed);
          cache.delete(sessionId); cache.set(sessionId, { cursor: observed.cursor, generation, stamp, value });
          while (cache.size > 1024) cache.delete(cache.keys().next().value!);
          return value;
        } catch {
          signal?.throwIfAborted();
          cache.delete(sessionId);
          return { sessionId, history: [], unavailable: true } as RouteVisibility;
        } finally { observed?.[Symbol.dispose](); }
      }));
      sessions.push(...batch);
    }
    return { sessions };
  };
}
