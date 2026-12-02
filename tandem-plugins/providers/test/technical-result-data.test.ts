import test from 'node:test';
import assert from 'node:assert/strict';
import { technicalResultModel, technicalResultRaw, technicalResultZh, technicalResultEn, type TechnicalTranslate, type TechnicalResultInput } from '../src/client/technical-result-data.js';
const t: TechnicalTranslate = (key, values = {}) => Object.entries(values).reduce((out, [name, value]) => out.replaceAll(`{${name}}`, String(value)), String(technicalResultZh[key]));
const input = (value: unknown, args: unknown = {}): TechnicalResultInput => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: false, call: { argsRaw: JSON.stringify(args) } });

test('recognizes runtime, policy, schedule and browser formats without exposing unbounded fields', () => {
  const runtime = technicalResultModel('agent_runtime', input({ scope: 'team', checkedAt: 1, total: 20, offset: 0, truncated: false, sessions: Array.from({ length: 20 }, (_, i) => ({ sessionId: `s${i}`, label: `member${i}`, status: i === 0 ? 'running' : 'completed' })) }), t)!;
  assert.equal(runtime.rows.length, 12); assert.equal(runtime.omitted, true); assert.match(runtime.summary, /20\/20.*1 个执行中/);
  const policy = technicalResultModel('configure_provider_policy', input({ teamId: 'team', memberName: 'member', policy: { allowFallback: false } }), t)!;
  assert.match(policy.summary, /固定模型/);
  assert.equal(technicalResultModel('schedule_create', input({ id: 'schedule', title: 'Review', kind: 'delay', state: 'pending', scheduledAt: '2026-10-29T12:00:00Z' }), t)?.kind, 'schedule');
  const tabs = technicalResultModel('browser_bridge', input({ ok: true, data: { tabs: [{ id: 1, title: 'Page', url: 'https://example.test/?token=secret' }] } }), t)!;
  assert.match(tabs.summary, /1 个标签页/); assert.doesNotMatch(tabs.raw, /secret/);
  assert.equal(technicalResultModel('browser_bridge', input({ ok: true, data: { tabId: 1, url: 'https://example.test/page' } }), t)?.summary, 'example.test');
});

test('AgentTeams receipts follow installed output grammars rather than extracting arbitrary JSON', () => {
  const messages: [string, string, RegExp][] = [
    ['agent_teams_send_message', 'Message msg-1 captain → reviewer delivered via inbox.', /captain → reviewer/],
    ['agent_teams_create_task', 'Task "Review" created as t1 (status pending, kind review, assigned to reviewer).', /t1.*Review/],
    ['agent_teams_update_task', 'Task t1 attempt 2 → completed\nOutput: done', /t1.*已完成/],
    ['agent_teams_claim_task', 'Task t1 claimed by reviewer (attempt 2, attempt_id attempt-2, status in_progress).\nKind: review', /t1.*进行中/],
    ['agent_teams_reassign_task', 'Task t1 reassigned reviewer → captain (attempt 3, status claimed, attempt_id attempt-3).', /t1.*已领取/],
    ['agent_teams_amend_task', 'Task t1 contract amended (objective); 2 revision(s) on record, status pending. New contract: {"objective":"review"}', /t1/],
  ];
  for (const [name, raw, summary] of messages) assert.match(technicalResultModel(name, input(raw), t)?.summary ?? '', summary);
  const snapshot = 'Team "Example"\nViewing as: captain\nMembers (2):\n  - reviewer [member] running/working\nTasks (1):\n  - t1 [completed] review attempt 1 Review → reviewer\nCaptain inbox (0):';
  const team = technicalResultModel('agent_teams_status', input(snapshot), t)!;
  assert.equal(team.rows.length, 1); assert.match(team.summary, /2 位成员.*1 项任务/);
  assert.equal(technicalResultModel('agent_teams_update_task', input('{"status":"completed"}'), t), null);
});

