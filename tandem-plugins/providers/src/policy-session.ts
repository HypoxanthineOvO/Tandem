import { ROUTE_FAILURE_MESSAGE } from './route-events-contract.js';
import { roleRoutePolicy } from './delegation.js';
/** Reliable expert identity and session-scoped policy. Never infer identity from model names or prompts. */
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve, isAbsolute } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-agent';
import { appendPluginRecord, type Session, type SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { DelegationError, EXPERT_ROLES, expertDelegation, parseExpertRouting } from './delegation.js';
import { normalizeExpertRole, roleAccess, roleFromExpertLabel } from './role-identity.js';
import { prependRoleManual } from './role-manuals.js';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { sanitizeFailure } from './route-events-contract.js';
import { ROLE_TIERS } from './console-v3-contract.js';
import type { DelegateAssignment } from './delegate-assignment.js';
import { activeGoalInLineage } from './recovery-policy.js';
import { retryPolicy, modelFallbacks, type FallbackPolicy, type PolicyIdentity, type SessionPolicy } from './fallback-policy.js';
import { cleanEvalSelection } from './eval-clean-policy.js';
import type { ResolvedRoleTier } from './model-routing.js';
export const POLICY_INHERITED_EVENT = 'plugin:vsp/policy-inherited' as const;
export const POLICY_SETTINGS_EVENT = 'plugin:vsp/policy-settings' as const;
export interface PolicySettings extends SessionPolicy { identity?: PolicyIdentity; resetSticky?: boolean; members?: Record<string, SessionPolicy> }
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:vsp/policy-identity': PolicyIdentity & { assignment?: DelegateAssignment };  'plugin:vsp/policy-settings': PolicySettings; 'plugin:vsp/policy-inherited': { parentId: string; policy: SessionPolicy } } }
export interface PolicySession {
  id: string;
  header?: { origin?: string; parentSession?: string; cwd?: string; agentPreset?: string; isSeeded?: boolean };
  inheritedEventCount?: number;
  ownEvents?(): readonly { type: string; data?: unknown }[];
  snapshotEvents?(): readonly { type: string; data?: unknown }[];
}
export function object(value: unknown): Record<string, any> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}; }
export function ownEvents(session: PolicySession) { return session.ownEvents?.() ?? session.snapshotEvents?.().slice(session.inheritedEventCount ?? 0) ?? []; }
export function sessionSettings(session: PolicySession, config: FallbackPolicy = {}): PolicySettings {
  let result: PolicySettings = {};
  for (const event of ownEvents(session)) if (event.type === POLICY_INHERITED_EVENT) result = mergePolicy(result, parsePolicySettings(object(event.data).policy));
  result = mergePolicy(result, config.sessions?.[session.id] ?? {});
  for (const event of ownEvents(session)) {
    if (event.type === POLICY_SETTINGS_EVENT) result = mergePolicy(result, parsePolicySettings(event.data));
    else if (event.type === 'model/selection') {
      const selected = object(event.data);
      if (typeof selected.provider !== 'string' || typeof selected.model !== 'string') continue;
      if (typeof selected.intentDigest === 'string') {
        delete result.modelId;
        if (typeof selected.modelId === 'string') result.modelId = selected.modelId;
        result.explicitProvider = selected.explicitProvider !== false;
        result.intentRoute = { provider: selected.provider, model: selected.model };
      } else if (result.modelId && (!result.intentRoute || selected.provider !== result.intentRoute.provider || selected.model !== result.intentRoute.model)) {
        delete result.modelId; delete result.explicitProvider; delete result.intentRoute;
      }
    }
    else if (event.type === 'plugin:vsp/policy-identity') result = mergePolicy(result, parsePolicySettings({ identity: object(event.data).identity ?? event.data }));
  }
  const evalSelection = cleanEvalSelection(session);
  return evalSelection ? { ...result, allowFallback: false, allowChannelFallback: false, cpaFailover: 'never', automaticDomestic: false,
    routes: [], explicitProvider: true, intentRoute: { provider: evalSelection.provider, model: evalSelection.model },
    retry: { ...result.retry, mode: 'bounded', fallbackOnTransient: false } } : result;
}
export function mergePolicy<T extends SessionPolicy>(base: T, next: T): T { return { ...base, ...next, ...(base.retry || next.retry ? { retry: { ...base.retry, ...next.retry } } : {}) }; }
export function parsePolicySettings(input: unknown): PolicySettings {
  const value = object(input), result: PolicySettings = {};
  for (const key of ['allowFallback', 'allowChannelFallback', 'automaticDomestic', 'explicitProvider', 'resetSticky'] as const) if (typeof value[key] === 'boolean') result[key] = value[key];
  if (typeof value.intentRoute?.provider === 'string' && typeof value.intentRoute?.model === 'string') result.intentRoute = { provider: value.intentRoute.provider, model: value.intentRoute.model };
  if (typeof value.modelId === 'string' && value.modelId.length <= 256) result.modelId = value.modelId;
  if (['never', 'unavailable', 'always'].includes(value.cpaFailover)) result.cpaFailover = value.cpaFailover;
  if (value.retry && typeof value.retry === 'object') {
    const retry = object(value.retry); result.retry = {};
    if (retry.mode === 'bounded' || retry.mode === 'until-cancelled') result.retry.mode = retry.mode;
    for (const field of ['maxRetries', 'maxElapsedMs', 'goalMaxRetries', 'goalMaxElapsedMs', 'baseDelayMs', 'maxDelayMs', 'multiplier'] as const)
      if (Number.isSafeInteger(retry[field]) && retry[field] >= 0) result.retry[field] = retry[field];
    if (typeof retry.fallbackOnTransient === 'boolean') result.retry.fallbackOnTransient = retry.fallbackOnTransient;
  }
  if (Array.isArray(value.routes)) result.routes = value.routes.slice(0, 16).flatMap(route => {
    const target = object(route);
    return typeof target.provider === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(target.provider) && typeof target.model === 'string' && target.model.length <= 256 && !/\s|[\u0000-\u001f]/.test(target.model) ? [{ provider: target.provider, model: target.model }] : [];
  });
  if (value.members && typeof value.members === 'object' && !Array.isArray(value.members)) {
    result.members = {};
    for (const [key, policy] of Object.entries(value.members).slice(0, 128)) if (/^[a-zA-Z0-9_-]+\/[^/\\\0]{1,128}$/.test(key)) {
      const data = object(policy);
      result.members[key] = parsePolicySettings({ ...data, members: undefined, identity: undefined, resetSticky: undefined });
    }
  }
  const identity = object(value.identity);
  const saved = object(identity.assignment);
  const tier = identity.source === 'delegation' && saved.role === identity.role ? ROLE_TIERS.find(tier => tier === saved.tier) : undefined;
  // Keep a removed role identifiable so retry planning can deny it instead of granting role-free defaults.
  const role = identity.role === 'manager' ? 'manager'
    : tier && typeof identity.role === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(identity.role) ? identity.role
      : normalizeExpertRole(identity.role, identity.tier);
  if (role && ['preset', 'teams', 'delegation'].includes(identity.source)) result.identity = { role, source: identity.source, ...(tier ? { tier } : {}) };
  return result;
}
interface PendingIdentity { parentId: string; settings: PolicySettings; label?: string; childId?: string; consumed?: boolean; timeout?: ReturnType<typeof setTimeout> }
const pendingDelegations = new Map<string, PendingIdentity>();
const pendingLabels = new Map<string, PendingIdentity>();
function prepareLabelIdentity(parentId: string, label: string, settings: PolicySettings) {
  const pending: PendingIdentity = { parentId, label, settings };
  pendingLabels.set(`${parentId}\0${label}`, pending);
  const release = () => { clearTimeout(pending.timeout); pendingLabels.delete(`${parentId}\0${label}`); if (pending.childId) pendingDelegations.delete(pending.childId); };
  // Native post-execute or cancellation may report an error after accepting the child. Only identity consumption or expiry releases an uncertain reservation.
  pending.timeout = setTimeout(release, 30 * 60_000); pending.timeout.unref();
  return { release, bind(childId: string) { if (pending.consumed) return; pending.childId = childId; pendingDelegations.set(childId, pending); pendingLabels.delete(`${parentId}\0${label}`); } };
}
export function prepareExpertIdentity(childId: string, parentId: string, settings: PolicySettings): () => void {
  pendingDelegations.set(childId, { parentId, settings });
  return () => pendingDelegations.delete(childId);
}
export async function resolvePolicyIdentity(session: PolicySession, config: FallbackPolicy = {}): Promise<PolicyIdentity | undefined> {
  // A main Agent is not an expert, even if it happens to use a role-named preset.
  if (session.header?.origin !== 'subagent') return undefined;
  const dispatchLabel = object(ownEvents(session).find(event => event.type === 'subagent/descriptor')?.data).label;
  const pending = pendingDelegations.get(session.id) ?? (typeof dispatchLabel === 'string' ? pendingLabels.get(`${session.header.parentSession}\0${dispatchLabel}`) : undefined);
  if (pending && pending.parentId === session.header.parentSession) {
    // The controller's route journal flushes this own identity record before the first model dispatch.
    appendPluginRecord(session as Session, POLICY_SETTINGS_EVENT, pending.settings);
    pending.consumed = true;
    clearTimeout(pending.timeout);
    pendingDelegations.delete(session.id);
    if (pending.label) pendingLabels.delete(`${pending.parentId}\0${pending.label}`);
    return parsePolicySettings(pending.settings).identity;
  }
  const explicit = sessionSettings(session, config).identity;
  if (explicit) return explicit;
  const events = ownEvents(session);
  const descriptor = events.find(event => event.type === 'subagent/descriptor');
  const label = object(descriptor?.data).label;
  if (typeof label === 'string' && label.startsWith('agent-teams:')) {
    const match = /^agent-teams:([a-zA-Z0-9_-]+):([^/\\\0]+)$/.exec(label);
    if (!match || !session.header.cwd || !session.header.parentSession) return undefined;
    const stateDir = config.teamsStateDir ?? '.agent-teams';
    // The deployment chooses stateDir; no task text or unvalidated member name enters a path.
    const root = isAbsolute(stateDir) ? stateDir : resolve(session.header.cwd, stateDir);
    try {
      const team = object(JSON.parse(await readFile(resolve(root, match[1]!, 'team.json'), 'utf8')));
      if (team.id !== match[1] || team.captainSessionId !== session.header.parentSession || !Array.isArray(team.members)) return undefined;
      const member = team.members.find((m: any) => m?.id === session.id && m?.name === match[2] && m?.status !== 'removed');
      const role = normalizeExpertRole(member?.role, member?.tier) ?? normalizeExpertRole(member?.name, member?.tier);
      const identity = role ? { role, source: 'teams' as const } : undefined;
      if (identity && typeof (session as Session).append === 'function') appendPluginRecord(session as Session, POLICY_SETTINGS_EVENT, { identity });
      return identity;
    } catch { return undefined; }
  }
  const labeledRole = roleFromExpertLabel(label);
  if (labeledRole) return { role: labeledRole, source: 'delegation' };
  // Only independent own selection before the first descriptor identifies the delegation. Headers, projections and late fork selections may describe inherited composition.
  let preset: unknown;
  for (const event of events) {
    if (event.type === 'subagent/descriptor') break;
    if (event.type === 'agent-preset/selected') preset = object(event.data).agentPreset;
  }
  const role = typeof preset === 'string' ? normalizeExpertRole(config.presetRoles?.[preset] ?? preset) : undefined;
  return role ? { role, source: 'preset' } : undefined;
}
/** Captain-owned consent can be set for a staged member, before its child session exists. */
export function teamMemberSettings(session: PolicySession, parent: PolicySession | undefined): SessionPolicy {
  if (session.header?.origin !== 'subagent' || session.header.parentSession !== parent?.id) return {};
  const label = object(ownEvents(session).find(event => event.type === 'subagent/descriptor')?.data).label;
  const match = typeof label === 'string' ? /^agent-teams:([a-zA-Z0-9_-]+):([^/\\\0]+)$/.exec(label) : undefined;
  if (!match) return {};
  const key = `${match[1]}/${match[2]}`;
  let result: SessionPolicy = {};
  for (const event of ownEvents(parent!)) if (event.type === POLICY_SETTINGS_EVENT) result = mergePolicy(result, parsePolicySettings(event.data).members?.[key] ?? {});
  return result;
}
const taskPolicyParameters = {
        allow_fallback: { type: 'boolean', description: 'Explicit permission for model substitution; false stops model fallback.' },
        fallback_routes: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true } } }, description: 'Explicit ordered fallback routes for this task, overriding role defaults. Registered routes must remain inside the parent native model pool. allow_fallback:false always wins.' },
        allow_channel_fallback: { type: 'boolean', description: 'Allow automatic same-model provider failover (default true); independent from cross-model substitution and CPA account allocation.' },
        retry_policy: { type: 'object', additionalProperties: false, properties: {
          mode: { type: 'string', enum: ['bounded', 'until-cancelled'] },
          maxRetries: { type: 'number' }, maxElapsedMs: { type: 'number' },
          baseDelayMs: { type: 'number' }, maxDelayMs: { type: 'number' }, multiplier: { type: 'number' },
          fallbackOnTransient: { type: 'boolean' },
        }, description: 'Task-local recovery. until-cancelled retains the selected model until cancelled (explicit fallback chains are inactive until changed back to bounded), with abortable backoff (at least 1 second). bounded may enable fallbackOnTransient after its budget. Changes apply at the next retry/request boundary, never mid-stream.' },
} as const;
export function taskPolicyFromArgs(args: Record<string, any>): SessionPolicy {
        if (args.fallback_routes !== undefined && (args.fallback_routes.length > 16 || args.fallback_routes.some((route: { provider: string; model: string }) => !/^[a-zA-Z0-9_.-]{1,128}$/.test(route.provider) || !route.model || route.model.length > 256 || /\s|[\u0000-\u001f]/.test(route.model)))) throw new Error('Invalid fallback_routes; use at most sixteen exact registered routes.');
        if (args.retry_policy) {
          const retry = object(args.retry_policy);
          const limits: Record<string, number> = { maxRetries: 10000, maxElapsedMs: 86400000, baseDelayMs: 60000, maxDelayMs: 300000, multiplier: 10 };
          for (const [field, limit] of Object.entries(limits)) if (retry[field] !== undefined && (!Number.isSafeInteger(retry[field]) || retry[field] < 0 || retry[field] > limit)) throw new Error(`Invalid retry_policy.${field}.`);
          if (retry.mode === 'until-cancelled' && retry.fallbackOnTransient === true) throw new Error('until-cancelled has no fallback threshold; use bounded to allow temporary-failure fallback.');
        }
  return {
    ...(args.retry_policy === undefined ? {} : { retry: { ...args.retry_policy,
      ...(args.retry_policy.maxRetries === undefined ? {} : { goalMaxRetries: args.retry_policy.maxRetries }),
      ...(args.retry_policy.maxElapsedMs === undefined ? {} : { goalMaxElapsedMs: args.retry_policy.maxElapsedMs }) } }),
    ...(args.allow_channel_fallback === undefined ? {} : { allowChannelFallback: args.allow_channel_fallback }),
    ...(args.fallback_routes === undefined ? {} : { routes: args.fallback_routes }),
    ...(args.allow_fallback === undefined ? {} : { allowFallback: args.allow_fallback }),
  };
}
export interface PolicyToolAccess { canonicalRoute?: import('./provider-ids.js').CanonicalRoute; ensure(session: PolicySession): Promise<void>; validate(session: PolicySession, routes: readonly { provider: string; model: string }[]): Promise<void>; routeAvailable?(route: { provider: string; model: string }): boolean; validateExact?(session: PolicySession, routes: readonly { provider: string; model: string }[]): Promise<void>; nativeRoute?(session: PolicySession, route: { provider: string; model: string }): { provider: string; model: string } }
export function registerPolicySessionTool(ctx: Context, getConfig: () => FallbackPolicy = () => ({}), access?: PolicyToolAccess): void {
  ctx.inject(['tools', 'agents', 'sessions'], scope => {
    const tools = scope.get('tools') as unknown as { register(tool: ToolDefinition): unknown };
    const tool = defineTool({
      name: 'configure_provider_policy',
      description: 'Set session/member fallback or CPA card failover only on explicit user instruction. Captain: obtain permission before changing a member fallback, then target its child session. Parent may attach an explicit expert identity to a child (not infer it from model/task). reset_sticky is allowed only while the target session is idle; use after the user asks to switch back. Omit session_id for your own session.',
      parameters: {
        session_id: { type: 'string', description: 'Your session or a real descendant session; child must be resident.' },
        team_id: { type: 'string', description: 'Captain only: configure an existing staged/running team member before startup, instead of session_id.' },
        member_name: { type: 'string', description: 'Exact member name paired with team_id.' },
        workspace: { type: 'string', description: 'Team workspace when it differs from the captain creation directory.' },
        ...taskPolicyParameters,
        cpa_failover: { type: 'string', enum: ['never', 'unavailable', 'always'], description: 'never fixes the card; unavailable swaps only for auth/quota; always also allows temporary failures after retries.' },
        expert_role: { type: 'string', description: 'Parent-assigned structured expert role for a child only.' },
        reset_sticky: { type: 'boolean', description: 'User-authorized switch back; target must be idle.' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        const caller = exec.agent;
        const taskPolicy = taskPolicyFromArgs(args);
        if (taskPolicy.routes && access?.canonicalRoute) taskPolicy.routes = taskPolicy.routes.map(access.canonicalRoute);
        if (!caller) throw new Error('Policy settings require an agent session.');
        if (args.team_id || args.member_name) {
          if (!args.team_id || !args.member_name || args.session_id || args.expert_role || args.reset_sticky || !/^[a-zA-Z0-9_-]+$/.test(args.team_id) || /[/\\\0]/.test(args.member_name)) throw new Error('Use exact team_id/member_name with fallback/card settings only.');
          const workspace = args.workspace ?? caller.session.header.cwd ?? process.cwd();
          const root = resolve(workspace, getConfig().teamsStateDir ?? '.agent-teams');
          const team = object(JSON.parse(await readFile(resolve(root, args.team_id, 'team.json'), 'utf8')));
          if (team.captainSessionId !== caller.session.id || team.id !== args.team_id || !Array.isArray(team.members) || !team.members.some((member: any) => member?.name === args.member_name && member?.status !== 'removed')) throw new Error('Only the exact captain may configure an existing team member.');
          const existing = team.members.find((member: any) => member?.name === args.member_name);
          const child = existing?.id ? scope.agents.get(existing.id as SessionId) : undefined;
          if (existing?.id && !child) throw new Error('Existing member policy target must be resident; open its child session first.');
          if (child) await access?.ensure(child.session);
          if (args.fallback_routes !== undefined) {
            if (!access) throw new Error('Fallback route validation is unavailable.');
            await access.validate(child?.session ?? { id: `staged:${args.team_id}/${args.member_name}`, header: { origin: 'subagent', parentSession: caller.session.id } }, args.fallback_routes);
          }
          const policy: SessionPolicy = { ...taskPolicy, ...(args.cpa_failover === undefined ? {} : { cpaFailover: args.cpa_failover as SessionPolicy['cpaFailover'] }) };
          const settings = { members: { [`${args.team_id}/${args.member_name}`]: policy } };
          const session = caller.session as unknown as Session;
          appendPluginRecord(session, POLICY_SETTINGS_EVENT, settings);
          if (!await scope.sessions.flush(session)) throw new Error('Member policy consent could not be persisted.');
          if (child) { appendPluginRecord(child.session as unknown as Session, POLICY_SETTINGS_EVENT, policy); if (!await scope.sessions.flush(child.session as unknown as Session)) throw new Error('Member task policy could not be persisted.'); }
          return JSON.stringify({ teamId: args.team_id, memberName: args.member_name, policy });
        }
        const id = args.session_id ?? caller.session.id;
        const agent = id === caller.session.id ? caller : scope.agents.get(id as SessionId);
        if (!agent) throw new Error('Policy target must be resident; open the child session first.');
        if (agent !== caller) {
          const seen = new Set<SessionId>();
          let header: Session['header'] | undefined = agent.session.header;
          while (header && header.id !== caller.session.id && !seen.has(header.id)) {
            seen.add(header.id);
            const parent: SessionId | undefined = header.origin === 'subagent' ? header.parentSession : undefined;
            header = parent === caller.session.id ? caller.session.header
              : parent === undefined ? undefined : scope.sessions.get(parent)?.header ?? scope.agents.get(parent)?.session.header;
          }
          if (header?.id !== caller.session.id) throw new Error('Policy target is not a descendant.');
        }
        if (args.reset_sticky && agent.status === 'running') throw new Error('Stop the target session before switching back.');
        if (args.expert_role && id === caller.session.id) throw new Error('Only a parent may assign a child expert role.');
        await access?.ensure(agent.session);
        if (args.fallback_routes !== undefined) {
          if (!access) throw new Error('Fallback route validation is unavailable.');
          await access.validate(agent.session, args.fallback_routes);
        }
        const settings: PolicySettings = {
          ...taskPolicy,
          ...(args.cpa_failover === undefined ? {} : { cpaFailover: args.cpa_failover as SessionPolicy['cpaFailover'] }),
          ...(args.reset_sticky ? { resetSticky: true } : {}),
          ...(args.expert_role ? { identity: { role: args.expert_role, source: 'delegation' as const } } : {}),
        };
        const session = agent.session as unknown as Session;
        if (Object.keys(settings).length && cleanEvalSelection(session)) {
          throw Object.assign(new Error('The clean evaluation route and fallback policy are fixed at creation.'), { code: 'eval/policy-fixed' });
        }
        if (Object.keys(settings).length) {
          appendPluginRecord(session, POLICY_SETTINGS_EVENT, settings);
          if (!await scope.sessions.flush(session)) throw new Error('Policy settings could not be persisted.');
        }
        const effective = sessionSettings(session, getConfig());
        const route = (session as Session).requestHeader?.()?.config ?? object(agent).options;
        const identity = await resolvePolicyIdentity(session, getConfig());
        const resolvedRoutes = route?.provider && route?.model ? modelFallbacks(route, getConfig(), identity, effective) : undefined;
        return JSON.stringify({ sessionId: id, settings: effective, scope: 'this-task', fallbackRoutes: resolvedRoutes ?? null, allowFallback: effective.allowFallback ?? true, allowChannelFallback: effective.allowChannelFallback ?? true,
          inheritedFrom: object(ownEvents(session).find(event => event.type === POLICY_INHERITED_EVENT)?.data).parentId ?? null,
          retry: retryPolicy(getConfig(), activeGoalInLineage(session, id => scope.sessions.get?.(id as SessionId)), effective),
          applyBoundary: 'next-request-or-retry; an in-flight stream is unchanged',
          restart: 'policy is durable; stopped tasks are not automatically restarted' });
      },
    });
    // Old sessions retain expert_role/expert_tier arguments from their cached tool schema.
    tools.register({ ...tool, execute(input, exec) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return tool.execute(input, exec);
      const { expert_tier, ...args } = object(input);
      return tool.execute({ ...args, ...(args.expert_role === undefined ? {} : { expert_role: normalizeExpertRole(args.expert_role, expert_tier) ?? args.expert_role }) }, exec);
    } });
  });
}

