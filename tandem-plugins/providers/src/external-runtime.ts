/** Durable external-agent receipts live in the delegating Session, not fabricated child LLM headers. */
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session';
import { externalReadonlyTask } from './external-readonly.js';
import type { DelegateAssignment } from './delegate-assignment.js';
import type { RouteVisibility } from './route-visibility-contract.js';
export interface ExternalPermissionDenied { count: number; kinds: readonly string[]; policy: 'reject' | 'read-only' | 'allow' }
/** Validate retained permission facts without accepting arbitrary tool labels or command content. */
export function permissionDenied(value: unknown): ExternalPermissionDenied | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const d = value as Record<string, unknown>;
  const kinds = ['read','search','edit','delete','move','execute','think','fetch','switch_mode','other','unknown'];
  if (!Number.isSafeInteger(d.count) || (d.count as number) <= 0 || !['reject','read-only','allow'].includes(String(d.policy)) || !Array.isArray(d.kinds) || d.kinds.length === 0 || d.kinds.length > kinds.length || !d.kinds.every(k => typeof k === 'string' && kinds.includes(k))) return undefined;
  return { count: d.count as number, kinds: [...new Set(d.kinds as string[])], policy: d.policy as ExternalPermissionDenied['policy'] };
}
export interface ExternalModelReceipt {
  permissionDenied?: ExternalPermissionDenied;
  readonly?: 'instruction-only'; sandbox?: 'not-guaranteed';
  requested?: { model: string; effort?: string };
  configured?: { model: string; effort?: string; source: 'acp-config-options'; confirmedAt: string };
  actual?: { model: string; effort?: string; source: string; observedAt: string };
  remoteSessionId?: string;
  continuation?: { state?: string };
  evidence?: readonly { source: 'session/new' | 'session/resume' | 'session/load' | 'session/set_config_option' | 'config_option_update'; observedAt: string; configOptions: readonly { id: string; currentValue: string }[] }[];
}
export interface ExternalTaskRecord {
  childId: string; provider: string; model: string; effort?: string; role: string; name: string; at: number;
  assignment?: DelegateAssignment;
  status: 'running' | 'completed' | 'error' | 'cancelled'; modelReceipt?: ExternalModelReceipt;
  cleanup?: { status: 'failed'; quiescence: 'unverified' };
  lastActivityAt?: number; updateCounts?: Readonly<Record<string, number>>;
  /** Latest context occupancy reported by the ACP agent (`usage_update`). */
  usage?: { usedTokens: number; windowTokens?: number };
  /** Token totals of the last completed prompt in this run. */
  tokens?: { input: number; output: number; total: number; cacheRead?: number; cacheWrite?: number; thought?: number };
}
export const EXTERNAL_TASK_EVENT = 'plugin:vsp/external-task' as const;
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:vsp/external-task': ExternalTaskRecord } }
/** Append a requested route or backend receipt without asserting unobserved model use. */
export function recordExternalTask(session: Session, record: ExternalTaskRecord): void { appendPluginRecord(session, EXTERNAL_TASK_EVENT, record); }
/** Project only explicitly observed actual fields; configured confirmation is separate. */
export function externalTaskVisibility(record: ExternalTaskRecord, readonlyTask = externalReadonlyTask([{ type: EXTERNAL_TASK_EVENT, data: record }], record.childId)): RouteVisibility {
  const receipt = record.modelReceipt;
  const target = (value: { model: string; effort?: string }) => ({ provider: record.provider, model: value.model, ...(value.effort === undefined ? {} : { reasoningEffort: value.effort }) });
  return { sessionId: record.childId, assigned: target(record), ...(receipt?.configured ? { configured: target(receipt.configured) } : {}),
    ...(receipt?.actual ? { actual: target(receipt.actual) } : {}), external: { execution: 'acp', actualVerified: !!receipt?.actual, sandbox: 'not-guaranteed', ...(receipt?.permissionDenied ? { permissionDenied: receipt.permissionDenied, detail: `权限被拒绝（${receipt.permissionDenied.count} 次；${receipt.permissionDenied.kinds.join('/')}；策略 ${receipt.permissionDenied.policy}）；未完成任务` } : {}), ...((readonlyTask ?? receipt?.readonly === 'instruction-only') ? { readonly: 'instruction-only' as const } : {}), ...(record.lastActivityAt === undefined ? {} : { lastActivityAt: record.lastActivityAt, updateCounts: record.updateCounts }), ...(record.cleanup ? { cleanup: record.cleanup } : {}), ...(receipt ? { modelReceipt: receipt } : {}) },
    role: { id: record.role, label: record.role, source: 'delegation' }, status: receipt?.permissionDenied && record.status !== 'running' ? 'error' : record.status, history: [] };
}
