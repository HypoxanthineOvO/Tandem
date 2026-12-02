import { ownEvents, object, type PolicySession } from './policy-session.js';
import type { retryPolicy } from './fallback-policy.js';

/** A child shares its ancestor's active objective, without borrowing unrelated goals. */
export function activeGoalInLineage(session: PolicySession, parent: (id: string) => PolicySession | undefined): boolean {
  const seen = new Set<string>();
  let current: PolicySession | undefined = session;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const change = ownEvents(current).findLast(event => event.type === 'goal/change');
    if (change && object(object(change.data).goal).phase === 'active') return true;
    const parentId: string | undefined = current.header?.parentSession;
    current = parentId ? parent(parentId) : undefined;
  }
  return false;
}

/** Bound a retry by both attempt count and elapsed recovery time. */
export function recoveryDelay(policy: ReturnType<typeof retryPolicy>, retries: number, startedAt: number, now: number, retryAfterMs = 0): number | undefined {
  if (policy.mode === 'until-cancelled') {
    // Timer slices are finite and abortable. No tight loop, even with zero configured delays.
    return Math.max(1000, retryAfterMs, Math.min(policy.maxDelayMs, policy.baseDelayMs * policy.multiplier ** Math.min(retries, 32)));
  }
  const remaining = policy.maxElapsedMs - Math.max(0, now - startedAt);
  if (retries >= policy.maxRetries || remaining <= 0 || retryAfterMs >= remaining) return undefined;
  const backoff = Math.min(policy.maxDelayMs, policy.baseDelayMs * policy.multiplier ** Math.min(retries, 32));
  const delay = Math.max(backoff, retryAfterMs);
  return delay < remaining ? delay : undefined;
}

export const UNATTENDED_DECISION_GUIDE = '无人值守任务沿用用户已有授权。例行实现选择和可选偏好自行决定，继续执行并报告选择及理由，不用 ask_user_question 批准自己的建议。只问真正缺少、会改变执行范围的信息或权限；先查早先指令，不另造审批门。确需提问时用定时提问工具，等待期间继续独立工作；超时不是回答或新授权，不得虚构用户答复。把受阻的依赖工作与仍可执行的工作分开。';
