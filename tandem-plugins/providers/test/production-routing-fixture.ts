/** Non-secret expertRouting fixture transcribed from web profile lines 2770–2903 (2026-11-07). */
const route = (provider: string, model: string, effort: string | null) => ({ provider, model, effort, fallback: null });
const terra = (effort = 'high') => route('openai-codex', 'gpt-6.1-terra', effort);
const sol = (effort = 'high') => route('openai-codex', 'gpt-6.1-sol', effort);
const astra = (effort = 'high') => route('openai-codex', 'gpt-6-astra', effort);
const flash = () => route('deepseek-official', 'deepseek-flash', 'high');
const gemini = () => route('example-relay', 'gemini-4-argon-medium', null);
export const productionRoutingV1 = { version: 1, roles: {
  explore: { default: terra(), hard: sol('medium') },
  coder: { default: sol(), fast: terra(), hard: astra() },
  frontend: { default: flash(), mid: flash(), high: route('anthropic', 'claude-opus-5-5', 'medium') },
  plan: { default: astra() }, reviewer: { default: astra() },
  consultant: { default: gemini(), hard: gemini() },
  media: { default: flash(), hard: route('anthropic', 'claude-opus-5-5', 'high') },
  computer: { default: sol('low'), fast: terra('low'), hard: astra('low') },
  writing: { default: gemini(), hard: gemini() },
}, extraModels: [
  { provider: 'devin', model: 'swe-2' }, { provider: 'zai-coding-cn', model: 'glm-5.3' },
  { provider: 'kimi-coding', model: 'k3.1-pro' }, { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  { provider: 'openai-codex', model: 'gpt-6.1-terra' }, { provider: 'openai-codex', model: 'gpt-6-luna' },
  { provider: 'deepseek-official', model: 'deepseek-flash' },
  { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-flash' }, { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-pro' },
  { provider: 'minimax-cn', model: 'MiniMax-M3' }, { provider: 'minimax-cn', model: 'MiniMax-M2.7' },
  { provider: 'example-alt-relay', model: 'deepseek-flash' }, { provider: 'example-alt-relay', model: 'glm-5.3' },
] };
