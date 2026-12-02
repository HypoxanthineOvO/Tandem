/** Account namespaces are recognized only from structured VSP route receipts. */
interface AccountRoute { provider: string; model: string; account?: string }

/** Existing and 0.2.13 canonical CPA Claude pool provider IDs; this does not define account membership. */
const CPA_CLAUDE_PROVIDERS = new Set(['anthropic', 'claude-cpa', 'cpa-claude', 'cpa-claude-max', 'cpa-max'])
export const isCpaRoute = (route: AccountRoute): boolean => CPA_CLAUDE_PROVIDERS.has(route.provider)

/** Shared account parsing for runtime labels and exact-route comparison. */
export const accountIdentity = {
  /**
   * Strip a CPA namespace only when its complete name matches receipt data.
   * @param route Route with an optional authoritative account receipt.
   * @param observedAccounts Account names from the current RPC read, never a guessed inventory.
   * @returns Original model or its account-free form, plus the explicit or observed account.
   */
  parseRoute(route: AccountRoute, observedAccounts: readonly string[] = []): { model: string; account?: string } {
    const model = route.model.trim()
    if (!isCpaRoute(route)) return { model, account: route.account }
    const slash = model.indexOf('/')
    if (slash <= 0 || slash === model.length - 1) return { model, account: route.account }
    const namespace = model.slice(0, slash).toLowerCase()
    const matched = [route.account, ...observedAccounts].find(account => account && account.toLowerCase() === namespace)
    return { model: matched ? model.slice(slash + 1) : model, account: route.account ?? matched }
  },
}
