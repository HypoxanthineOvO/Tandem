/** Model-only selection resolves source order, while an explicit source remains an exact pair. */
import type { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import { identifyModel, type RoutingResolution, type ExactRoute } from './model-routing.js';

export interface ModelIntentSelection extends ExactRoute { reasoningEffort?: string; explicitProvider?: boolean; modelId?: string }
export interface ModelIntentRequest extends ModelIntentSelection { sessionId: string; ifSelectionRevision?: number; ifConstraintRevision?: string; requestId?: string }
/** Resolve the legacy picker request and send one compound intent to the native selector. */
export async function selectModelIntent(ctx: Context, input: unknown, signal: AbortSignal): Promise<{ selected: ModelIntentSelection }> {
  const data = input as Partial<ModelIntentRequest> | null;
  if (!data || typeof data.sessionId !== 'string' || typeof data.provider !== 'string' || typeof data.model !== 'string' || data.explicitProvider !== undefined && typeof data.explicitProvider !== 'boolean' || data.reasoningEffort !== undefined && typeof data.reasoningEffort !== 'string') throw new Error('Invalid model intent.');
  if (data.modelId !== undefined && typeof data.modelId !== 'string') throw new Error('Invalid canonical model identity.');
  const { modelId } = data;
  const service = (ctx.get as (name: string) => unknown)('sessionController') as {
    selectModel(input: { sessionId: string; selection: ModelIntentSelection; ifSelectionRevision?: number; ifConstraintRevision?: string; requestId?: string }, signal: AbortSignal): Promise<{ selected: ModelIntentSelection }>;
  } | undefined;
  if (!service) throw new Error('Native model selection is unavailable.');
  signal.throwIfAborted();
  const { ifSelectionRevision, ifConstraintRevision, requestId } = data;
  if (ifSelectionRevision !== undefined && (!Number.isSafeInteger(ifSelectionRevision) || ifSelectionRevision < 0)
    || ifConstraintRevision !== undefined && typeof ifConstraintRevision !== 'string'
    || requestId !== undefined && (typeof requestId !== 'string' || !requestId || requestId.length > 128)) throw new Error('Invalid model selection revision or request identity.');
  return service.selectModel({ sessionId: SessionId(data.sessionId), ifSelectionRevision, ifConstraintRevision, requestId, selection: {
    provider: data.provider, model: data.model, ...(data.reasoningEffort === undefined ? {} : { reasoningEffort: data.reasoningEffort }),
    ...(modelId === undefined ? {} : { modelId }), explicitProvider: data.explicitProvider === true,
  } }, signal);
}
