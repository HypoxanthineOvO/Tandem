import { canonicalModelId, identifyModel, planModelSources, recommendModel, resolveRoleTier, routeEnabled, type ExactRoute, type RoutingResolution } from './model-routing.js';
/** Unified role dispatch through the native delegation service, without a visible backend tool. */
import { createHash, randomUUID } from 'node:crypto';
import type { ToolCallId } from '@deepseek-ai/dsh-llm';
import { Context, type FiberState } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { appendPluginRecord, SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { expertDelegation, parseExpertRouting, roleRoutePolicy } from './delegation.js';
import { assertExternalTask } from './external-routes.js';
import { recordExternalTask, type ExternalModelReceipt, type ExternalTaskRecord } from './external-runtime.js';
import type { DelegationModel } from './delegation.js';
import { normalizeExpertRole, roleAccess, type ExpertRole, type RoleInfo } from './role-identity.js';
import { ExternalActivityWriter, type ExternalActivity } from './external-activity.js';
import { prependRoleManual } from './role-manuals.js';
import { ROLE_TIERS } from './console-v3-contract.js';
import { assignmentPrompt, assignmentRules, MODEL_OVERRIDE_REASONS, VERIFY_LEVELS, type DelegateAssignment } from './delegate-assignment.js';
import { POLICY_SETTINGS_EVENT, registerExpertDelegationTool, sessionSettings, taskPolicyFromArgs, type PolicyToolAccess } from './policy-session.js';
import { CLEAN_EVAL_PRESET, CLEAN_EVAL_SELECTION, EVAL_TOOL_SETS, cleanEvalSelection, cleanEvalToolNames, verifyCleanEvalRoute, verifyCleanToolResult, type CleanEvalSelection } from './eval-clean-policy.js';
import { cpaModelAccount, isCpaClaudePool } from './cpa-account.js';

// The Cordis build erases its const enum, so external plugins must inline the typed value.
const ACTIVE_FIBER: FiberState.ACTIVE = 2;

/** Structural consumer types keep this plugin buildable against the preceding core release. */
interface DelegationRequest {
  continuationInstructions?: string; externalReadonlyTask?: boolean;
  prompt: string | readonly { type: 'text'; text: string }[];
  label: string; agentPreset?: string; externalProvider?: string; externalModel?: { model: string; effort?: string }; inheritContext: boolean; source: 'service'; delivery: 'parent';
  provider?: string; model?: string; reasoningEffort?: string;
  onActivity?: (activity: ExternalActivity) => void;
}
interface DelegationService {
  register(config: { provider: string; forkProvider: string; agentPreset: string; allowedAgentPresets: string[]; modelSelectionSettings: true; enforceHostModelPool: true; maxDepth?: number; externalProviders?: readonly string[]; validateRoute?(parent: Agent, route: ExactRoute, starting: boolean): void }, owner: Context): object;
  resolve(parent: Agent, request: DelegationRequest, policy: object, signal: AbortSignal): Promise<object>;
  start(spec: object, signal: AbortSignal, hooks?: { batchCallId?: ToolCallId; beforeChildStart?(child: Agent, signal: AbortSignal): Promise<void> }): Promise<{ childId: SessionId; result?: Promise<{ stopReason: string; modelReceipt?: ExternalModelReceipt; cleanup?: ExternalTaskRecord['cleanup'] }> }>;
}
class TargetUnavailable extends Error {
  constructor(route: ExactRoute, readonly code: 'route-unavailable' | 'route-no-longer-available', reason = 'is disabled or withdrawn') {
    super(`Delegation route ${route.provider}/${route.model} ${reason}.`);
  }
}
export interface DelegateToolOptions {
  externalProviders?: readonly string[];
  isCpaPool?(provider: string): boolean;
  externalModels?(): DelegationModel[];
  delegateTool?: boolean;
  legacyDelegateExpert?: boolean;
  cleanEvaluation?: boolean;
  routing(): unknown;
  modelRouting?(): RoutingResolution;
  manualDir?(): string | undefined;
  access?: PolicyToolAccess;
}
/**
 * @param role - The canonical role id or Manager position, not a caller-selected preset.
 * @param configured - Access from the selected snapshot; omit to use published role metadata.
 * @returns The deployment-owned preset, subject to the role's access ceiling.
 */
export function delegationPreset(role: ExpertRole | 'manager', configured?: RoleInfo['access']): string {
  return role === 'manager' ? 'manager' : roleAccess(role, configured) === 'read' ? 'subagent-readonly' : 'subagent';
}
/** Keep legacy deployment defaults while allowing the candidate's single dispatch entry. */
export function registerDelegationTools(ctx: Context, options: DelegateToolOptions): void {
  if (!options.delegateTool && options.legacyDelegateExpert !== false) registerExpertDelegationTool(ctx, options.routing, () => 'subagent', options.access, options.manualDir,
    options.modelRouting ? role => resolveRoleTier(options.modelRouting!(), role) : undefined);
  if (options.delegateTool) registerDelegateTool(ctx, options);
  // Restored evaluation sessions remain fail-closed even if dispatch is disabled.
  registerEvaluationIsolation(ctx);
  if (options.cleanEvaluation) registerCleanEvalTool(ctx, options);
}

function canDispatchEvaluation(agent: Agent): boolean {
  const { header } = agent.session;
  return header.agentPreset !== CLEAN_EVAL_PRESET && header.agentPreset !== 'subagent' && header.agentPreset !== 'subagent-readonly'
    && (header.origin !== 'subagent' || header.agentPreset === 'manager');
}

function registerEvaluationIsolation(ctx: Context): void {
  // The Host can load this plugin with prior native declarations as peers.
  Reflect.apply(ctx.on, ctx, ['agent/model-input-isolation', ({ agent }: { agent: Agent }, next: () => unknown) => {
    if (agent.session.header.agentPreset !== CLEAN_EVAL_PRESET) return next();
    const selection = cleanEvalSelection(agent.session);
    if (!selection) throw Object.assign(new Error('Clean evaluation must be created by delegate_eval without inherited history.'), { code: 'eval/not-admitted' });
    const parent = agent.session.header.parentSession;
    return {
      toolNames: cleanEvalToolNames(selection),
      admits(message: import('@deepseek-ai/dsh-llm').UserMessage) {
        const source = message.source;
        return message.content.length > 0 && (String(source.kind) === 'subagent-delegation' && 'senderSessionId' in source && source.senderSessionId === parent
          || source.kind === 'agent-message' && source.senderSessionId === parent && source.message?.kind === 'message');
      },
      validateRoute: (config: import('@deepseek-ai/dsh-llm').LlmCallConfig) => verifyCleanEvalRoute(selection, config),
      validateToolResult: verifyCleanToolResult,
    };
  }]);
  ctx.inject(['tools'], scope => {
    scope.on('agent/created', ({ agent }) => {
      const scoped = agent.ctx.get('tools');
      if (!scoped) return;
      if (agent.session.header.agentPreset === CLEAN_EVAL_PRESET) {
        agent.ctx.effect(() => scoped.restrictDynamic(name => {
          const selection = cleanEvalSelection(agent.session);
          return selection !== undefined && cleanEvalToolNames(selection).includes(name);
        }), 'VSP: clean evaluation tool authority');
      } else if (!canDispatchEvaluation(agent)) {
        agent.ctx.effect(() => scoped.restrictDynamic(name => name !== 'delegate_eval'), 'VSP: hide clean evaluation dispatch from workers');
      }
    }, { global: true });
  });
}

function registerCleanEvalTool(ctx: Context, options: DelegateToolOptions): void {
  ctx.inject(['tools', 'subagentDelegation'], scope => {
    const service = (scope.get as (name: string) => unknown)('subagentDelegation') as DelegationService;
    const assertRoute = (route: ExactRoute, starting: boolean) => {
      if (options.modelRouting && !routeEnabled(options.modelRouting().modelRouting, route)) {
        throw new TargetUnavailable(route, starting ? 'route-no-longer-available' : 'route-unavailable');
      }
    };
    const policy = service.register({ provider: 'spawn', forkProvider: 'fork', agentPreset: CLEAN_EVAL_PRESET,
      allowedAgentPresets: [CLEAN_EVAL_PRESET], modelSelectionSettings: true, enforceHostModelPool: true,
      validateRoute(_parent, route, starting) { assertRoute(route, starting); },
    }, scope);
    const tool = defineTool({
      name: 'delegate_eval',
      description: 'Start a clean model evaluation and receive its final reply asynchronously. It gets no system prompt or inherited context. Use send_message to the returned session ID for a follow-up in the same conversation.',
      parameters: {
        prompt: { type: 'string', required: true, description: 'Exact user message, including any leading or trailing whitespace' },
        provider: { type: 'string', required: true, description: 'Exact native provider from the Host model pool' },
        model: { type: 'string', required: true, description: 'Exact model ID for this provider; no model or channel substitution' },
        effort: { type: 'string', description: 'Supported reasoning effort; defaults to the selected model’s default' },
        tools: { type: 'string', enum: EVAL_TOOL_SETS, description: 'Default none; optionally web_search or web_search+web_fetch' },
        name: { type: 'string', description: 'Optional label for the session tree; not sent to the model' },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { sessionId: { type: 'string', required: true } } },
        render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }] },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent;
        if (!parent || !canDispatchEvaluation(parent)) throw Object.assign(new Error('Only Main and Manager may start a clean evaluation.'), { code: 'eval/unauthorized' });
        if (!args.prompt.trim() || !args.provider.trim() || !args.model.trim() || args.name !== undefined && !args.name.trim()) {
          throw Object.assign(new Error('Supply a nonblank prompt, provider, model and optional name.'), { code: 'eval/invalid-input' });
        }
        const route = options.access?.canonicalRoute?.({ provider: args.provider, model: args.model }) ?? { provider: args.provider, model: args.model };
        if (options.externalProviders?.includes(route.provider) || (options.isCpaPool ?? isCpaClaudePool)(route.provider) && !cpaModelAccount(route.model)) {
          throw Object.assign(new Error('Choose a native route with a fixed model ID; CPA Claude requires an explicit account model.'), { code: 'eval/inexact-route' });
        }
        assertRoute(route, false);
        const model = await scope.llm.resolveModelInfo(route.provider, route.model, exec.signal);
        if (args.effort !== undefined && !model.reasoning?.efforts.some(option => option.id === args.effort)) {
          throw Object.assign(new Error('The selected route does not support this effort.'), { code: 'eval/unsupported-effort' });
        }
        const effort = args.effort ?? model.reasoning?.defaultEffort;
        const selection: CleanEvalSelection = { ...route, ...(effort === undefined ? {} : { effort }), tools: args.tools ?? 'none' };
        const spec = await service.resolve(parent, { prompt: args.prompt, label: args.name ?? '测评 · 纯净', agentPreset: CLEAN_EVAL_PRESET,
          inheritContext: false, source: 'service', delivery: 'parent', ...route, ...(effort === undefined ? {} : { reasoningEffort: effort }),
        }, policy, exec.signal);
        // The native batch prompt adds working guidance. Each evaluation settles independently.
        const activation = await service.start(spec, exec.signal, { async beforeChildStart(child, signal) {
          await options.access?.ensure(child.session);
          signal.throwIfAborted();
          appendPluginRecord(child.session, CLEAN_EVAL_SELECTION, selection);
          if (cleanEvalToolNames(selection).some(name => child.ctx.get('tools')?.get(name, child) === undefined)) {
            throw Object.assign(new Error('The selected web tools are not mounted in the evaluation preset.'), { code: 'eval/tool-unavailable' });
          }
          if (!await scope.sessions.flush(child.session)) throw new Error('Clean evaluation selection could not be persisted.');
          signal.throwIfAborted();
        } });
        return { sessionId: activation.childId };
      },
    });
    scope.effect(() => scope.tools.register(tool), 'VSP: clean evaluation dispatch');
  });
}

