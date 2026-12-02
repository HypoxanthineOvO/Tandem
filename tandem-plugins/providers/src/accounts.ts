import type { RelayUsageConfig } from './relay-usage.js';
import { isCpaAccount } from './cpa-account.js';
import { credentialKey, credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials';
import { readAccess, type AccountProvider } from './auth.js';
import { resolveNativeAccess } from './native-auth.js';
import { readCpaAccess } from './cpa-auth.js';
import { isAccountId } from './account-id.js';

export interface AccountBinding { relayUsage?: RelayUsageConfig | null; poolPriority?: number; routeAccount?: string; id: string; provider?: AccountProvider; label?: string; credentialRef?: string; credentialFile?: string; region?: string; managementCredentialRef?: string; billingMultiplier?: number; initialBalanceUSD?: number; billingBaselineUsedUSD?: number; billingKeyFingerprint?: string }
export interface DisplayAccount { id: string; provider: AccountProvider; label?: string; binding?: AccountBinding }
/** Publish validated snapshots; callers already using a binding retain their own copy. */
export function accountSnapshot(bindings: AccountBinding[], previous: DisplayAccount[] = [], isolated?: AccountBinding, providerIds: readonly string[] = [], cpaPoolProviders?: readonly string[] | null): { accounts: DisplayAccount[]; changed: string[] } {
  const configured = structuredClone(bindings);
  if (isolated && !configured.some(binding => (binding.provider ?? binding.id) === 'antigravity')) configured.push(structuredClone(isolated));
  const accounts = displayAccounts(configured, providerIds, cpaPoolProviders).map(account => previous.find(old => old.id === account.id && JSON.stringify(old) === JSON.stringify(account)) ?? account);
  const before = new Map(previous.map(account => [account.id, JSON.stringify(account)]));
  const after = new Map(accounts.map(account => [account.id, JSON.stringify(account)]));
  return { accounts, changed: [...new Set([...before.keys(), ...after.keys()])].filter(id => before.get(id) !== after.get(id)) };
}
/** Compatibility bridge for an explicitly configured gateway binding. Never scans local files. */
export function isolatedAntigravityBinding(binding?: AccountBinding): AccountBinding | undefined {
  if (!binding) return undefined;
  if ((binding.provider ?? binding.id) !== 'antigravity') throw new Error('Invalid explicit Antigravity binding.');
  displayAccounts([binding]);
  return structuredClone(binding);
}
/** Explicit account identity separates per-account state from provider protocol. */
export function displayAccounts(bindings: AccountBinding[] = [], providerIds: readonly string[] = [], cpaPoolProviders?: readonly string[] | null): DisplayAccount[] {
  const ids = new Set<string>();
  const routeAccounts = new Set<string>();
  const allowedCpaProviders = new Set<string>(['claude-cpa', ...(Array.isArray(cpaPoolProviders) ? cpaPoolProviders : [])]);
  const providers = [...new Set([...providerIds, ...bindings.map(binding => binding.provider ?? binding.id)])];
  for (const binding of bindings) {
    if (!isAccountId(binding.id) || ids.has(binding.id)) throw new Error('Invalid or duplicate account identity.');
    if (binding.provider !== undefined && !isAccountId(binding.provider)) throw new Error('Invalid account provider.');
    if (binding.label !== undefined && (typeof binding.label !== 'string' || binding.label.length > 80 || /[\x00-\x1f\x7f]/.test(binding.label))) throw new Error('Invalid account label.');
    if (binding.routeAccount !== undefined) {
      if (typeof binding.routeAccount !== 'string' || !allowedCpaProviders.has(binding.provider ?? binding.id) || !isCpaAccount(binding.routeAccount)) throw new Error('Invalid CPA route account.');
      if (routeAccounts.has(binding.routeAccount)) throw new Error('Duplicate CPA route account.');
      routeAccounts.add(binding.routeAccount);
    }
    ids.add(binding.id);
  }
  return providers.flatMap<DisplayAccount>(provider => {
    const selected = bindings.filter(binding => (binding.provider ?? binding.id) === provider);
    return selected.length ? selected.map((binding, index) => ({ id: binding.id, provider, label: binding.label || (provider === 'claude-cpa' && selected.length > 1 ? `Claude · CPA ${index + 1}` : undefined), binding })) : [{ id: provider, provider }];
  });
}
export const API_ENV: Partial<Record<AccountProvider, string>> = { 'kimi-coding': 'KIMI_API_KEY', 'zai-coding-cn': 'ZAI_CODING_CN_API_KEY', deepseek: 'DEEPSEEK_API_KEY', 'minimax-cn': 'MINIMAX_CN_API_KEY', 'xiaomi-token-plan-cn': 'XIAOMI_TOKEN_PLAN_CN_API_KEY' };
export const USAGE_KINDS = { 'kimi-coding': 'kimi', 'zai-coding-cn': 'glm', deepseek: 'deepseek', 'minimax-cn': 'minimax' } as const;
export function accountMethod(provider: AccountProvider, binding?: AccountBinding): 'oauth' | 'api-key' | 'external' {
  if (provider === 'claude-cpa' || provider === 'antigravity') return 'external';
  if (binding?.credentialRef) return 'api-key';
  if (binding && binding.id !== provider) return 'external';
  if (API_ENV[provider]) return 'api-key';
  if (['devin', 'openai-codex', 'anthropic'].includes(provider)) return 'oauth';
  return 'external';
}

/** Usage adapters are independent from the open-ended provider display directory. */
const USAGE_ADAPTERS: Record<string, { defaultAccount: boolean }> = {
  devin: { defaultAccount: true }, 'claude-cpa': { defaultAccount: false },
  'openai-codex': { defaultAccount: true }, 'kimi-coding': { defaultAccount: true },
  'zai-coding-cn': { defaultAccount: true }, deepseek: { defaultAccount: true },
  'minimax-cn': { defaultAccount: true }, 'xiaomi-token-plan-cn': { defaultAccount: true },
  antigravity: { defaultAccount: false }, anthropic: { defaultAccount: false },
};
export const defaultUsageProviderIds = (): string[] => Object.keys(USAGE_ADAPTERS).filter(provider => USAGE_ADAPTERS[provider]!.defaultAccount);
export const supportsAccountUsage = (provider: string, binding?: AccountBinding): boolean => !!binding?.relayUsage || Object.hasOwn(USAGE_ADAPTERS, provider);
/** Preserve the legacy quota set and add only explicitly configured accounts with an implemented usage adapter. */
export function usageAccounts(accounts: readonly DisplayAccount[]): DisplayAccount[] {
  return accounts.filter(account => supportsAccountUsage(account.provider, account.binding) && (USAGE_ADAPTERS[account.provider]?.defaultAccount || !!account.binding));
}
/** One native OAuth record cannot stand for multiple independent display identities. */
export function accountAuthMethod(account: DisplayAccount, accounts: readonly DisplayAccount[]): 'oauth' | 'api-key' | 'external' {
  const method = accountMethod(account.provider, account.binding);
  return method === 'oauth' && (account.id !== account.provider || accounts.filter(item => item.provider === account.provider && accountMethod(item.provider, item.binding) === 'oauth').length > 1) ? 'external' : method;
}

/** Candidate credential owners of a legacy read, without any credential lookup. */
export function accountCredentialOwners(provider: AccountProvider, binding?: AccountBinding): string[] {
  return [binding?.id, provider, binding?.credentialRef, API_ENV[provider]].filter((value): value is string => typeof value === 'string');
}

/** Resolve the selected provider only; credentials are never copied between account sources. */
export async function accountAccess(credentials: CredentialProvider, provider: AccountProvider, binding?: AccountBinding, refresh = false, signal?: AbortSignal, admit?: () => void): Promise<{ token: string; source: string; expires?: number; projectId?: string; userAgent?: string } | undefined> {
  if (provider === 'claude-cpa' || provider === 'antigravity') return binding?.credentialFile ? readCpaAccess(binding.credentialFile, provider === 'antigravity' ? 'antigravity' : 'claude') : undefined;
  if (binding?.credentialRef) {
    const resolved = await credentials.resolve(credentialRef(binding.credentialRef));
    return resolved ? { token: resolved.value, source: 'api-key' } : undefined;
  }
  if (binding && binding.id !== provider) return undefined;
  if (provider === 'devin') return readAccess(credentials, provider);
  if (provider === 'openai-codex' || provider === 'anthropic') return refresh ? resolveNativeAccess(credentials, provider, signal, admit) : readAccess(credentials, provider);
  const stored = await credentials.readRecord(credentialKey('llm-pi-ai', provider));
  if (stored?.kind === 'api-key' && typeof stored.key === 'string') return { token: stored.key, source: 'api-key' };
  if (stored?.kind === 'grant') {
    const value = stored.payload as { access?: unknown; expires?: number };
    if (typeof value.access === 'string') return { token: value.access, expires: value.expires, source: 'oauth' };
  }
  const env = API_ENV[provider];
  const resolved = env ? await credentials.resolve(credentialRef(env)) : undefined;
  return resolved ? { token: resolved.value, source: 'api-key' } : undefined;
}
