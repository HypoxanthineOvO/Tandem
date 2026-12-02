export type RelayService = { id: string; label: string; source: 'config' | 'catalog' };
export type RelayCapability = { model: string; name?: string; displayName?: string; efforts: string[]; source: 'config' | 'catalog' };
export type RelayAccountInput = {
  id: string;
  provider: string;
  label?: string;
  baseURL?: string;
  protocol?: string;
  credentialRef?: string;
  relayName?: string;
  displayName?: string;
  configured?: boolean;
  relayGroupId?: string;
  services?: readonly { id: string; label: string }[];
  models?: readonly { id: string; name?: string; displayName?: string; efforts?: readonly string[]; source?: 'config' | 'catalog' }[];
  modelGrants?: Record<string, readonly string[]>;
};
export type RelayProviderInput = { id: string; name?: string };
export type RelayModelInput = { provider: string; id: string; name?: string; displayName?: string; efforts?: readonly string[]; source?: 'config' | 'catalog' };
export type RelayConfigurableInput = { provider: string; displayName?: string; defaultBaseURL?: string };
export type RelayAccount = {
  id: string;
  provider: string;
  label: string;
  baseURL?: string;
  configured: boolean;
  providerIds: string[];
  channels: string[];
  services: RelayService[];
  capabilities: RelayCapability[];
};
export type RelayGroup = { id: string; name: string; baseURL?: string; accounts: RelayAccount[] };

const SERVICE_FAMILIES: readonly [RegExp, string, string][] = [
  [/gemini|\bgoogle\b/i, 'google.gemini', 'Gemini'],
  [/claude|\banthropic\b/i, 'anthropic.claude', 'Claude'],
  [/\bcodex\b|\bgpt-[^\s]*codex/i, 'openai.codex', 'Codex'],
  [/\bgpt-/i, 'openai.gpt', 'GPT'],
  [/codex/i, 'openai.codex', 'Codex'],
  [/deepseek/i, 'deepseek', 'DeepSeek'],
  [/glm/i, 'zhipu.glm', 'GLM'],
  [/kimi/i, 'moonshot.kimi', 'Kimi'],
];

/** Normalize an endpoint for grouping without merging different schemes, ports, or paths. */
export function normalizeRelayBaseURL(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return undefined;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href.replace(/\/$/, url.pathname === '/' ? '/' : '');
  } catch { return undefined; }
}

export function inferRelayServices(models: readonly RelayModelInput[]): RelayService[] {
  const services = new Map<string, RelayService>();
  for (const model of models) {
    const text = `${model.id} ${model.name ?? ''}`;
    for (const [pattern, id, label] of SERVICE_FAMILIES) if (pattern.test(text)) services.set(id, { id, label, source: model.source ?? 'catalog' });
  }
  return [...services.values()];
}

/** Local endpoint titles use public display metadata, while the URL remains unchanged. */
export function isLocalRelayURL(value: string): boolean {
  const host = new URL(value).hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '0.0.0.0' || /^127\./.test(host);
}

