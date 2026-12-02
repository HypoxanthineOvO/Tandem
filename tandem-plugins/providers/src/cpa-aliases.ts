import { isCpaClaudePool } from './cpa-account.js';
import { modelDisplayName } from './model-display-name.js';
import { cpaBaseModel, cpaModelAccount } from './cpa-account.js';
/** Metadata-only CPA aliases for catalog-driven entry points (Teams/native Subagent preflight).
 * No adapter is replaced, no credential is read and no account is selected here.
 * The exact prefixed dispatch is still admitted by provider-policy before prepareCall.
 */
import type { Context } from '@deepseek-ai/cordis';
interface CatalogModel { provider: string; id: string; name: string; inputModalities?: readonly string[]; [key: string]: unknown }
interface ResolvedModel extends CatalogModel {
  context?: { contextWindow: number; [key: string]: unknown };
  reasoning?: { efforts: readonly { id: string; [key: string]: unknown }[]; defaultEffort?: string; [key: string]: unknown };
}
export interface CpaAliasRuntime {
  listModels(provider: string): Promise<CatalogModel[]>;
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<ResolvedModel>;
}
const base = cpaBaseModel;
const isAlias = (model: string) => /^claude-[a-zA-Z0-9._-]+$/.test(model);
function aliasName(model: string) { return `${modelDisplayName(model)} · CPA 自动分配`; }
export function installCpaCatalogAliases(runtime: CpaAliasRuntime, isCpaPool = isCpaClaudePool): () => void {
  const originalList = runtime.listModels, originalResolve = runtime.resolveModelInfo;
  const listDescriptor = Object.getOwnPropertyDescriptor(runtime, 'listModels'), resolveDescriptor = Object.getOwnPropertyDescriptor(runtime, 'resolveModelInfo');
  const list: CpaAliasRuntime['listModels'] = async function(this: CpaAliasRuntime, provider) {
    const models = await originalList.call(this, provider);
    if (!isCpaPool(provider)) return models;
    const result = [...models], known = new Set(models.map(model => model.id));
    for (const model of models) if ((cpaModelAccount(model.id) && isAlias(base(model.id))) && !known.has(base(model.id))) {
      known.add(base(model.id));
      const peers = models.filter(peer => base(peer.id) === base(model.id));
      const modalities = peers.every(peer => peer.inputModalities !== undefined) ? model.inputModalities?.filter(mode => peers.every(peer => peer.inputModalities!.includes(mode))) : undefined;
      result.push({ provider, id: base(model.id), name: aliasName(base(model.id)), ...(modalities ? { inputModalities: modalities } : {}) });
    }
    return result;
  };
  const resolve: CpaAliasRuntime['resolveModelInfo'] = async function(this: CpaAliasRuntime, provider, model, signal) {
    signal?.throwIfAborted();
    if (!isCpaPool(provider) || !isAlias(model)) return originalResolve.call(this, provider, model, signal);
    const models = await originalList.call(this, provider);
    if (models.some(entry => entry.id === model)) return originalResolve.call(this, provider, model, signal);
    const peers = models.filter(entry => Boolean(cpaModelAccount(entry.id)) && base(entry.id) === model);
    if (!peers.length) return originalResolve.call(this, provider, model, signal);
    const infos = await Promise.all(peers.map(peer => originalResolve.call(this, provider, peer.id, signal)));
    signal?.throwIfAborted();
    const first = infos[0]!;
    const modalities = infos.every(info => info.inputModalities !== undefined) ? first.inputModalities?.filter(mode => infos.every(info => info.inputModalities!.includes(mode))) : undefined;
    const efforts = first.reasoning?.efforts.filter(effort => infos.every(info => info.reasoning?.efforts.some(item => item.id === effort.id)));
    const defaultEffort = first.reasoning?.defaultEffort && infos.every(info => info.reasoning?.defaultEffort === first.reasoning!.defaultEffort) && efforts?.some(effort => effort.id === first.reasoning!.defaultEffort) ? first.reasoning.defaultEffort : undefined;
    const windows = infos.every(info => info.context?.contextWindow) ? infos.map(info => info.context!.contextWindow) : [];
    const caps = infos.every(info => typeof info.defaultMaxTokens === 'number' && Number.isSafeInteger(info.defaultMaxTokens) && info.defaultMaxTokens > 0) ? infos.map(info => info.defaultMaxTokens as number) : [];
    const systemPromptUpdate = infos.every(info => info.systemPromptUpdate === 'in-history') ? 'in-history' : undefined;
    const toolUpdate = infos.every(info => info.toolUpdate === 'in-history') ? 'in-history' : infos.every(info => info.toolUpdate === 'in-history' || info.toolUpdate === 'addition-only') ? 'addition-only' : undefined;
    return { provider, id: model, name: aliasName(model),
      ...(typeof first.description === 'string' && infos.every(info => info.description === first.description) ? { description: first.description } : {}),
      ...(modalities ? { inputModalities: modalities } : {}),
      ...(efforts?.length ? { reasoning: { efforts, ...(defaultEffort ? { defaultEffort } : {}) } } : {}),
      ...(windows.length ? { context: { contextWindow: Math.min(...windows) } } : {}),
      ...(caps.length ? { defaultMaxTokens: Math.min(...caps) } : {}),
      ...(systemPromptUpdate ? { systemPromptUpdate } : {}), ...(toolUpdate ? { toolUpdate } : {}),
    };
  };
  runtime.listModels = list; runtime.resolveModelInfo = resolve;
  return () => {
    // Do not clobber an owner's later replacement. Normal HMR disposes this layer before reinstalling it.
    // Cordis returns a freshly bound function at each get; compare the installed own descriptor, not getter results.
    if (Object.getOwnPropertyDescriptor(runtime, 'listModels')?.value === list) {
      if (listDescriptor) Object.defineProperty(runtime, 'listModels', listDescriptor); else Reflect.deleteProperty(runtime, 'listModels');
    }
    if (Object.getOwnPropertyDescriptor(runtime, 'resolveModelInfo')?.value === resolve) {
      if (resolveDescriptor) Object.defineProperty(runtime, 'resolveModelInfo', resolveDescriptor); else Reflect.deleteProperty(runtime, 'resolveModelInfo');
    }
  };
}
export function registerCpaCatalogAliases(ctx: Context, isCpaPool = isCpaClaudePool): void {
  // This DSH release has no catalog waterfall/decorator API. The smallest reversible public-method bridge also covers upstream preflight callers.
  ctx.effect(() => installCpaCatalogAliases(ctx.llm as unknown as CpaAliasRuntime, isCpaPool), 'VSP: metadata-only automatic CPA aliases');
}
