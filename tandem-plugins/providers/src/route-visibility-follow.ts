/** Native route receipts projected by viewer tree, without reading settled histories. */
import type { Context } from '@deepseek-ai/cordis';
import { pluginRecordOf, SessionId, type Session, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session';
import { DISPATCH_RECEIPT } from './dispatch-receipts.js';
import type { RouteVisibility, RouteVisibilityReply } from './route-visibility-contract.js';

const KIND = 'vsp.routeVisibility';
const MAX_ROWS = 24;
const MAX_ROWS_BYTES = 112 * 1024;
const relevant = new Set<string>([DISPATCH_RECEIPT, 'model/selection', 'request/header', 'turn/start', 'turn/end']);
type ReadRoutes = (input: { sessionIds: string[] }, signal: AbortSignal) => Promise<RouteVisibilityReply>;
interface Adapter {
  kind: string;
  sessionAuthority(scope: string): 'any';
  authorize(scope: string, signal: AbortSignal): Promise<boolean>;
  read(scope: string, signal: AbortSignal): Promise<{ state: unknown }>;
  observe(scope: string, invalidate: () => void): () => void;
}
interface Registry { register(adapter: Adapter): () => void }

/**
 * Register the owner-only viewer tree. Live commits update only the affected route; cold ancestry uses headers, not transcripts.
 * @param ctx - VSP host scope with the Session store injected.
 * @param readRoutes - shared legacy receipt projection.
 */
export function registerRouteVisibilityFollow(ctx: Context, readRoutes: ReadRoutes): void {
  ctx.inject(['sessions', 'hostState'], scope => {
    const registry = scope.get('hostState') as Registry;
    const active = new Map<string, { session: Session; row?: RouteVisibility }>();
    const watches = new Map<string, { root?: SessionId; invalidate(): void }>();
    const liveHeader = (id: SessionId) => scope.sessions.get(id)?.header;
    const parent = (header: SessionHeader) => header.origin === 'subagent' ? header.parentSession : undefined;
    const lineage = async (id: SessionId, signal: AbortSignal, memo = new Map<SessionId, SessionHeader | undefined>()) => {
      const seen = new Set<SessionId>();
      const archived = () => (scope.get('workspaceRegistry') as { archivedSessionIds: readonly string[] } | undefined)?.archivedSessionIds;
      const before = archived();
      while (!seen.has(id) && seen.size <= 64) {
        signal.throwIfAborted();
        if (before?.includes(id)) return undefined;
        seen.add(id);
        if (!memo.has(id)) memo.set(id, liveHeader(id) ?? (await scope.get('sessionPersistence')?.stat(id, { signal }))?.header);
        const header = memo.get(id);
        if (header?.id !== id) return undefined;
        const next = parent(header);
        if (!next) return archived()?.some(sessionId => seen.has(SessionId(sessionId))) ? undefined : id;
        id = next;
      }
      return undefined;
    };
    const knownRoot = (session: Session) => {
      let header = session.header;
      const seen = new Set<string>();
      while (!seen.has(header.id) && seen.size <= 64) {
        seen.add(header.id);
        const next = parent(header);
        if (!next) return header.id;
        const found = liveHeader(next);
        if (!found) break;
        header = found;
      }
      return undefined;
    };
    const changed = (session: Session, recheckAll = false) => {
      const root = knownRoot(session);
      for (const [id, watch] of watches) {
        if (recheckAll || !root || !watch.root || watch.root === root || id === session.id) watch.invalidate();
      }
    };
    const commit = (session: Session, event: SessionEvent) => {
      if (!relevant.has(event.type)) return;
      if (event.type === 'turn/end') {
        if (!active.delete(session.id)) return;
      } else if (event.type === 'turn/start' || pluginRecordOf(event)?.type === DISPATCH_RECEIPT || active.has(session.id)) {
        active.delete(session.id);
        active.set(session.id, { session });
      } else return;
      changed(session);
    };
    scope.on('session/event', commit);
    scope.on('session/created', session => changed(session, true));
    scope.on('session/disposed', session => { active.delete(session.id); changed(session, true); });
    scope.inject(['agents'], agentsScope => {
      for (const agent of agentsScope.agents.list()) {
        if (agent.status === 'running' && !active.has(agent.session.id)) {
          active.set(agent.session.id, { session: agent.session });
          changed(agent.session);
        }
      }
    });
    scope.effect(() => registry.register({
      kind: KIND,
      sessionAuthority: () => 'any',
      async authorize(viewer, signal) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(viewer)) return false;
        const root = await lineage(SessionId(viewer), signal);
        const watch = watches.get(viewer);
        if (watch?.root && watch.root !== root) return false;
        if (watch && root) watch.root = root;
        return root !== undefined;
      },
      observe(viewer, invalidate) {
        const watch = { invalidate };
        watches.set(viewer, watch);
        return () => { if (watches.get(viewer) === watch) watches.delete(viewer); };
      },
      async read(viewer, signal) {
        const headers = new Map<SessionId, SessionHeader | undefined>();
        const root = await lineage(SessionId(viewer), signal, headers);
        const watch = watches.get(viewer);
        if (root && watch && !watch.root) watch.root = root;
        const candidates = [...active.values()].reverse();
        const selected = candidates.findIndex(entry => entry.session.id === viewer);
        if (selected > 0) candidates.unshift(...candidates.splice(selected, 1));
        const sessions: RouteVisibility[] = [];
        let count = 0;
        let bytes = 0;
        for (const entry of candidates) {
          if (!root || await lineage(entry.session.id, signal, headers) !== root) continue;
          count++;
          if (sessions.length >= MAX_ROWS) continue;
          if (!entry.row) {
            const { sessions: [value] } = await readRoutes({ sessionIds: [entry.session.id] }, signal);
            if (!value || value.unavailable || active.get(entry.session.id) !== entry) continue;
            const { sessionId, configured, assigned, prepared, dispatched, actual, execution, role } = value;
            entry.row = { sessionId, configured, assigned, prepared, dispatched, actual, execution, role, history: [], status: 'running' };
          }
          // Remove optional undefined fields before Host state validates the JSON value.
          const json = JSON.stringify(entry.row);
          const size = Buffer.byteLength(json) + 1;
          if (bytes + size > MAX_ROWS_BYTES) continue;
          bytes += size;
          sessions.push(JSON.parse(json));
        }
        return { state: { sessions, count, truncated: count > sessions.length } };
      },
    }), 'VSP: follow committed route visibility');
  });
}