export function localRelayName(labels: readonly string[], providerName: string): string {
  const words = labels.map(label => label.replace(/[·|:]/g, ' ').trim().split(/\s+/));
  const shared: string[] = [];
  for (const [index, word] of (words[0] ?? []).entries()) {
    if (!words.every(parts => parts[index] === word)) break;
    shared.push(word);
  }
  const prefix = shared.join(' ').replace(/\s+\d+$/, '').trim();
  return words.length > 1 && prefix ? prefix : providerName.replace(/[·|]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Build a safe display directory from native catalog and explicit account declarations. */
export function buildRelayDirectory(
  providers: readonly RelayProviderInput[],
  accounts: readonly RelayAccountInput[],
  models: readonly RelayModelInput[],
  configurable: readonly RelayConfigurableInput[] = [],
): RelayGroup[] {
  const providerById = new Map(providers.map(provider => [provider.id, provider]));
  const configurableById = new Map(configurable.map(provider => [provider.provider, provider]));
  const configuredAccounts = [...accounts];
  for (const provider of providers) {
    if (!configuredAccounts.some(account => account.provider === provider.id)) {
      const entry = configurableById.get(provider.id);
      configuredAccounts.push({ id: provider.id, provider: provider.id, label: provider.name ?? entry?.displayName ?? provider.id, baseURL: entry?.defaultBaseURL });
    }
  }

  const groups = new Map<string, RelayGroup>();
  const explicitNames = new Map<string, string>();
  const providerNames = new Map<string, string>();
  const accountByIdentity = new Map<string, RelayAccount>();
  for (const input of configuredAccounts) {
    const provider = providerById.get(input.provider);
    const endpoint = normalizeRelayBaseURL(input.baseURL ?? configurableById.get(input.provider)?.defaultBaseURL ?? '');
    const relayId = input.relayGroupId ? `declared:${input.relayGroupId}` : endpoint ? `url:${endpoint}` : `unconfigured-endpoint:${input.provider}`;
    const baseURL = endpoint;
    const explicitName = input.displayName ?? input.relayName;
    if (input.displayName || explicitName && !explicitNames.has(relayId)) explicitNames.set(relayId, explicitName!);
    if (!providerNames.has(relayId)) providerNames.set(relayId, provider?.name ?? input.label ?? input.provider);
    let group = groups.get(relayId);
    if (!group) {
      group = { id: relayId, name: baseURL ? input.relayName ?? new URL(baseURL).host : 'Endpoint not declared', ...(baseURL ? { baseURL } : {}), accounts: [] };
      groups.set(relayId, group);
    }
    const identity = baseURL && input.credentialRef ? `${relayId}\0${baseURL}\0${input.credentialRef}` : `${relayId}\0${input.provider}\0${input.id}`;
    let account = accountByIdentity.get(identity);
    if (!account) {
      account = { id: input.id, provider: input.provider, label: input.label ?? provider?.name ?? configurableById.get(input.provider)?.displayName ?? input.provider, ...(baseURL ? { baseURL } : {}), configured: false, providerIds: [input.provider], channels: [], services: [], capabilities: [] };
      accountByIdentity.set(identity, account);
      group.accounts.push(account);
    }
    account.configured ||= input.configured ?? (!!input.credentialRef || !!input.models?.length || !!input.modelGrants && Object.keys(input.modelGrants).length > 0);
    if (!account.providerIds.includes(input.provider)) account.providerIds.push(input.provider);
    if (input.protocol && !account.channels.includes(input.protocol)) account.channels.push(input.protocol);
    if (provider?.name) {
      for (const service of inferRelayServices([{ provider: input.provider, id: '', name: provider.name }])) {
        if (!account.services.some(item => item.id === service.id)) account.services.push(service);
      }
    }
    for (const service of input.services ?? []) {
      if (!account.services.some(item => item.id === service.id)) account.services.push({ ...service, source: 'config' });
    }
    const providerModels = [
      ...models.filter(model => model.provider === input.provider),
      ...(input.models ?? []).map(model => ({ ...model, provider: input.provider, source: model.source ?? 'config' })),
    ];
    for (const model of providerModels) {
      const grant = input.modelGrants?.[model.id];
      const efforts = grant ? [...grant] : [...(model.efforts ?? [])];
      const source = grant || model.source === 'config' ? 'config' : model.source ?? 'catalog';
      const capability = account.capabilities.find(item => item.model === model.id);
      const labels = { ...(model.name && model.name !== model.id ? { name: model.name } : {}), ...(model.displayName && model.displayName !== model.id ? { displayName: model.displayName } : {}) };
      if (!capability) account.capabilities.push({ model: model.id, ...labels, efforts, source });
      else {
        Object.assign(capability, labels);
        capability.efforts = [...new Set([...capability.efforts, ...efforts])];
        if (source === 'config') capability.source = 'config';
      }
      for (const service of inferRelayServices([model])) if (!account.services.some(item => item.id === service.id)) account.services.push(service);
    }
  }
  return [...groups.values()].map(group => ({
    ...group,
    name: explicitNames.get(group.id) ?? (group.baseURL && isLocalRelayURL(group.baseURL) ? localRelayName(group.accounts.map(account => account.label), providerNames.get(group.id) ?? group.name) : group.name),
    accounts: group.accounts.map(account => ({ ...account, providerIds: account.providerIds.sort(), channels: account.channels.sort(), services: account.services.sort((a, b) => a.label.localeCompare(b.label)), capabilities: account.capabilities.sort((a, b) => a.model.localeCompare(b.model)) })),
  }));
}

/** Preview only: these entries do not alter selectable routes or request dispatch. */
export const MODEL_ID_EFFORT_PREVIEW = {
  schemaVersion: 1,
  models: [{
    logicalId: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    defaultEffort: 'medium',
    dispatch: {
      mode: 'model-id',
      variants: {
        low: { upstreamModel: 'gemini-4-argon-low' },
        medium: { upstreamModel: 'gemini-4-argon-medium' },
        high: { upstreamModel: 'gemini-4-argon-high' },
      },
      reasoningParameter: 'omit',
    },
    legacyAliases: {
      'gemini-4-argon-low': 'low',
      'gemini-4-argon-medium': 'medium',
      'gemini-4-argon-high': 'high',
    },
  }],
} as const;
