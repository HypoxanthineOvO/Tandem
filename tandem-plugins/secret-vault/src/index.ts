import type { Context } from '@deepseek-ai/cordis'
import type { Disposer } from './contract/common.ts'
import type { VaultHost } from './contract/modules.ts'
import { createUnavailableAiApi, createUnavailableUserApi, notReadyStatus } from './scaffold.ts'
import { mountDaemonVault, type DaemonVaultConfig } from './daemon/runtime.ts'

export { DaemonVaultClient, MAX_FRAME_BYTES, callUnixJsonRpc, defaultSocketPath, sanitizeCaller, type VaultClientLike } from './daemon/rpc.ts'
export { PassBridgeCompatClient, defaultPassbridgeSocketPath } from './daemon/passbridge.ts'
export { mountDaemonVault, DAEMON_PROMPT_GUIDANCE, type DaemonVaultConfig } from './daemon/runtime.ts'
export { createDaemonVaultTools, VAULT_TOOL_NAMES, VAULT_GET_DESCRIPTION, VAULT_LIST_DESCRIPTION } from './daemon/tools.ts'

export const name = 'secret-vault'
export const inject: string[] = []
export type Config =
  | { mode: 'skeleton' }
  | DaemonVaultConfig

export interface RegistrationHooks {
  tools?: (ctx: Context, host: VaultHost) => Disposer
  commands?: (ctx: Context, host: VaultHost) => Disposer
  userRpc?: (ctx: Context, host: VaultHost) => Disposer
  publication?: (ctx: Context, host: VaultHost) => Disposer
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    secretVault: VaultHost
  }
}

/** Hooks acquire their actual services via ctx.inject and return lifecycle-owned disposers. */
export function registerExtensions(ctx: Context, host: VaultHost, hooks: RegistrationHooks): void {
  if (hooks.tools) ctx.inject(['tools'], scope => { scope.effect(() => hooks.tools!(scope, host), 'secret-vault: tools') })
  if (hooks.commands) ctx.inject(['commands'], scope => { scope.effect(() => hooks.commands!(scope, host), 'secret-vault: commands') })
  if (hooks.userRpc) ctx.inject(['connection'], scope => { scope.effect(() => hooks.userRpc!(scope, host), 'secret-vault: user RPC') })
  if (hooks.publication) ctx.effect(() => hooks.publication!(ctx, host), 'secret-vault: publication policies')
}

/**
 * Mount the selected Vault daemon client, or the development placeholder in skeleton mode.
 * @param ctx Plugin scope that owns the Vault service.
 * @param config Runtime mode and daemon selection. Defaults to automatic daemon selection.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  if ('mode' in config && config.mode === 'skeleton') {
    const host: VaultHost = {
      status: async () => notReadyStatus(),
      ai: createUnavailableAiApi(),
      user: createUnavailableUserApi(),
    }
    ctx.provide('secretVault', host)
    registerExtensions(ctx, host, {})
    return
  }
  await mountDaemonVault(ctx, config as DaemonVaultConfig)
}
