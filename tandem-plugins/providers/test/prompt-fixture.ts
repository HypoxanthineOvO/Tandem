import { EXPERT_ROLES, type ExpertRouting } from '../src/delegation.js';
import type { FallbackPolicy } from '../src/fallback-policy.js';
export const routing: ExpertRouting = {
  version: 2,
  roles: Object.fromEntries(EXPERT_ROLES.map(role => [role, {
    provider: role === 'frontend' || role === 'media' ? 'anthropic' : role === 'writer' || role === 'consultant' ? 'antigravity' : 'openai-codex',
    model: role === 'frontend' || role === 'media' ? 'claude-opus-5-5' : role === 'writer' || role === 'consultant' ? 'gemini-4-argon' : 'gpt-6.1-sol',
    effort: 'high', fallback: null,
  }])) as ExpertRouting['roles'],
};
export const policy: FallbackPolicy = {
  roles: { writer: { gemini: [{ provider: 'deepseek-official', model: 'deepseek-flash' }] }, frontend: { opus: [{ provider: 'deepseek-official', model: 'deepseek-flash' }] }, media: { opus: [{ provider: 'deepseek-official', model: 'deepseek-flash' }], requireExplicit: true } },
  gpt: { terra: [{ provider: 'example-alt-relay', model: 'kimi-for-coding' }, { provider: 'zai-coding-cn', model: 'glm-5.3' }],
    other: [{ provider: 'example-alt-relay', model: 'k3.1-pro' }, { provider: 'zai-coding-cn', model: 'glm-5.3' }] },
};
