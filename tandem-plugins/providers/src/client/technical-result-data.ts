/** Bounded summaries for recorded tool formats; unrecognized results keep their native view. */
import { redactRouteText } from '../route-events-contract.js';
import { modelDisplayName, providerDisplayName } from '../model-display-name.js';

export const technicalResultZh = {
  teamMessage: '团队消息', teamTask: '团队任务', teamStatus: '团队状态', teamMember: '团队成员',
  runtime: '代理运行状态', policy: '模型策略', browser: '浏览器', schedule: '计划任务', job: '后台任务',
  messageDelivered: '{from} → {to}', taskChanged: '{task} · {status}', taskCreated: '{task} · {subject}',
  teamCounts: '{members} 位成员 · {tasks} 项任务', runtimeCounts: '{shown}/{total} 个会话 · {running} 个执行中',
  policyUpdated: '{member} · {policy}', fallbackEnabled: '允许备用模型', fallbackDisabled: '固定模型',
  tabsCount: '{count} 个标签页', pageOpened: '{host}', pageTree: '{count} 项页面结构', scriptReturned: '脚本已返回结果',
  scheduled: '{title}', jobState: '{job} · {status}', jobsCount: '{count} 个后台任务', cancellationRequested: '{job} · 已请求取消',
  running: '执行中', stopping: '正在停止', completed: '已完成', killed: '已终止', failed: '失败', pending: '待处理',
  claimed: '已领取', in_progress: '进行中', cancelled: '已取消', unknown: '状态未知', active: '进行中',
  assignedModel: '分配模型', actualModel: '实际模型', configuredModel: '配置模型', exitCode: '退出码 {code}',
  id: '编号', member: '成员', state: '状态', task: '任务', attempt: '执行次数', delivery: '投递方式',
  team: '团队', scope: '范围', time: '计划时间', model: '模型', url: '网址', entries: '条目',
  raw: '原始结果', copy: '复制', copied: '已复制', inspect: '查看执行记录', truncated: '仅显示前 {count} 项', more: '…',
} as const;
export type TechnicalTextKey = keyof typeof technicalResultZh;
export const technicalResultEn: Record<TechnicalTextKey, string> = {
  teamMessage: 'Team message', teamTask: 'Team task', teamStatus: 'Team status', teamMember: 'Team member',
  runtime: 'Agent runtime', policy: 'Model policy', browser: 'Browser', schedule: 'Scheduled task', job: 'Background job',
  messageDelivered: '{from} → {to}', taskChanged: '{task} · {status}', taskCreated: '{task} · {subject}',
  teamCounts: '{members} members · {tasks} tasks', runtimeCounts: '{shown}/{total} sessions · {running} running',
  policyUpdated: '{member} · {policy}', fallbackEnabled: 'Fallback enabled', fallbackDisabled: 'Fixed model',
  tabsCount: '{count} tabs', pageOpened: '{host}', pageTree: '{count} page entries', scriptReturned: 'Script returned a result',
  scheduled: '{title}', jobState: '{job} · {status}', jobsCount: '{count} background jobs', cancellationRequested: '{job} · Cancellation requested',
  running: 'Running', stopping: 'Stopping', completed: 'Completed', killed: 'Killed', failed: 'Failed', pending: 'Pending',
  claimed: 'Claimed', in_progress: 'In progress', cancelled: 'Cancelled', unknown: 'Unknown status', active: 'Active',
  assignedModel: 'Assigned model', actualModel: 'Actual model', configuredModel: 'Configured model', exitCode: 'Exit code {code}',
  id: 'ID', member: 'Member', state: 'State', task: 'Task', attempt: 'Attempt', delivery: 'Delivery',
  team: 'Team', scope: 'Scope', time: 'Scheduled for', model: 'Model', url: 'URL', entries: 'Entries',
  raw: 'Original result', copy: 'Copy', copied: 'Copied', inspect: 'Inspect call', truncated: 'Showing the first {count} items', more: '…',
};
export type TechnicalTranslate = (key: TechnicalTextKey, values?: Record<string, string | number>) => string;
export interface TechnicalResultInput {
  content: readonly { type: string; text?: string }[];
  isError: boolean;
  call?: { argsRaw: string } | null;
}
export interface TechnicalResultModel {
  kind: 'team' | 'runtime' | 'policy' | 'browser' | 'schedule' | 'job';
  title: TechnicalTextKey;
  summary: string;
  fields: { label: TechnicalTextKey; value: string }[];
  rows: { title: string; detail: string }[];
  raw: string;
  omitted: boolean;
}
const INPUT_LIMIT = 131072;
const ROW_LIMIT = 12;
const STATE_KEYS = new Set<TechnicalTextKey>(['running', 'stopping', 'completed', 'killed', 'failed', 'pending', 'claimed', 'in_progress', 'cancelled', 'active']);
const SECRET_FIELD = /(?:password|passwd|secret|credential|authorization|cookie|privatekey|apikey|accesskey|accesstoken|refreshtoken|idtoken|sessiontoken)|^token$/i;
export const TECHNICAL_RESULT_TOOLS = [
  'agent_runtime', 'configure_provider_policy', 'browser_bridge', 'schedule_create',
  'job_output', 'job_list', 'job_kill', 'agent_teams_send_message', 'agent_teams_create_task',
  'agent_teams_update_task', 'agent_teams_claim_task', 'agent_teams_reassign_task', 'agent_teams_amend_task',
  'agent_teams_status', 'agent_teams_add_member', 'agent_teams_remove_member',
] as const;
const TOOL_SET = new Set<string>(TECHNICAL_RESULT_TOOLS);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const safe = (value: string, max = 180): string => redactRouteText(value, max);
const stateLabel = (value: unknown, t: TechnicalTranslate): string => typeof value === 'string' && STATE_KEYS.has(value as TechnicalTextKey) ? t(value as TechnicalTextKey) : typeof value === 'string' ? safe(value, 60) : t('unknown');

