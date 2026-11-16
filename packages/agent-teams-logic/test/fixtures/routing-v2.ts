/** V2 expertRouting fixture shaped like the baseline `DEFAULT_EXPERT_ROUTING` value. */
const route = (provider: string, model: string, effort: string | null) => ({
  provider, model, effort, fallback: null,
});

export const routingV2 = { version: 2, roles: {
  'executor-light': route('fixture-alpha', 'model-fast', 'high'),
  executor: route('fixture-alpha', 'model-general', 'high'),
  mentor: { ...route('fixture-alpha', 'model-reasoning', 'high'), fallback: { provider: 'kimi-coding', model: 'k3.1-pro', effort: 'medium' }, onUnavailable: 'fallback' },
  reviewer: { ...route('fixture-alpha', 'model-reasoning', 'high'), fallback: { provider: 'zai-coding-cn', model: 'glm-5.3', effort: null }, onUnavailable: 'stop' },
  consultant: route('fixture-beta', 'model-knowledge', null),
  writer: route('fixture-beta', 'model-knowledge', null),
  frontend: route('fixture-delta', 'model-speed', 'high'),
  media: route('fixture-delta', 'model-speed', 'high'),
  computer: route('fixture-alpha', 'model-general', 'low'),
}, extraModels: [{ provider: 'devin', model: 'swe-2' }] };
