/** Durable model and tool selection for clean evaluation sessions. */
import { LlmError } from '@deepseek-ai/dsh-llm';
import type { LlmCallConfig, ToolResultMessage } from '@deepseek-ai/dsh-llm';
import type { PolicySession } from './policy-session.js';

export const CLEAN_EVAL_PRESET = 'eval-clean';
export const CLEAN_EVAL_SELECTION = 'plugin:vsp/eval-clean' as const;
export const EVAL_TOOL_SETS = ['none', 'web_search', 'web_search+web_fetch'] as const;
export type EvalToolSet = typeof EVAL_TOOL_SETS[number];
export interface CleanEvalSelection {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  readonly tools: EvalToolSet;
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap { 'plugin:vsp/eval-clean': CleanEvalSelection }
}

/** Require an intact external-data envelope on successful results. */
export function verifyCleanToolResult(tool: string, message: ToolResultMessage): void {
  const block = message.content[0];
  if (message.content.length === 1 && block?.type === 'text') {
    try {
      const result: unknown = JSON.parse(block.text);
      if (result !== null && typeof result === 'object' && 'kind' in result && result.kind === tool
        && 'source' in result && result.source === 'external_web' && 'truncated' in result && typeof result.truncated === 'boolean') return;
    } catch (_invalidDataEnvelope) {
      // An incompatible renderer must never deliver its ordinary guided prose.
    }
  }
  throw LlmError.fromFailure({ message: 'The selected web tool did not return evaluation data. Verify the eval-clean preset resultFormat.', code: 'EVAL_TOOL_FORMAT' });
}

const toolNames: Record<EvalToolSet, readonly string[]> = {
  none: [], web_search: ['web_search'], 'web_search+web_fetch': ['web_search', 'web_fetch'],
};

/** Resolve allowed tool names from the persisted evaluation selection. */
export function cleanEvalToolNames(selection: CleanEvalSelection): readonly string[] {
  return toolNames[selection.tools];
}

/** Read the creation-time selection from this session only, including after cold resume. */
export function cleanEvalSelection(session: PolicySession): CleanEvalSelection | undefined {
  const header = session.header;
  if (header?.agentPreset !== CLEAN_EVAL_PRESET || header.origin !== 'subagent' || !header.parentSession || header.isSeeded) return;
  const events = session.ownEvents?.() ?? session.snapshotEvents?.().slice(session.inheritedEventCount ?? 0) ?? [];
  const selected = events.find(event => event.type === CLEAN_EVAL_SELECTION)?.data;
  if (!selected || typeof selected !== 'object' || !('provider' in selected) || !('model' in selected) || !('tools' in selected)) return;
  const { provider, model, tools } = selected;
  const effort = 'effort' in selected ? selected.effort : undefined;
  const toolSet = EVAL_TOOL_SETS.find(choice => choice === tools);
  if (typeof provider === 'string' && provider && typeof model === 'string' && model && toolSet
      && (effort === undefined || typeof effort === 'string' && effort)) {
    return { provider, model, tools: toolSet, ...(effort === undefined ? {} : { effort }) };
  }
}

/** Reject a route or effort change, including a newly introduced default. */
export function verifyCleanEvalRoute(selection: CleanEvalSelection, config: LlmCallConfig): void {
  if (config.provider !== selection.provider || config.model !== selection.model || config.reasoningEffort !== selection.effort) {
    throw LlmError.fromFailure({ message: 'Clean evaluation cannot substitute its selected provider, model, or effort. Start a new evaluation to use changed defaults.', code: 'EVAL_ROUTE_CHANGED' });
  }
}