test('job output derives status only from the documented suffix and keeps stdout as raw data', () => {
  const raw = '{"status":"failed","message":"application-owned JSON"}\n[status: completed]';
  const model = technicalResultModel('job_output', input(raw, { job_id: 'job-1' }), t)!;
  assert.match(model.summary, /job-1.*已完成/); assert.match(model.raw, /application-owned JSON/);
  assert.equal(technicalResultModel('job_output', input(raw), t), null);
  assert.equal(technicalResultModel('job_output', input('arbitrary output', { job_id: 'job-1' }), t), null);
  assert.match(technicalResultModel('job_kill', input('requested cancellation of job job-1'), t)?.summary ?? '', /已请求取消/);
  assert.match(technicalResultModel('job_list', input('job-1 [shell] running — build\njob-2 [shell] completed — test'), t)?.summary ?? '', /2 个后台任务/);
});

test('errors, media, files, unknown tools and oversized input keep the native renderer', () => {
  const good = input({ teamId: 'team', memberName: 'member', policy: { allowFallback: true } });
  assert.equal(technicalResultModel('configure_provider_policy', { ...good, isError: true }, t), null);
  assert.equal(technicalResultModel('bash', good, t), null);
  assert.equal(technicalResultModel('configure_provider_policy', input({ teamId: 'team', policy: {} }), t), null);
  assert.equal(technicalResultModel('agent_runtime', input('x'.repeat(131073)), t), null);
  for (const extra of [{ type: 'image' }, { type: 'resource_link' }, { type: 'audio' }]) assert.equal(technicalResultModel('configure_provider_policy', { ...good, content: [...good.content, extra] }, t), null);
  for (const data of [{ path: '/tmp/image.png', mimeType: 'image/png' }, { success: false, value: 1, tabId: 1 }, { value: {}, attachments: [] }]) assert.equal(technicalResultModel('browser_bridge', input({ ok: true, data }), t), null);
  assert.equal(technicalResultModel('browser_bridge', input({ ok: false, error: { code: 'FAILED' } }), t), null);
});

test('raw details redact credential fields and bound nested objects, arrays and text', () => {
  const raw = technicalResultRaw({ password: 'secret-one', nested: { 'x-api-key': 'secret-two', private_key: 'secret-three', authorization: 'Bearer secret-four' }, url: 'https://name:pass@example.test/path?token=secret-five', ordinary: 'useful', huge: Array.from({ length: 500 }, () => 'value') });
  assert.doesNotMatch(raw, /secret-|name:pass/); assert.match(raw, /useful/); assert.match(raw, /redacted/); assert.ok(raw.length <= 16000);
  assert.equal(technicalResultRaw('line one\nline two'), 'line one\nline two');
  const deep: Record<string, unknown> = {}; let current = deep; for (let i = 0; i < 10000; i++) { const next = {}; current.child = next; current = next; }
  assert.ok(technicalResultRaw(deep).length < 1000);
  assert.ok(technicalResultRaw('x'.repeat(50000)).length <= 16000);
});

test('all card locale keys have English and Chinese values', () => {
  assert.deepEqual(Object.keys(technicalResultEn).sort(), Object.keys(technicalResultZh).sort());
});


test('runtime model labels use actual, then assigned, then historical configured data', () => {
  const sessions = [
    { sessionId: 'one', status: 'running', assigned: { provider: 'codex', model: 'assigned' }, actual: { provider: 'codex', model: 'actual' } },
    { sessionId: 'two', assigned: { provider: 'codex', model: 'assigned' }, configured: { provider: 'codex', model: 'configured' } },
    { sessionId: 'old', configured: { provider: 'codex', model: 'configured' } },
    { sessionId: 'minimal' },
  ];
  const model = technicalResultModel('agent_runtime', input({ scope: 'team', total: 4, offset: 0, truncated: false, sessions }), t)!;
  assert.match(model.rows[0]!.detail, /实际模型 Actual · Codex/);
  assert.match(model.rows[1]!.detail, /分配模型 Assigned · Codex/);
  assert.match(model.rows[2]!.detail, /配置模型 Configured · Codex/);
  assert.equal(model.rows[3]!.detail, '状态未知');
});

test('a completed job with an explicit nonzero exit retains the failure evidence in its summary', () => {
  const model = technicalResultModel('job_output', input('output\n[status: completed, exit code 2]', { job_id: 'job-1' }), t)!;
  assert.match(model.summary, /退出码 2/);
});
