/** Synthetic V1 role/tier fixture; no deployment or profile data. */
const route = (provider: string, model: string, effort: string | null) => ({ provider, model, effort, fallback: null });
const terra = (effort = 'high') => route('fixture-alpha', 'model-fast', effort);
const sol = (effort = 'high') => route('fixture-alpha', 'model-general', effort);
const astra = (effort = 'high') => route('fixture-alpha', 'model-reasoning', effort);
const flash = () => route('fixture-delta', 'model-speed', 'high');
const gemini = () => route('fixture-beta', 'model-knowledge', null);

export const syntheticRoutingV1 = { version: 1, roles: {
  explore: { default: terra(), hard: sol('medium') },
  coder: { default: sol(), fast: terra(), hard: astra() },
  frontend: { default: flash(), mid: flash(), high: route('anthropic', 'model-large', 'medium') },
  plan: { default: astra() }, reviewer: { default: astra() },
  consultant: { default: gemini(), hard: gemini() },
  media: { default: flash(), hard: route('anthropic', 'model-large', 'high') },
  computer: { default: sol('low'), fast: terra('low'), hard: astra('low') },
  writing: { default: gemini(), hard: gemini() },
}, extraModels: [
  { provider: 'devin', model: 'swe-2' }, { provider: 'zai-coding-cn', model: 'glm-5.3' },
  { provider: 'kimi-coding', model: 'k3.1-pro' }, { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  { provider: 'fixture-alpha', model: 'model-fast' }, { provider: 'fixture-alpha', model: 'model-compact' },
  { provider: 'fixture-delta', model: 'model-speed' },
  { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-flash' }, { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-pro' },
  { provider: 'minimax-cn', model: 'MiniMax-M3' }, { provider: 'minimax-cn', model: 'MiniMax-M2.7' },
  { provider: 'fixture-relay', model: 'model-speed' }, { provider: 'fixture-relay', model: 'glm-5.3' },
] };
