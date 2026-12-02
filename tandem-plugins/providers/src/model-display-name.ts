/** Presentation only: never use these labels as route, configuration or log identifiers. */
export interface DisplayNameMetadata { displayName?: string | null; name?: string | null }
type DisplayNameInput = DisplayNameMetadata | string | null | undefined;

/** Shared, extensible brand/acronym vocabulary (not a list of complete model names). */
export const BRAND_WORDS: Readonly<Record<string, string>> = {
  gpt: 'GPT', claude: 'Claude', gemini: 'Gemini', deepseek: 'DeepSeek', glm: 'GLM', kimi: 'Kimi',
  qwen: 'Qwen', minimax: 'MiniMax', mimo: 'MiMo', doubao: 'Doubao', swe: 'SWE', ernie: 'ERNIE',
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', moonshot: 'Moonshot', moonshotai: 'MoonshotAI',
  zhipu: '智谱', xiaomi: 'Xiaomi', alibaba: 'Alibaba', cognition: 'Cognition', baidu: 'Baidu',
  devin: 'Devin', grok: 'Grok', xai: 'xAI', hunyuan: 'Hunyuan',
  ai: 'AI', api: 'API', llm: 'LLM', vl: 'VL', moe: 'MoE', cpa: 'CPA', cn: 'CN', us: 'US', eu: 'EU',
};
export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'openai-codex': 'ChatGPT · Codex', openai: 'OpenAI', anthropic: 'Anthropic',
  'cpa-codex': 'CPA · Codex',
  'cpa-claude': 'CPA · Claude', 'claude-cpa': 'CPA · Claude',
  'cpa-claude-max': 'CPA · Claude Max', 'cpa-max': 'CPA · Claude Max',
  antigravity: 'Google · Antigravity', 'agy-acp': 'Antigravity · ACP', devin: 'Cognition · Devin',
  deepseek: 'DeepSeek · API', 'deepseek-official': 'DeepSeek · API', 'kimi-coding': 'Moonshot · Kimi Coding',
  'zai-coding-cn': '智谱 · GLM Coding', 'minimax-cn': 'MiniMax · API', 'xiaomi-token-plan-cn': 'Xiaomi · MiMo',
  'volcengine-token-plan': '火山方舟 · Token Plan', 'dashscope-token-plan': '百炼 · Token Plan',
};

function suppliedName(id: string, input: DisplayNameInput): string | undefined {
  const candidates = typeof input === 'string' ? [input] : [input?.displayName, input?.name];
  return candidates.find((name): name is string => typeof name === 'string' && !!name.trim() && name.trim() !== id.trim());
}

/** Slash-delimited provider / CPA card / vendor namespaces are display-only prefixes. */
export function unprefixedModelId(id: string): string {
  return id.trim().split('/').filter(Boolean).at(-1) ?? '';
}

function titleToken(token: string): string {
  const lower = token.toLowerCase();
  return Object.hasOwn(BRAND_WORDS, lower) ? BRAND_WORDS[lower]! : /^[vkmro]\d+(?:\.\d+)*$/i.test(token) ? token.toUpperCase() : token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * Only a known family's first version slot joins two short integer components.
 * Claude permits an alphabetic series name before that slot. Major/minor must
 * each be 1–2 digits; dates (20251115, 2025-11-15, 1017) and later numeric
 * suffixes are never merged. Unknown families keep all hyphen-separated numbers.
 */
function modelWords(id: string): string[] {
  const spaced = id.replace(/_/g, '-').replace(/^(qwen)(?=\d)/i, '$1-').replace(/^(k)(?=\d)/i, 'kimi-$1');
  const words = spaced.split(/[-\s]+/).filter(Boolean);
  const family = words[0]?.toLowerCase();
  if (family && ['gpt', 'claude', 'gemini', 'deepseek', 'glm', 'kimi', 'qwen', 'mimo', 'minimax', 'doubao'].includes(family)) {
    const slot = family === 'claude' && /^[a-z]+$/i.test(words[1] ?? '') ? 2
      : family === 'doubao' && words[1]?.toLowerCase() === 'seed' ? 2 : 1;
    if (/^[vkm]?\d{1,2}$/i.test(words[slot] ?? '') && /^\d{1,2}$/.test(words[slot + 1] ?? '')) {
      words.splice(slot, 2, `${words[slot]}.${words[slot + 1]}`);
    }
  }
  return words;
}

function decodedModelId(id: string): string {
  try { return unprefixedModelId(decodeURIComponent(id)); } catch { return unprefixedModelId(id); }
}

export function modelDisplayName(id: string, metadata?: DisplayNameInput): string {
  const explicit = suppliedName(id, metadata);
  if (explicit === 'gemini-4-argon' && /^gemini-4-argon(?:-(?:low|medium|high))?$/.test(unprefixedModelId(id))) return 'Gemini 4 Argon';
  const bare = decodedModelId(id);
  // A stored name that only title-cases every id token ("Claude Fable 5 1") came from an older generator; recompute it.
  const mechanical = bare.replace(/_/g, '-').split(/[-\s]+/).filter(Boolean).map(titleToken).join(' ');
  if (explicit !== undefined && explicit !== mechanical) return explicit.split(/\s+·\s+/)[0]!;
  const words = modelWords(explicit !== undefined ? bare : unprefixedModelId(id));
  return words.map((word, index) => index > 0 && ['for', 'of', 'and'].includes(word.toLowerCase()) ? word.toLowerCase() : titleToken(word)).join(' ');
}

export function providerDisplayName(id: string, metadata?: DisplayNameInput): string {
  const provider = id.trim().toLowerCase();
  return suppliedName(id, metadata) ?? (Object.hasOwn(PROVIDER_DISPLAY_NAMES, provider) ? PROVIDER_DISPLAY_NAMES[provider]!
    : id.trim().split(/[-_\s/]+/).filter(Boolean).map(titleToken).join(' '));
}
