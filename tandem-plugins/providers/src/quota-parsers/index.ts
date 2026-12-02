import type { QuotaParser } from '../quota-types.js';
import { cpaParser } from './cpa.js';
import { codexPoolSnapshotParser } from './codex-pool-snapshot.js';
import { newapiParser } from './newapi.js';
import { officialParser } from './official.js';

/** A Host-owned registry. Register trusted packages only; a profile cannot supply executable code. */
export function createQuotaAdapterRegistry() {
  const adapters = new Map<string, QuotaParser>();
  const key = (id: string, version: number) => JSON.stringify([id, version]);
  return {
    registerQuotaAdapter(adapter: QuotaParser): () => void {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(adapter.id) || !Number.isSafeInteger(adapter.version) || adapter.version < 1) throw new Error('quotaAdapterInvalid');
      const entry = key(adapter.id, adapter.version);
      if (adapters.has(entry)) throw new Error('quotaAdapterDuplicate');
      const registered = Object.freeze({ ...adapter, supportedProfiles: [...adapter.supportedProfiles] });
      adapters.set(entry, registered);
      return () => { if (adapters.get(entry) === registered) adapters.delete(entry); };
    },
    getQuotaParser(id: string, version: number): QuotaParser | undefined { return adapters.get(key(id, version)); },
  };
}

const builtins = [cpaParser, codexPoolSnapshotParser, newapiParser,
  ...(['openai-codex', 'anthropic', 'deepseek', 'devin', 'kimi', 'glm', 'minimax', 'google-antigravity', 'xiaomi', 'legacy-cpa-file'] as const).map(officialParser),
];
export const QUOTA_PARSERS: Readonly<Record<string, QuotaParser>> = Object.freeze(Object.fromEntries(builtins.map(parser => [parser.id, parser])));
const production = createQuotaAdapterRegistry();
for (const adapter of builtins) production.registerQuotaAdapter(adapter);
/** Production only enables built-ins; other adapters require a Host capability review. */
export const getQuotaParser = production.getQuotaParser;
