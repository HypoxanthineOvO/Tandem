import { inferRelayServices, type RelayAccountInput, type RelayConfigurableInput, type RelayProviderInput } from './relay-directory.js';
import { isCpaClaudePool } from './cpa-account.js';

export interface ProviderSettingsAddress extends RelayConfigurableInput {
  settingsNs: string;
  settingsPath: readonly string[];
  nativeAuth?: { env: readonly string[]; oauth: boolean };
}
export interface RedactedSettingsSection { ns: string; value: unknown }
export interface DirectoryBinding { id: string; provider?: string; label?: string; credentialRef?: string; routeAccount?: string }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' && value.length ? value : undefined; }

/** Provider/model route references are public configuration, including JSON-encoded source preferences. */
export function referencedProviderIds(sections: readonly RedactedSettingsSection[]): Set<string> {
  const references = new Set<string>();
  function visit(value: unknown): void {
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    const row = record(value);
    if (!row) return;
    if (typeof row.provider === 'string' && typeof row.model === 'string') references.add(row.provider);
    const sources = record(record(row.modelPreferences)?.sources);
    for (const source of Object.values(sources ?? {})) {
      if (typeof source !== 'string') continue;
      try {
        const route: unknown = JSON.parse(source);
        if (Array.isArray(route) && route.length === 2 && route.every(part => typeof part === 'string')) references.add(route[0]);
      } catch (_invalidSource) { /* Invalid preferences do not establish a configured route. */ }
    }
    for (const child of Object.values(row)) visit(child);
  }
  for (const section of sections) visit(section.value);
  return references;
}

/** Project public provider settings without resolving credentials or listing models. Omit unset references; CPA never inherits a gateway reference. */
export function accountsFromProviderSettings(
  providers: readonly RelayProviderInput[],
  directory: readonly ProviderSettingsAddress[],
  sections: readonly RedactedSettingsSection[],
  bindings: readonly DirectoryBinding[],
  overrides: readonly RelayAccountInput[] = [],
  isCpaPool = isCpaClaudePool,
): RelayAccountInput[] {
  const result: RelayAccountInput[] = [];
  const referenced = referencedProviderIds(sections);
  const active = new Set(providers.map(provider => provider.id));
  for (const address of directory) {
    const section = sections.find(section => section.ns === address.settingsNs);
    let raw = section?.value;
    for (const segment of address.settingsPath) raw = record(raw)?.[segment];
    const profile = record(raw);
    if (!active.has(address.provider) && !profile && !address.defaultBaseURL) continue;
    const provider = providers.find(provider => provider.id === address.provider);
    const nativeRef = address.nativeAuth?.env.length === 1 ? address.nativeAuth.env[0] : undefined;
    const credentialRef = text(profile?.apiKeyEnv) ?? nativeRef;
    const models = Array.isArray(profile?.models) ? profile.models.flatMap(value => {
      const model = record(value);
      const id = text(model?.id);
      if (!id) return [];
      const reasoning = record(model?.reasoningEfforts);
      return [{ id, name: text(model?.name), ...(text(model?.displayName) ? { displayName: text(model?.displayName) } : {}), efforts: reasoning ? Object.keys(reasoning).filter(key => reasoning[key] !== null) : undefined, source: 'config' as const }];
    }) : [];
    const profileBaseURL = text(profile?.baseURL);
    const baseURL = profileBaseURL ?? address.defaultBaseURL;
    const selected = bindings.filter(binding => (binding.provider ?? binding.id) === address.provider
      // CPA readers have their own auth identity, distinct from the native pool route.
      || isCpaPool(address.provider) && (binding.provider ?? binding.id) === 'claude-cpa');
    const routeName = text(profile?.displayName) ?? provider?.name ?? address.displayName;
    const routeServices = inferRelayServices(models.map(model => ({ ...model, provider: address.provider })));
    const label = routeName && routeServices.length === 1 && !routeName.toLowerCase().includes(routeServices[0]!.label.toLowerCase())
      ? `${routeName} · ${routeServices[0]!.label}`
      : routeName;
    const defaults: RelayAccountInput = {
      id: address.provider, provider: address.provider, label,
      baseURL, protocol: text(profile?.api), models,
      configured: !!text(profile?.apiKeyEnv) || models.length > 0 || referenced.has(address.provider),
    };
    if (selected.length) for (const binding of selected) {
      // CPA cards have independent external auth identities even though the native gateway has one credential.
      const ref = (binding.provider ?? binding.id) === 'claude-cpa' ? undefined : binding.credentialRef ?? credentialRef;
      result.push({
        ...defaults, id: binding.id, label: binding.label ?? defaults.label,
        configured: defaults.configured || !!binding.credentialRef,
        ...(ref === undefined ? {} : { credentialRef: ref }),
      });
    }
    else result.push({ ...defaults, ...(credentialRef === undefined ? {} : { credentialRef }) });
  }
  const represented = new Set(result.map(account => account.provider));
  for (const binding of bindings) if (!result.some(account => account.id === binding.id)) result.push({ ...binding, provider: binding.provider ?? binding.id });
  for (const provider of providers) if (!represented.has(provider.id) && !directory.some(address => address.provider === provider.id)) result.push({ id: provider.id, provider: provider.id, label: provider.name });
  return result.map(account => {
    const override = overrides.find(override => override.id === account.id && override.provider === account.provider);
    return override ? { ...account, ...override, configured: account.configured || referenced.has(account.provider) || !!override.credentialRef || !!override.models?.length || !!override.modelGrants && Object.keys(override.modelGrants).length > 0 } : { ...account, configured: account.configured || referenced.has(account.provider) };
  });
}