/** Add role identity without bypassing the parent's native delegation tool, preset policy or preflight. */
export function registerExpertDelegationTool(ctx: Context, getRouting: () => unknown, getToolName: () => string = () => 'subagent', access?: PolicyToolAccess, getManualDir: () => string | undefined = () => undefined, resolveRole?: (role: string) => ResolvedRoleTier | undefined): void {
  ctx.inject(['tools', 'subagents'], scope => {
    const events = scope as unknown as { on?(name: string, callback: (event: { agent: { session: PolicySession } }) => unknown): unknown };
    events.on?.('agent/created', async ({ agent }) => {
      const session = agent.session;
      const label = object(ownEvents(session).find(event => event.type === 'subagent/descriptor')?.data).label;
      if (pendingDelegations.has(session.id) || typeof label === 'string' && pendingLabels.has(`${session.header?.parentSession}\0${label}`)) await resolvePolicyIdentity(session);
      // agent/created is a serial lifecycle hook: a truthy identity would suppress later listeners.
      return undefined;
    });
    const tools = scope.get('tools') as unknown as {
      register(tool: ToolDefinition): unknown;
      get(name: string, agent: unknown): ToolDefinition | undefined;
      execute(input: {
        calls: readonly { type: 'tool-call'; id: ReturnType<typeof ToolCallId>; name: string; arguments: string }[];
        agent?: unknown;
        signal: AbortSignal;
      }): Promise<{
        results: readonly {
          callId: unknown;
          result: { isError?: boolean; value?: unknown; content?: unknown; additionalContexts?: readonly unknown[]; concludesTurn?: boolean };
        }[];
        additionalContexts?: readonly unknown[];
        concluded?: boolean;
      }>;
    };
    const tool = defineTool({
      name: 'delegate_expert',
      description: 'Delegate an explicitly identified role through your currently visible native subagent tool. The native owner preset allowlist/default, parent model-pool snapshot, tool guards and preflight remain authoritative. Task retry/fallback options are durable before the child first request and affect only this child; omitted fields inherit the parent policy. Read-only reviewer/consultant automatically use subagent-readonly and reject conflicting presets. No backend override or extra tool authority is granted. media Opus fallback requires prior explicit user permission.',
      parameters: {
        role: { type: 'string', required: true },
        prompt: { type: 'string', required: true },
        description: { type: 'string', required: true },
        cwd: { type: 'string' },
        provider: { type: 'string', description: 'Optional child provider override, supplied together with model; omission uses the role recommendation.' },
        model: { type: 'string', description: 'Optional child model override. Role identity remains independent and fallback follows role plus this actual model family.' },
        reasoning_effort: { type: 'string', description: 'Optional effort override; a changed model without an effort uses its own default.' },
        agent_preset: { type: 'string', description: 'Optional preset; accepted only if the caller native subagent tool exposes this exact id in its owner allowlist. Read-only roles require subagent-readonly; otherwise omission uses the native default.' },
        ...taskPolicyParameters,
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        if (!exec.agent) throw new Error('Expert delegation requires a parent agent.');
        const role = normalizeExpertRole(args.role);
        if (!role) throw new DelegationError('delegationInvalidInput');
        const configured = resolveRole?.(role);
        if (resolveRole && !configured) throw new DelegationError('delegationSourceMissing');
        const recommended = configured?.mode === 'inheritParent' ? undefined : expertDelegation(parseExpertRouting(getRouting()), role).route;
        const identity = { role, source: 'delegation' as const };
        const taskPolicy: SessionPolicy = { ...roleRoutePolicy(recommended), ...taskPolicyFromArgs(args) };
        if ((args.provider === undefined) !== (args.model === undefined)) throw new Error('Child provider and model must be supplied together.');
        if (args.provider === '' || args.model === '' || args.reasoning_effort === '') throw new Error('Child route and effort overrides must be nonempty.');
        if (args.provider !== undefined && args.model !== undefined) {
          taskPolicy.allowFallback = args.allow_fallback ?? false;
          taskPolicy.allowChannelFallback = args.allow_channel_fallback ?? false;
          taskPolicy.routes = args.fallback_routes ?? [];
          taskPolicy.explicitProvider = true;
          taskPolicy.intentRoute = { provider: args.provider, model: args.model };
          if (access?.routeAvailable?.(taskPolicy.intentRoute) === false) throw new Error('Exact delegation route is disabled or withdrawn.');
        }
        if (taskPolicy.routes?.length) {
          if (!access) throw new Error('Fallback route validation is unavailable.');
          const child = { id: 'pending-delegation', header: { origin: 'subagent', parentSession: exec.agent.session.id } };
          await (args.provider !== undefined && access.validateExact ? access.validateExact(child, taskPolicy.routes) : access.validate(child, taskPolicy.routes));
        }
        const route = args.provider !== undefined && args.model !== undefined ? { provider: args.provider, model: args.model } : recommended;
        const changed = args.provider !== undefined && (args.provider !== recommended?.provider || args.model !== recommended?.model);
        const effort = args.reasoning_effort ?? (changed ? null : recommended?.effort ?? null);
        const dispatchRoute = route && args.provider === undefined ? access?.nativeRoute?.(exec.agent.session as PolicySession, route) ?? route : route;
        const toolName = getToolName();
        if (toolName === 'delegate_expert') throw new Error('Expert delegation must target a native subagent tool, not itself.');
        const native = tools.get(toolName, exec.agent);
        if (!native) throw new Error('The parent native subagent tool is unavailable or restricted.');
        const properties = object(object(native.parameters).properties);
        const readOnly = roleAccess(identity.role, configured?.access) === 'read';
        if (readOnly && args.agent_preset !== undefined && args.agent_preset !== 'subagent-readonly') throw new Error('Read-only roles require agent_preset: subagent-readonly; a conflicting preset is refused.');
        const preset = readOnly ? 'subagent-readonly' : args.agent_preset;
        // Native tool-subagent omits this property entirely when model-selectable preset choices are disabled.
        if (preset !== undefined) {
          const choices = object(properties.agent_preset).enum;
          if (!Array.isArray(choices)) throw new Error('agent_preset selection is disabled for the parent native tool instance.');
          if (!choices.includes(preset)) throw new Error(`agent_preset must be one of: ${choices.join(', ')}`);
        }
        // This exact opaque label is a reservation key, not a model/title-derived role guess.
        const label = `${args.description} [${identity.role}:${randomUUID()}]`;
        const reservation = prepareLabelIdentity(exec.agent.session.id, label, { ...taskPolicy, identity });
        const subagentArgs = {
          description: label,
          prompt: prependRoleManual(args.prompt, identity.role, getManualDir()),
          ...(dispatchRoute === undefined ? {} : { provider: dispatchRoute.provider, model: dispatchRoute.model }),
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(preset === undefined ? {} : { agent_preset: preset }),
          ...(effort === null ? {} : { reasoning_effort: effort }),
        };
        try {
          const callId = ToolCallId(`vsp-expert-${randomUUID()}`);
          const batch = await tools.execute({
            calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(subagentArgs) }],
            agent: exec.agent,
            signal: exec.signal,
          });
          const result = batch?.results?.[0]?.result;
          for (const context of batch?.additionalContexts ?? result?.additionalContexts ?? []) {
            (exec as unknown as { deferContext?(ctx: unknown): void }).deferContext?.(context);
          }
          if (batch?.concluded || result?.concludesTurn) {
            (exec as unknown as { concludeTurn?(): void }).concludeTurn?.();
          }
          if (!result || result.isError) throw new Error(ROUTE_FAILURE_MESSAGE);
          const value = typeof result.value === 'string' ? object(JSON.parse(result.value)) : object(result.value);
          if (typeof value.subagentId !== 'string' || !value.subagentId) throw new Error('Native delegation returned no child session id.');
          reservation.bind(value.subagentId);
          return JSON.stringify({ subagentId: value.subagentId, role: identity.role, taskPolicy, policyBoundary: 'before-first-request', policyScope: 'this-child' });
        } catch (error) {
          // An accepted child may outlive an isError/ABORTED native result. Keep its label until own identity capture or bounded expiry.
          throw error;
        }
      },
    });
    // Cached schemas may still send old role/tier fields. Normalize before defineTool validates the new schema.
    tools.register({ ...tool, execute(input, exec) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return tool.execute(input, exec);
      const { tier, ...args } = object(input);
      return tool.execute({ ...args, role: normalizeExpertRole(args.role, tier) ?? args.role }, exec);
    } });
  });
}
