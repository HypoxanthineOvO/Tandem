/** Persist only behavioral policy. Roles and task ownership never flow down by inference. */
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session';
import type { FallbackPolicy, SessionPolicy, FallbackTarget } from './fallback-policy.js';
import { POLICY_INHERITED_EVENT, ownEvents, object, sessionSettings, mergePolicy, teamMemberSettings, type PolicySession } from './policy-session.js';
export type ReadPolicySession = (id: string) => Promise<PolicySession | undefined>;
/** Read one immutable policy snapshot by id without entering the corpus listing path. */
export async function readPolicyObservation(query: {
  observeSession(id: string, options: { projectionMode: 'none' }): Promise<{
    header: PolicySession['header']; events: readonly { type: string; data?: unknown }[];
    inheritedEventCount: number; [Symbol.dispose](): void;
  }>;
}, id: string): Promise<PolicySession> {
  using snapshot = await query.observeSession(id, { projectionMode: 'none' });
  return { id, header: snapshot.header, inheritedEventCount: snapshot.inheritedEventCount, snapshotEvents: () => snapshot.events };
}
const basePolicy = (config: FallbackPolicy): SessionPolicy => ({
  allowFallback: true, allowChannelFallback: true, cpaFailover: config.cpaFailover ?? 'unavailable',
  retry: { maxRetries: 8, maxElapsedMs: 1800000, goalMaxRetries: 100, goalMaxElapsedMs: 21600000,
    baseDelayMs: 1000, maxDelayMs: 300000, multiplier: 4, fallbackOnTransient: false, ...config.retry },
});
export async function effectiveBehavior(session: PolicySession, config: FallbackPolicy, read: ReadPolicySession, seen = new Set<string>()): Promise<SessionPolicy> {
  if (seen.has(session.id)) throw new Error('Invalid policy ancestry.');
  seen.add(session.id);
  let inherited = basePolicy(config);
  const snapshot = ownEvents(session).find(event => event.type === POLICY_INHERITED_EVENT);
  if (snapshot) inherited = object(snapshot.data).policy;
  else if (session.header?.origin === 'subagent' && session.header.parentSession) {
    const parent = await read(session.header.parentSession);
    if (!parent) throw new Error('Parent policy is unavailable; child dispatch is blocked until it can be read.');
    inherited = mergePolicy(await effectiveBehavior(parent, config, read, seen), teamMemberSettings(session, parent));
  }
  const own = sessionSettings(session, config);
  const merged = mergePolicy(inherited, own);
  const { allowFallback, allowChannelFallback, cpaFailover, automaticDomestic, routes, retry } = merged;
  return JSON.parse(JSON.stringify({ allowFallback, allowChannelFallback, cpaFailover, automaticDomestic, routes, retry })) as SessionPolicy;
}
export async function ensureInheritedPolicy(session: PolicySession, config: FallbackPolicy, read: ReadPolicySession, flush: (session: PolicySession) => Promise<boolean>): Promise<void> {
  if (session.header?.origin !== 'subagent' || !session.header.parentSession || ownEvents(session).some(event => event.type === POLICY_INHERITED_EVENT)) return;
  const parent = await read(session.header.parentSession);
  if (!parent) throw new Error('Parent policy is unavailable; child dispatch is blocked until it can be read.');
  const policy = mergePolicy(await effectiveBehavior(parent, config, read), teamMemberSettings(session, parent));
  appendPluginRecord(session as Session, POLICY_INHERITED_EVENT, { parentId: parent.id, policy });
  if (!await flush(session)) throw new Error('Inherited policy could not be persisted.');
}
/** Validate child fallback against the current Host pool and native catalog, never a session's initial pool. */
export async function validatePolicyRoutes(session: PolicySession, routes: readonly FallbackTarget[], read: ReadPolicySession,
  catalog: { listModels(provider: string): Promise<readonly { id: string }[]> },
  currentPool: () => readonly FallbackTarget[] | undefined): Promise<void> {
  let allowed: readonly FallbackTarget[] | undefined;
  if (session.header?.origin === 'subagent' && session.header.parentSession) {
    const parent = await read(session.header.parentSession);
    if (!parent) throw new Error('Parent model pool is unavailable.');
    allowed = currentPool();
    if (allowed === undefined) throw new Error('Parent native model selection is disabled; explicit fallback routes are unavailable.');
  }
  for (const route of routes) {
    if (allowed && !allowed.some(item => item.provider === route.provider && item.model === route.model)) throw new Error(`Fallback route ${route.provider}/${route.model} is outside the parent model pool.`);
    if (!(await catalog.listModels(route.provider)).some(model => model.id === route.model)) throw new Error(`Fallback route ${route.provider}/${route.model} is not registered.`);
  }
}
