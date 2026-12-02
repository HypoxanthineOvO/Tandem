import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { FallbackPolicy } from './fallback-policy.js';
import type { CapacityGate } from './capacity.js';
import { UNATTENDED_DECISION_GUIDE } from './recovery-policy.js';

/** Render stable guidance from configured limits, never live queue/stream counts. */
export function recoveryGuide(config: FallbackPolicy): string {
  return '临时模型或网络失败时，保留当前模型并按有界退避重试。活动目标会延长自身及后代的恢复预算。排队或重试期间勿另开替代代理。大批量派工前用 provider_capacity 查看本地共享池。'
    + (config.unattendedDecisions ? '\n' + UNATTENDED_DECISION_GUIDE : '');
}

/** Make request capacity and unattended decision authority available to the coordinator. */
export function registerRecoveryGuide(ctx: Context, config: () => FallbackPolicy, capacity: () => ReturnType<CapacityGate['snapshot']>): void {
  ctx.inject(['tools'], scope => {
    scope.tools.register(defineTool({
      name: 'provider_capacity',
      description: 'Read local request-pool limits, active streams and queued requests in this DSH process before large parallel delegation. '
        + 'Providers in one pool share slots. Slots count requests, so excess requests queue and backoff releases slots. '
        + 'Other DSH processes and clients may also consume upstream quota. Read-only.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => JSON.stringify(capacity()),
    }));
  });
  ctx.inject(['systemPrompt', 'tools'], scope => {
    scope.systemPrompt.section({
      name: 'vsp:recovery-capacity',
      order: scope.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      interpolate: false,
      text: ({ scope: viewer }) => ['delegate', 'delegate_expert'].some(name => scope.tools.get(name, viewer))
        ? recoveryGuide(config())
        : '',
    });
  });
}