/** Redact credential fields and bound traversal and output.
 * @param value - Recorded result data.
 * @returns Bounded text suitable for an explicit details disclosure.
 */
export function technicalResultRaw(value: unknown): string {
  let budget = 400;
  function visit(item: unknown, depth: number): unknown {
    if (--budget < 0 || depth > 6) return '…';
    if (typeof item === 'string') return safe(item, 4096);
    if (Array.isArray(item)) return [...item.slice(0, 30).map(entry => visit(entry, depth + 1)), ...(item.length > 30 ? ['…'] : [])];
    if (object(item)) return Object.fromEntries(Object.entries(item).slice(0, 40).map(([key, entry]) => [safe(key, 100), SECRET_FIELD.test(key.replace(/[^a-z0-9]/gi, '')) ? '[redacted]' : visit(entry, depth + 1)]));
    return item;
  }
  return (typeof value === 'string' ? value.split('\n').slice(0, 200).map(line => safe(line, 4096)).join('\n') : JSON.stringify(visit(value, 0), null, 2)).slice(0, 16000);
}
function argsOf(input: TechnicalResultInput): Record<string, unknown> | undefined {
  const raw = input.call?.argsRaw;
  if (!raw || raw.length > INPUT_LIMIT) return undefined;
  try { const value: unknown = JSON.parse(raw); return object(value) ? value : undefined; }
  catch (_error) { return undefined; }
}
function jsonOf(raw: string): unknown {
  try { return JSON.parse(raw); }
  catch (_error) { return undefined; }
}
function base(kind: TechnicalResultModel['kind'], title: TechnicalTextKey, summary: string, value: unknown): TechnicalResultModel {
  return { kind, title, summary: safe(summary, 240), fields: [], rows: [], raw: technicalResultRaw(value), omitted: false };
}
function addFields(model: TechnicalResultModel, values: [TechnicalTextKey, unknown][]): TechnicalResultModel {
  model.fields = values.filter(([, value]) => typeof value === 'string' || typeof value === 'number').map(([label, value]) => ({ label, value: safe(String(value), 220) }));
  return model;
}
function teamReceipt(name: string, raw: string, t: TechnicalTranslate): TechnicalResultModel | null {
  const first = raw.split('\n', 1)[0]!;
  let match: RegExpExecArray | null;
  if (name === 'agent_teams_send_message' && (match = /^Message (\S{1,160}) (.{1,120}) → (.{1,120}) delivered via (\S{1,80})\.$/.exec(first))) {
    return addFields(base('team', 'teamMessage', t('messageDelivered', { from: match[2]!, to: match[3]! }), raw), [['id', match[1]], ['delivery', match[4]]]);
  }
  if (name === 'agent_teams_status') {
    const title = /^Team "([^"\n]{1,200})"/.exec(first);
    const members = /^Members \((\d{1,6})\):$/m.exec(raw), tasks = /^Tasks \((\d{1,6})\):$/m.exec(raw);
    if (!title || !members || !tasks || !/^Viewing as: /m.test(raw)) return null;
    const model = addFields(base('team', 'teamStatus', t('teamCounts', { members: Number(members[1]), tasks: Number(tasks[1]) }), raw), [['team', title[1]]]);
    const lines = raw.split('\n').filter(line => /^  - [^\n]{1,180} \[(?:pending|claimed|in_progress|completed|failed|cancelled)\]/.test(line));
    model.rows = lines.slice(0, ROW_LIMIT).map(line => ({ title: safe(line.slice(4), 220), detail: '' }));
    model.omitted = lines.length > ROW_LIMIT;
    return model;
  }
  if (name === 'agent_teams_create_task' && (match = /^Task "(.{1,500})" created as (\S{1,100}) \(status (\w+), kind (\w+), (.{1,200})\)\.$/.exec(first))) {
    return addFields(base('team', 'teamTask', t('taskCreated', { task: match[2]!, subject: safe(match[1]!, 140) }), raw), [['state', stateLabel(match[3], t)]]);
  }
  if (name === 'agent_teams_update_task' && (match = /^Task (\S{1,100}) attempt (\d+) → (pending|claimed|in_progress|completed|failed|cancelled)$/.exec(first))) {
    return addFields(base('team', 'teamTask', t('taskChanged', { task: match[1]!, status: stateLabel(match[3], t) }), raw), [['attempt', match[2]]]);
  }
  if (name === 'agent_teams_claim_task' && (match = /^Task (\S{1,100}) claimed by (\S{1,120}) \(attempt (\d+)(?:, attempt_id [^,)]{1,180})?, status (\w+)\)\.$/.exec(first))) {
    return addFields(base('team', 'teamTask', t('taskChanged', { task: match[1]!, status: stateLabel(match[4], t) }), raw), [['member', match[2]], ['attempt', match[3]]]);
  }
  if (name === 'agent_teams_reassign_task' && (match = /^Task (\S{1,100}) reassigned (.{1,120}) → (.{1,120}) \(attempt (\d+), status (\w+)(?:, attempt_id [^)]{1,180})?\)\.$/.exec(first))) {
    return addFields(base('team', 'teamTask', t('taskChanged', { task: match[1]!, status: stateLabel(match[5], t) }), raw), [['member', `${match[2]} → ${match[3]}`], ['attempt', match[4]]]);
  }
  if (name === 'agent_teams_amend_task' && (match = /^Task (\S{1,100}) contract amended \([^\n]{1,200}\); (\d+) revision\(s\) on record, status (\w+)\. New contract: /.exec(first))) {
    return base('team', 'teamTask', t('taskChanged', { task: match[1]!, status: stateLabel(match[3], t) }), raw);
  }
  if (name === 'agent_teams_add_member' && (match = /^Member "([^"\n]{1,120})" added(?: to the staged roster)? \(/.exec(first))) return base('team', 'teamMember', match[1]!, raw);
  if (name === 'agent_teams_remove_member' && (match = /^Member "([^"\n]{1,120})" removed \(status (\w+)\); requeued tasks: /.exec(first))) return base('team', 'teamMember', `${match[1]} · ${stateLabel(match[2], t)}`, raw);
  return null;
}