/** Register the unified tool and capture Host permissions before matching Agents start. */
export function registerDelegateTool(ctx: Context, options: DelegateToolOptions): void {
  let registered: { service: DelegationService; policy: object } | undefined;
  ctx.inject(['subagentDelegation'], scope => {
    const service = (scope.get as (name: string) => unknown)('subagentDelegation') as DelegationService;
    const policy = service.register({ provider: 'spawn', forkProvider: 'fork', agentPreset: 'subagent', allowedAgentPresets: ['subagent', 'subagent-readonly', 'manager'], modelSelectionSettings: true, enforceHostModelPool: true, maxDepth: 2, ...(options.modelRouting ? { validateRoute(_parent: Agent, route: ExactRoute, starting: boolean) {
      if (!routeEnabled(options.modelRouting!().modelRouting, route)) throw new TargetUnavailable(route, starting ? 'route-no-longer-available' : 'route-unavailable');
    } } : {}), ...(options.externalProviders?.length ? { externalProviders: options.externalProviders } : {}) }, scope);
    registered = { service, policy };
    scope.effect(() => () => { if (registered?.policy === policy) registered = undefined; }, 'VSP: detach delegation service');
  });
  ctx.inject(['tools'], scope => {
    const activeProgress = new Set<ExternalActivityWriter>();
    scope.effect(() => () => {
      for (const progress of activeProgress) progress.finish();
      activeProgress.clear();
    }, 'VSP: stop external activity receipts');
    const tool = defineTool({
      name: 'delegate',
      description: 'Delegate one scoped task and receive its result asynchronously. Role and position determine working methods and available permissions; the Host selects a route that can carry out the task. Use send_message for follow-ups; completion is reported without polling.',
      parameters: {
        task: { type: 'string', required: true,
          description: 'Goal, scope, constraints and expected output. When inherit_context=true, the child sees completed prior turns only. Include the new instruction from the current turn without copying earlier turns.' },
        role: { type: 'string', description: 'Choose by the role handbook; defaults to Executor' },
        name: { type: 'string', description: 'Short Chinese task name shown in the tree' },
        files: { type: 'array', items: { type: 'string' }, description: 'Paths the child should read first; no extra access granted' },
        scope: { type: 'object', additionalProperties: false, properties: {
          write: { type: 'array', required: true, items: { type: 'string' } }, exclude: { type: 'array', required: true, items: { type: 'string' } },
        }, description: 'Workspace-relative write and exclude globs; write: [] means no project edits. Advisory, grants no access.' },
        stop_when: { type: 'array', items: { type: 'string' }, description: 'Observable completion or reporting conditions' },
        timebox_minutes: { type: 'number', description: 'Positive whole minutes for exploration; stop adding work and report when elapsed' },
        verify_level: { type: 'string', enum: VERIFY_LEVELS, description: 'Verification: none, targeted (default), or full after integration when explicitly assigned' },
        tier: { type: 'string', enum: ROLE_TIERS, description: 'Difficulty: fast for local work, standard for tradeoffs, hard for repeated blockers; omitted uses the configured default' },
        model: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, model: { type: 'string', required: true } }, description: 'Canonical model id; omit provider to select an enabled source for the same model, or specify provider to pin an exact route. Omit model to use the role recommendation.' },
        model_override_reason: { type: 'string', enum: MODEL_OVERRIDE_REASONS, description: 'Exactly one reason when model is specified, including model id alone or the same as recommended. It does not authorize substitution.' },
        effort: { type: 'string', description: 'Optional supported effort; a changed model uses its default when omitted' },
        inherit_context: { type: 'boolean',
          description: 'Seed a native child with turns completed before the current turn. The child keeps its own permissions. '
            + 'Use with role="executor-light" for quick follow-up lookups that rely on recent context. External ACP routes reject inherit_context=true.' },
        browser: { type: 'object', additionalProperties: false, properties: {
          mode: { type: 'string', enum: ['shared', 'isolated'] }, proxyProfile: { type: 'string' },
        }, description: 'Optional browser mode and named Host proxy for this native child task. Shared must be permitted for the role.' },
        fallback: { type: 'object', additionalProperties: false, properties: {
          allow: { type: 'boolean', required: true },
          routes: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true } } } },
          allow_channel: { type: 'boolean' }, cpa_failover: { type: 'string', enum: ['never', 'unavailable', 'always'] },
        }, description: 'Override only on explicit user instruction; omission inherits existing policy' },
        retry: { type: 'object', additionalProperties: false, properties: {
          mode: { type: 'string', enum: ['bounded', 'until-cancelled'] },
          maxRetries: { type: 'number' }, maxElapsedMs: { type: 'number' }, baseDelayMs: { type: 'number' }, maxDelayMs: { type: 'number' }, multiplier: { type: 'number' }, fallbackOnTransient: { type: 'boolean' },
        }, description: 'Override only on explicit user instruction; omission inherits existing policy' },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        subagentId: { type: 'string', required: true }, role: { type: 'string', required: true }, name: { type: 'string', required: true },
        assignment: { type: 'object', required: true, additionalProperties: true, properties: {} },
        ignoredNativePolicy: { type: 'array', items: { type: 'string', enum: ['fallback', 'retry'] } },
      } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (!exec.agent) throw new Error('Delegation requires a parent agent.');
        const active = registered;
        if (!active) throw new Error('The native subagentDelegation service is unavailable; delegation cannot start.');
        if (!args.task.trim() || args.name !== undefined && !args.name.trim()) throw new Error('Task and supplied name must be nonempty.');
        if (args.model && (!args.model.model.trim() || args.model.provider !== undefined && !args.model.provider.trim()) || args.effort !== undefined && !args.effort.trim()) throw new Error('Child route and effort overrides must be nonempty.');
        if ((args.model !== undefined) !== (args.model_override_reason !== undefined)) throw new Error('Supply exactly one model_override_reason with model, and omit it otherwise.');
        if (args.model?.provider && options.access?.canonicalRoute) {
          args = { ...args, model: options.access.canonicalRoute({ provider: args.model.provider, model: args.model.model }) };
        }
        const rules = assignmentRules(args);
        const resolution = options.modelRouting?.();
        const legacyRouting = resolution ? undefined : parseExpertRouting(options.routing());
        const role = args.role === 'manager' ? 'manager' : normalizeExpertRole(args.role ?? 'executor');
        const configured = resolution && role ? resolveRoleTier(resolution, role, args.tier) : undefined;
        if (!role || resolution && !configured) throw new Error('Unknown configured expert role.');
        const nativeOnly = role === 'manager' || args.browser !== undefined;
        const tier = configured?.tier ?? args.tier ?? 'standard';
        const name = args.name ?? [...args.task.split(/\r?\n/u)[0]!.trim()].slice(0, 24).join('');
        const recommendation = legacyRouting && role !== 'manager' ? expertDelegation(legacyRouting, role).route : undefined;
        const roleRoute = configured?.mode === 'route' ? configured : undefined;
        const effectiveAccess = roleAccess(role, configured?.access);
        const routingRevision = (value: RoutingResolution) => value.settingsRevision ?? createHash('sha256').update(JSON.stringify([value.expertRouting, value.modelRouting])).digest('hex');
        const settingsRevision = resolution ? routingRevision(resolution) : createHash('sha256').update(JSON.stringify(legacyRouting)).digest('hex');
        const assertCurrentRouting = () => {
          const current = options.modelRouting?.();
          if (current && routingRevision(current) !== settingsRevision) {
            throw Object.assign(new Error('Routing settings changed before delegation started. Check the updated recommendations and retry.'), { code: 'routing-changed' });
          }
        };
        const batch = exec.callId && exec.callId === exec.rootCallId ? { batchCallId: exec.callId } : {};
        let route: ExactRoute | undefined = args.model?.provider ? { provider: args.model.provider, model: args.model.model } : recommendation;
        let recommendedModel = roleRoute?.model;
        let automaticModel = resolution && !args.model?.provider ? args.model?.model ?? recommendedModel : undefined;
        let configuredEffort = recommendation?.effort ?? roleRoute?.effort ?? null;
        const sameLogicalModel = (selected: ExactRoute | undefined): boolean => {
          if (!args.model) return true;
          if (resolution && recommendedModel) {
            const selectedModel = selected ? identifyModel(resolution.modelRouting, selected)?.model : canonicalModelId(resolution.modelRouting, args.model.model);
            return selectedModel === recommendedModel;
          }
          return !!recommendation && recommendation.model === args.model.model && recommendation.provider === args.model.provider;
        };
        const pool: { enabled: boolean; allowedModels: readonly ExactRoute[] } | undefined = (route || automaticModel) ? scope.get('subagentModelSelection')?.current() : undefined;
        if (pool && !pool.enabled) throw new Error('Child model selection is disabled by the current Host settings.');
        const admitted = (candidate: ExactRoute) => !pool || pool.allowedModels.some(model => model.provider === candidate.provider && model.model === candidate.model);
        if (resolution && automaticModel) {
          const providers = new Set(scope.llm.listProviders().map(provider => provider.id));
          const native = new Map<string, Awaited<ReturnType<typeof scope.llm.listModels>>>();
          const list = async (provider: string) => {
            if (!native.has(provider)) native.set(provider, await scope.llm.listModels(provider).catch(() => []));
            return native.get(provider)!;
          };
          const efforts = async (provider: string, model: string): Promise<string[]> => {
            try { return (await scope.llm.resolveModelInfo(provider, model, exec.signal)).reasoning?.efforts.map(effort => effort.id) ?? []; }
            catch { exec.signal.throwIfAborted(); return []; }
          };
          const external = options.externalModels?.() ?? [];
          if (!args.model && roleRoute && resolution.modelRouting.catalog) {
            const available = [...external, ...(await Promise.all([...providers].map(async provider => Promise.all((await list(provider)).map(async model => ({
              provider, model: model.id, efforts: roleRoute.effort ? await efforts(provider, model.id) : [],
            })))))).flat()];
            automaticModel = recommendedModel = recommendModel(resolution.modelRouting, automaticModel, roleRoute, available.filter(admitted), nativeOnly);
          }
          route = undefined;
          const settings = sessionSettings(exec.agent.session);
          const allowModelFallback = !args.model && args.effort === undefined;
          const candidates = planModelSources(resolution, { provider: '', model: '' }, {
            model: automaticModel, role, tier, nativeOnly, preferNative: role !== 'manager' && args.inherit_context === true,
            ...(pool ? { available: pool.allowedModels } : {}),
            session: {
              ...settings,
              allowFallback: allowModelFallback && (args.fallback?.allow ?? settings.allowFallback) !== false,
              retry: args.retry ?? settings.retry,
              allowChannelFallback: undefined,
            },
            allowExternalModelFallback: allowModelFallback && settings.allowFallback !== false && settings.retry?.mode !== 'until-cancelled',
          });
          let lastLock: unknown;
          for (const candidate of candidates) {
            if (!admitted(candidate)) continue;
            const strictEffort = args.effort ?? (candidate.canonicalModel === canonicalModelId(resolution.modelRouting, automaticModel) && sameLogicalModel(candidate) ? configuredEffort : null);
            try { await scope.get('conversationRouteGuard')?.validate(exec.agent.session.id, candidate, 'inference', exec.signal); }
            catch (error) {
              if (!(error && typeof error === 'object' && 'code' in error && error.code === 'session/route-locked')) throw error;
              lastLock = error; continue;
            }
            exec.signal.throwIfAborted();
            if (candidate.execution === 'external') {
              const model = external.find(model => model.provider === candidate.provider && model.model === candidate.model);
              if (model && options.externalProviders?.includes(candidate.provider)
                && (effectiveAccess !== 'read' || model.readonlyRoles === 'trust-instructions')
                && (strictEffort == null || model.efforts.includes(strictEffort))) { route = candidate; break; }
              continue;
            }
            if (!providers.has(candidate.provider)) continue;
            const models = await list(candidate.provider);
            exec.signal.throwIfAborted();
            if (models.some(model => model.id === candidate.model) && (!strictEffort || (await efforts(candidate.provider, candidate.model)).includes(strictEffort))) { route = candidate; break; }
          }
          if (!route) throw lastLock ?? new Error(args.effort ? 'Requested effort is not supported by any available permitted source.' : `Model "${automaticModel}" has no available permitted source in the current Host model pool.`);
          if (identifyModel(resolution.modelRouting, route)?.model !== canonicalModelId(resolution.modelRouting, automaticModel)) configuredEffort = null;
        } else if (args.model && !args.model.provider) throw new Error('Unknown model or no permitted source.');
        if (route && resolution && !routeEnabled(resolution.modelRouting, route)) throw new TargetUnavailable(route, 'route-unavailable');
        const dispatch = route && (args.model ? route : options.access?.nativeRoute?.(exec.agent.session, route) ?? route);
        if (dispatch && !admitted(dispatch)) throw new TargetUnavailable(dispatch, 'route-unavailable', 'is not in the current Host model pool');
        const effort = args.effort ?? (sameLogicalModel(dispatch) ? configuredEffort : null);
        // An inheriting Manager leaves route selection to the native service.
        const external = options.externalProviders?.includes(dispatch?.provider ?? '') ?? false;
        const manual = role === 'manager' || !external ? '' : prependRoleManual('', role, options.manualDir?.());
        const files = args.files?.length ? `先读这些文件：\n${args.files.map(path => `- ${path}`).join('\n')}\n\n` : '';
        const assignment: DelegateAssignment = {
          role, tier, ...rules,
          recommended: roleRoute && recommendedModel ? { model: recommendedModel, effort: roleRoute.effort }
            : recommendation ? { provider: recommendation.provider, model: recommendation.model, effort: recommendation.effort }
              : { mode: 'inheritParent' },
          ...(args.model ? { requested: args.model, overrideReason: args.model_override_reason! } : {}),
          ...(args.effort === undefined ? {} : { effortOverride: args.effort }),
          effectiveEffort: effort, settingsRevision, attemptId: randomUUID(),
          ...(args.browser === undefined ? {} : { browser: args.browser }),
        };
        const taskPrompt = () => [
          { type: 'text' as const, text: files + manual + assignmentPrompt(assignment) },
          { type: 'text' as const, text: args.task },
        ];
        const checkNativeEffort = async (target: ExactRoute, signal: AbortSignal, selectedEffort = effort) => {
          const info = await scope.llm.resolveModelInfo(target.provider, target.model, signal);
          if (selectedEffort !== null && !info.reasoning?.efforts.some(option => option.id === selectedEffort)) throw new Error(`Unsupported effort ${selectedEffort} for the selected route.`);
          return selectedEffort ?? info.reasoning?.defaultEffort ?? null;
        };
        const validateBrowser = () => {
          if (args.browser === undefined) return;
          if (external) throw new Error('External ACP tasks do not receive the DSH browser tools.');
          const policy = (scope.get as (name: string) => object | undefined)('privateBrowserTaskPolicy') as
            { validate(role: string, readOnly: boolean, browser: typeof args.browser): void } | undefined;
          if (!policy) throw new Error('DSH task browser policy is not loaded.');
          policy.validate(role, effectiveAccess === 'read', args.browser);
        };
        validateBrowser();
        if (external) {
          if (!args.model && recommendation?.provider === dispatch!.provider && recommendation.model === dispatch!.model && (recommendation.fallback || recommendation.onUnavailable === 'fallback')) throw new Error('External ACP routes cannot apply native role fallback policies.');
          for (const field of ['agent_preset', 'agentPreset', 'agentOptions', 'backend', 'cwd', 'outputSchema']) if (Object.hasOwn(args, field)) throw new Error(`External ACP delegation does not support ${field}.`);
          const validateExternalSelection = () => {
            const catalog = options.externalModels?.() ?? [];
            assertExternalTask(role, args, dispatch!, catalog, effectiveAccess);
            if (effort !== null && !catalog.find(model => model.provider === dispatch!.provider && model.model === dispatch!.model)?.efforts.includes(effort)) throw new Error(`Unsupported external effort ${effort}.`);
          };
          validateExternalSelection();
          const legacyRoot = (scope as Context & { root?: Pick<Context, 'sessions'> }).root;
          const sessions = (scope[Context.root] ?? legacyRoot ?? ctx).sessions;
          const logger = scope.logger('vsp-providers');
          const parent = sessions.get(SessionId(exec.agent.session.id));
          if (!parent) throw new Error('The parent Session is unavailable; external delegation cannot persist its receipt.');
          const progress = new ExternalActivityWriter(undefined, () => scope.fiber.state === ACTIVE_FIBER);
          const externalReadonlyTask = effectiveAccess === 'read';
          const prompt = taskPrompt();
          activeProgress.add(progress);
          let activation: Awaited<ReturnType<DelegationService['start']>>;
          try {
            const spec = await active.service.resolve(exec.agent, { ...(externalReadonlyTask ? { continuationInstructions: '本轮仍只做阅读和分析，请勿改动文件或环境。' } : {}), externalReadonlyTask, onActivity: activity => progress.update(activity), prompt, label: name, inheritContext: false, source: 'service', delivery: 'parent', externalProvider: dispatch!.provider, externalModel: { model: dispatch!.model, ...(effort == null ? {} : { effort }) } }, active.policy, exec.signal);
            assertCurrentRouting();
            validateExternalSelection();
            activation = await active.service.start(spec, exec.signal, batch);
          } catch (error) { activeProgress.delete(progress); progress.finish(); throw error; }
          const record: ExternalTaskRecord = { childId: activation.childId, provider: dispatch!.provider, model: dispatch!.model, ...(effort == null ? {} : { effort }), role, name, assignment, at: Date.now(), status: 'running', ...progress.latest };
          const settle = async (result?: Awaited<NonNullable<typeof activation.result>>) => {
            activeProgress.delete(progress);
            const activity = progress.finish();
            try {
              recordExternalTask(parent, { ...record, ...activity, at: Date.now(), status: !result || result.modelReceipt?.permissionDenied || result.cleanup?.status === 'failed' ? 'error' : result.stopReason === 'completed' ? 'completed' : result.stopReason === 'aborted' ? 'cancelled' : 'error', ...(result?.modelReceipt ? { modelReceipt: result.modelReceipt } : {}), ...(result?.cleanup ? { cleanup: result.cleanup } : {}) });
              if (!await sessions.flush(parent)) throw new Error('External receipt persistence failed.');
            } catch (error) {
              try { logger.warn('External ACP receipt could not be persisted: %s', error instanceof Error ? error.message : 'unknown failure'); }
              catch (_reportError) { /* A failed log exporter must not reject detached settlement. */ }
            }
          };
          void activation.result?.then(settle, () => settle());
          try {
            recordExternalTask(parent, record);
            if (activation.result) progress.publish(async activity => {
              recordExternalTask(parent, { ...record, ...activity, at: Date.now() });
              if (!await sessions.flush(parent)) throw new Error('External activity persistence failed.');
            }, error => logger.warn('External activity persistence failed: %s', String(error)));
            if (!await sessions.flush(parent)) throw new Error('External delegation was accepted but its parent receipt could not be persisted; inspect the child before retrying.');
          } finally {
            if (!activation.result) { activeProgress.delete(progress); progress.finish(); }
          }
          const ignoredNativePolicy = (['fallback', 'retry'] as const).filter(field => args[field] !== undefined);
          return { subagentId: activation.childId, role, name, assignment, ...(ignoredNativePolicy.length ? { ignoredNativePolicy } : {}) };
        }
        const taskPolicy: import('./fallback-policy.js').SessionPolicy = {
          ...(resolution ? {} : roleRoutePolicy(recommendation)),
          ...taskPolicyFromArgs({ retry_policy: args.retry, allow_fallback: args.fallback?.allow, fallback_routes: args.fallback?.routes, allow_channel_fallback: args.fallback?.allow_channel }),
          ...(args.fallback?.cpa_failover === undefined ? {} : { cpaFailover: args.fallback.cpa_failover }),
        };
        if (args.model) {
          taskPolicy.allowFallback = args.fallback?.allow ?? false;
          taskPolicy.allowChannelFallback = args.fallback?.allow_channel ?? false;
          taskPolicy.routes = args.fallback?.routes ?? [];
        }
        if (taskPolicy.routes?.length) {
          if (!options.access) throw new Error('Fallback route validation is unavailable.');
          if (options.access.canonicalRoute) taskPolicy.routes = taskPolicy.routes.map(options.access.canonicalRoute);
          const child = { id: 'pending-delegation', header: { origin: 'subagent', parentSession: exec.agent.session.id } };
          await (args.model && options.access.validateExact ? options.access.validateExact(child, taskPolicy.routes) : options.access.validate(child, taskPolicy.routes));
        }
        if (resolution && route) {
          taskPolicy.explicitProvider = args.model !== undefined;
          const modelId = args.model && !args.model.provider ? args.model.model : identifyModel(resolution.modelRouting, route)?.model;
          if (modelId !== undefined) taskPolicy.modelId = modelId;
        }
        if (args.model && dispatch) {
          taskPolicy.explicitProvider = true;
          taskPolicy.intentRoute = { provider: dispatch.provider, model: dispatch.model };
        }
        if (dispatch) await checkNativeEffort(dispatch, exec.signal);
        const spec = await active.service.resolve(exec.agent, {
          prompt: taskPrompt(), label: name, agentPreset: delegationPreset(role, effectiveAccess), inheritContext: args.inherit_context ?? false, source: 'service', delivery: 'parent',
          ...(dispatch === undefined ? {} : { provider: dispatch.provider, model: dispatch.model }),
          ...(effort == null ? {} : { reasoningEffort: effort }),
        }, active.policy, exec.signal);
        assertCurrentRouting();
        const activation = await active.service.start(spec, exec.signal, {
          ...batch,
          async beforeChildStart(child, signal) {
            signal.throwIfAborted();
            await options.access?.ensure(child.session);
            const selected = child.options, target = dispatch ?? (selected?.provider && selected.model ? { provider: selected.provider, model: selected.model } : undefined);
            if (target) assignment.effectiveEffort = await checkNativeEffort(target, signal, effort ?? selected?.reasoningEffort ?? null);
            assertCurrentRouting();
            validateBrowser();
            appendPluginRecord(child.session, 'plugin:vsp/policy-identity', { role, assignment, source: 'delegation' });
            appendPluginRecord(child.session, POLICY_SETTINGS_EVENT, taskPolicy);
            if (!await scope.sessions.flush(child.session)) throw new Error('Delegation identity and task policy could not be persisted.');
            assertCurrentRouting();
            signal.throwIfAborted();
          },
        });
        return { subagentId: activation.childId, role, name, assignment };
      },
    });
    const tools = scope.get('tools') as { register(tool: ToolDefinition): () => void };
    scope.effect(() => tools.register(tool), 'VSP: unified delegate tool');
  });
}
