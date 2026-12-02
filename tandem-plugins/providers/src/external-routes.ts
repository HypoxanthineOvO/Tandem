/** External agents are subagent backends, never native LLM adapters. */
import { roleAccess, type RoleInfo } from './role-identity.js';
import type { Context } from '@deepseek-ai/cordis';
import type { DelegationModel } from './delegation.js';
import type {} from '@deepseek-ai/dsh-subagent';
export const AGY_PROVIDER = 'agy-acp';
/** Read the live backend-owned catalog. Strict admission rejects a missing configured backend. */
export function externalRouteCatalog(ctx: Context, providers: readonly string[], requireRegistered = false): DelegationModel[] {
  const runtime = ctx.get('subagents') as { getProvider(id: string): { capabilities: { externalModel?: boolean }; externalReadonlyRoles?: 'reject' | 'trust-instructions'; externalModels?: readonly { id: string; name: string; efforts: readonly string[] }[] } | undefined } | undefined;
  return providers.flatMap(id => {
    const provider = runtime?.getProvider(id);
    if (!provider?.capabilities.externalModel) {
      if (requireRegistered) throw new Error(`vsp-providers.externalProviders: ACP backend "${id}" is not registered`);
      return [];
    }
    return (provider.externalModels ?? []).map(model => ({ provider: id, model: model.id, name: `${model.name} · ACP`, efforts: [...model.efforts], readonlyRoles: provider.externalReadonlyRoles ?? 'reject', execution: 'external' as const, catalogSource: 'configured' as const }));
  });
}
/**
 * @param role - The role or position the task runs as.
 * @param args - Delegation options. ACP rejects native session inheritance and ignores fallback and retry.
 * @param route - The exact external route.
 * @param models - The current external model catalog.
 * @param configured - Access from the selected snapshot; omit to use published role metadata.
 * @throws If the backend cannot accept the task with its required authority and policy.
 */
export function assertExternalTask(role: string, args: { inherit_context?: boolean; fallback?: unknown; retry?: unknown }, route: { provider: string; model: string }, models: readonly DelegationModel[], configured?: RoleInfo['access']): void {
  if (role === 'manager') throw new Error('External ACP Manager delegation is prohibited. Choose a native provider for Manager tasks.');
  if (args.inherit_context) throw new Error(
    `External ACP route "${route.provider}/${route.model}" cannot inherit DSH conversation history. Omit inherit_context or choose a native provider. For a lightweight lookup that needs prior turns, use role="executor-light" with inherit_context=true. To keep role="${role}", omit inherit_context and include the relevant context in task.`,
  );
  if (roleAccess(role, configured) === 'read' && !models.some(model => model.provider === route.provider && model.model === route.model && model.readonlyRoles === 'trust-instructions')) throw new Error('External ACP read-only roles are prohibited unless provider readonlyRoles: trust-instructions; no OS sandbox guarantee.');
  if (!models.some(model => model.provider === route.provider && model.model === route.model)) throw new Error(`Unknown external route ${route.provider}/${route.model}.`);
}