/** Match a wire tool name and its recorded result format.
 * @param toolName - Exact tool name from the paired call.
 * @param input - Immutable recorded text and tool error state.
 * @param t - Localized result labels.
 * @returns A compact model, or null to retain native rendering.
 */
export function technicalResultModel(toolName: string, input: TechnicalResultInput, t: TechnicalTranslate): TechnicalResultModel | null {
  if (!TOOL_SET.has(toolName) || input.isError || input.content.length !== 1) return null;
  const part = input.content[0];
  if (part?.type !== 'text' || !text(part.text, INPUT_LIMIT)) return null;
  const raw = part.text;
  if (toolName.startsWith('agent_teams_')) return teamReceipt(toolName, raw, t);
  const value = jsonOf(raw);
  if (toolName === 'agent_runtime' && object(value) && Array.isArray(value.sessions) && count(value.total) && count(value.offset) && typeof value.truncated === 'boolean' && text(value.scope) && value.sessions.length <= 256 && value.sessions.every(item => object(item) && text(item.sessionId))) {
    const sessions = value.sessions as Record<string, unknown>[];
    const model = base('runtime', 'runtime', t('runtimeCounts', { shown: sessions.length, total: value.total, running: sessions.filter(item => item.status === 'running').length }), value);
    model.rows = sessions.slice(0, ROW_LIMIT).map(item => {
      const routes: [TechnicalTextKey, unknown][] = [['actualModel', item.actual], ['assignedModel', item.assigned], ['configuredModel', item.configured]];
      const selected = routes.find(([, route]) => object(route) && text(route.provider) && text(route.model));
      const route = selected?.[1];
      const modelLabel = selected && object(route) ? ` · ${t(selected[0])} ${safe(`${modelDisplayName(String(route.model))} · ${providerDisplayName(String(route.provider))}`, 140)}` : '';
      return { title: safe(String(item.label ?? item.sessionId)), detail: `${stateLabel(item.status, t)}${modelLabel}` };
    });
    model.omitted = sessions.length > ROW_LIMIT;
    return model;
  }
  if (toolName === 'configure_provider_policy' && object(value) && text(value.teamId) && text(value.memberName) && object(value.policy) && typeof value.policy.allowFallback === 'boolean') {
    return addFields(base('policy', 'policy', t('policyUpdated', { member: value.memberName, policy: t(value.policy.allowFallback ? 'fallbackEnabled' : 'fallbackDisabled') }), value), [['team', value.teamId]]);
  }
  if (toolName === 'schedule_create' && object(value) && text(value.id) && text(value.title, 1000) && text(value.scheduledAt) && text(value.state) && text(value.kind)) {
    return addFields(base('schedule', 'schedule', t('scheduled', { title: safe(value.title) }), value), [['time', value.scheduledAt], ['state', value.state], ['id', value.id]]);
  }
  if (toolName === 'browser_bridge' && object(value) && value.ok === true && object(value.data)) {
    const data = value.data;
    if (data.success === false) return null;
    if (['path', 'mimeType', 'image', 'images', 'screenshot', 'attachments', 'file', 'files'].some(key => Object.hasOwn(data, key))) return null;
    if (Array.isArray(data.tabs) && data.tabs.length <= 256 && data.tabs.every(tab => object(tab) && (count(tab.id) || count(tab.tabId)) && text(tab.url, 4096))) {
      const model = base('browser', 'browser', t('tabsCount', { count: data.tabs.length }), value);
      model.rows = data.tabs.slice(0, ROW_LIMIT).map(tab => ({ title: safe(String(tab.title ?? tab.url)), detail: safe(String(tab.url), 220) }));
      model.omitted = data.tabs.length > ROW_LIMIT; return model;
    }
    if (Array.isArray(data.tree) && data.tree.length <= 1024) return base('browser', 'browser', t('pageTree', { count: data.tree.length }), value);
    if (text(data.url, 4096) && count(data.tabId)) {
      try { const url = new URL(data.url); if (!['https:', 'http:'].includes(url.protocol)) return null; return addFields(base('browser', 'browser', t('pageOpened', { host: url.hostname }), value), [['url', data.url]]); }
      catch (_error) { return null; }
    }
    if (Object.hasOwn(data, 'value') && (count(data.tabId) || text(data.frameId))) return base('browser', 'browser', t('scriptReturned'), value);
    return null;
  }
  const args = argsOf(input);
  if (toolName === 'job_output' && text(args?.job_id)) {
    const status = /(?:^|\n)\[status: (running|stopping|completed|killed|failed)(?:, ([^\n]{0,1000}))?\]\s*$/.exec(raw);
    if (status) {
      const exit = /\bexit(?: code| status)?[ :=]+(-?\d+)\b/i.exec(status[2] ?? '');
      const detail = exit && Number(exit[1]) !== 0 ? ` · ${t('exitCode', { code: exit[1]! })}` : '';
      return addFields(base('job', 'job', t('jobState', { job: args.job_id, status: `${stateLabel(status[1], t)}${detail}` }), raw), [['state', status[2]]]);
    }
  }
  if (toolName === 'job_kill') {
    const cancelled = /^requested cancellation of job (\S{1,200})$/.exec(raw);
    if (cancelled) return base('job', 'job', t('cancellationRequested', { job: cancelled[1]! }), raw);
    const finished = /^job (\S{1,200}) had already finished \[status: (running|stopping|completed|killed|failed)(?:, [^\n]{0,1000})?\]$/.exec(raw);
    if (finished) return base('job', 'job', t('jobState', { job: finished[1]!, status: stateLabel(finished[2], t) }), raw);
  }
  if (toolName === 'job_list') {
    if (raw === '(no background jobs)') return base('job', 'job', t('jobsCount', { count: 0 }), raw);
    const lines = raw.split('\n');
    if (lines.length <= 256 && lines.every(line => /^\S{1,200} \[[^\]\n]{1,100}\] (running|stopping|completed|killed|failed) — .{1,1000}$/.test(line))) {
      const model = base('job', 'job', t('jobsCount', { count: lines.length }), raw);
      model.rows = lines.slice(0, ROW_LIMIT).map(line => ({ title: safe(line, 220), detail: '' })); model.omitted = lines.length > ROW_LIMIT; return model;
    }
  }
  return null;
}
