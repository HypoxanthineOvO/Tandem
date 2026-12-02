import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-subagent';
import { inspectAgentRuntime, type RuntimeDependencies } from './agent-runtime.js';

export function defineAgentRuntimeTool(deps: RuntimeDependencies) {
  return defineTool({
    name: 'agent_runtime',
    description: 'Read actual model/provider/account/effort, status, role, recent progress and timestamped route changes for this session and its descendants. '
      + 'Check this read-only tool before reporting actual routing or fallback. Configured parameters express intent. Report unverified when actual is absent. '
      + 'History keeps the last two records per session. historyTruncated marks a partial audit. Empty history does not establish that no fallback occurred. Omit session_ids for the tree and paginate with offset and nextOffset.',
    parameters: {
      session_ids: { type: 'array', items: { type: 'string' }, description: 'Optional exact session IDs belonging to yourself or your descendants (1–16). Omit for the whole tree.' },
      offset: { type: 'integer', description: 'Zero-based page offset, default 0. Continue with returned nextOffset.' },
      limit: { type: 'integer', description: 'Maximum sessions in this page, 1–16; default 8. Output may return fewer to bound size.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) { return JSON.stringify(await inspectAgentRuntime(deps, exec.agent?.session.id, args, exec.signal)); },
  });
}
export function registerAgentRuntimeTool(ctx: Context, readVisibility: RuntimeDependencies['readVisibility'], readExternal?: RuntimeDependencies['readExternal']): void {
  ctx.inject(['tools', 'subagents'], scope => {
    const tools = scope.get('tools') as unknown as { register(tool: ToolDefinition): unknown };
    const subagents = scope.get('subagents') as unknown as { listDescendants(id: SessionId, signal?: AbortSignal): ReturnType<RuntimeDependencies['listDescendants']> };
    tools.register(defineAgentRuntimeTool({
      listDescendants: (id, signal) => subagents.listDescendants(id as SessionId, signal),
      async readHeader(id, signal) {
        const sessionId = id as SessionId;
        const live = scope.get('sessions')?.get(sessionId);
        if (live) return live.header;
        const persistence = scope.get('sessionPersistence');
        const stored = await persistence?.stat(sessionId, { signal });
        return scope.get('sessions')?.get(sessionId)?.header
          ?? (scope.get('sessionPersistence')?.identity === persistence?.identity ? stored?.header : undefined);
      },
      readVisibility,
      ...(readExternal ? { readExternal } : {}),
    }));
  });
}
