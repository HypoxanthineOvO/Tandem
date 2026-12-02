/** Advisory task constraints and the assigned route, separate from transport receipts. */
import type { RoleTier } from './console-v3-contract.js';

export const VERIFY_LEVELS = ['none', 'targeted', 'full'] as const;
export const MODEL_OVERRIDE_REASONS = ['user_requested', 'route_unavailable', 'experiment'] as const;
export type VerifyLevel = typeof VERIFY_LEVELS[number];
export type ModelOverrideReason = typeof MODEL_OVERRIDE_REASONS[number];
export type DelegateScope = { write: string[]; exclude: string[] };
export type DelegateAssignment = {
  role: string;
  tier: RoleTier;
  verifyLevel: VerifyLevel;
  scope: DelegateScope | null;
  stopWhen: string[] | null;
  timeboxMinutes?: number;
  browser?: { mode?: 'shared' | 'isolated'; proxyProfile?: string };
  recommended: { model: string; provider?: string; effort: string | null } | { mode: 'inheritParent' };
  requested?: { provider?: string; model: string };
  overrideReason?: ModelOverrideReason;
  effortOverride?: string;
  /** ACP without an explicit effort reports no assigned value. The actual effort belongs to its backend receipt. */
  effectiveEffort: string | null;
  settingsRevision: string;
  attemptId: string;
};

/** Normalize bounded advisory metadata without interpreting any path as a grant. */
export function assignmentRules(input: { scope?: DelegateScope; stop_when?: string[]; timebox_minutes?: number; verify_level?: VerifyLevel }) {
  const { scope, stop_when: stopWhen, timebox_minutes: timeboxMinutes, verify_level: verifyLevel = 'targeted' } = input;
  if (scope) for (const field of ['write', 'exclude'] as const) {
    const paths = scope[field];
    if (paths.length > 64 || paths.some(path => !path.trim() || path.length > 512 || /^(?:\/|[A-Za-z]:)|[\\\x00-\x1f]|(?:^|[/,{(])\.\.(?=$|[/,})])/u.test(path.trim()))) {
      throw new Error(`scope.${field} requires workspace-relative glob patterns without parent traversal or empty paths.`);
    }
  }
  if (stopWhen && (stopWhen.length > 32 || stopWhen.some(condition => !condition.trim() || condition.length > 512))) {
    throw new Error('stop_when requires nonempty, bounded conditions.');
  }
  if (timeboxMinutes !== undefined && (!Number.isSafeInteger(timeboxMinutes) || timeboxMinutes < 1)) throw new Error('timebox_minutes must be a positive integer.');
  return { scope: scope ? structuredClone(scope) : null, stopWhen: stopWhen ? [...stopWhen] : null, verifyLevel, ...(timeboxMinutes === undefined ? {} : { timeboxMinutes }) };
}

/** Render the delegated work agreement without repeating the route or granting access. */
export function assignmentPrompt(assignment: Pick<DelegateAssignment, 'tier' | 'scope' | 'stopWhen' | 'verifyLevel' | 'timeboxMinutes'>): string {
  const { tier, scope, stopWhen, verifyLevel, timeboxMinutes } = assignment;
  const verification = { none: '不执行验证', targeted: '只做与本改动直接相关的最小验证', full: '按任务约定执行阶段合并后的完整验证' };
  return [
    '[派工约定]',
    `难度：${tier}；验证：${verifyLevel}（${verification[verifyLevel]}）。`,
    ...(scope === null ? [] : [`范围（工作区相对通配模式）：${JSON.stringify(scope)}。${scope.write.length === 0 ? '本任务不改项目文件。' : '此约定不增加文件权限。'}`]),
    ...(stopWhen === null ? [] : [`停止条件：${JSON.stringify(stopWhen)}。`]),
    ...(timeboxMinutes === undefined ? [] : [`探索限时 ${timeboxMinutes} 分钟；到时停止追加工作并向上级报告进度。`]),
    '[/派工约定]\n\n',
  ].join('\n');
}
