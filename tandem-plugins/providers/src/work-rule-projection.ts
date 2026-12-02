/** Compile a Host working-rule projection without exposing route identifiers. */
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import { ROLE_INFO } from './role-identity.js';
import { readRoleManual, roleManualAccessMismatch, type RoleManual } from './role-manuals.js';
import { sessionSettings } from './policy-session.js';
import { workingRevision, type WorkRulesSample } from './session-expert-guide.js';

interface RuleProjection {
  settings: unknown;
  directory: unknown;
  roles: readonly string[];
  manualDir?: string;
}

/** Build revision and text in one synchronous pass after tool visibility is resolved. */
export function projectWorkRules(agent: Pick<Agent, 'session'>, tools: readonly ToolSchema[], host: RuleProjection): WorkRulesSample {
  const header = agent.session.header;
  const preset = header.agentPreset;
  const worker = preset === 'subagent-readonly' || preset === 'subagent' || header.origin === 'subagent' && preset !== 'manager';
  const manager = preset === 'manager';
  const role = worker ? sessionSettings(agent.session).identity?.role : manager ? 'manager' : undefined;
  const position = role ?? (worker ? '执行节点' : '主线');
  const readonly = preset === 'subagent-readonly' || role !== undefined && ROLE_INFO[role]?.access === 'read';
  const names = new Set(tools.map(tool => tool.name));
  const delegate = worker ? undefined : ['delegate', 'delegate_expert'].find(name => names.has(name));
  const catalog = ['list_subagent_models', 'list_models'].find(name => names.has(name));
  const canDelegate = delegate !== undefined;
  const canDelegateManager = !manager && !worker && delegate === 'delegate';
  const canAsk = names.has('ask_user_question');
  const roles = [...new Set(host.roles)];
  const manuals = new Map<string, RoleManual | undefined>([...new Set([...roles, ...(role ? [role] : [])])].map(id => {
    const manual = readRoleManual(id, host.manualDir);
    return [id, roleManualAccessMismatch(manual) ? undefined : manual];
  }));
  const capabilities = { position, readonly, delegate, canDelegateManager, canAsk, tools: [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) };
  const revision = {
    settingsRevision: workingRevision(host.settings),
    directoryRevision: workingRevision(host.directory),
    roleManualRevision: workingRevision([...manuals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    capabilityRevision: workingRevision(capabilities),
  };
  const ownManual = role === undefined ? undefined : manuals.get(role);
  return { revision, text: [
    `当前角色：${position}${readonly ? '（只读）' : ''}。按本会话所提供的工具和权限行事。`,
    '只有本块说明当前宿主规则；历史专家指南、手册引用或摘要中的旧能力说明不再是当前授权。',
    ...(ownManual?.body ? [ownManual.body] : []),
    ...(readonly ? ['只做阅读和分析，不改动文件或环境。'] : []),
    ...(manager ? ['拆分、委派和验收任务，向直属上级交接。'] : []),
    ...(names.has('send_message') && (worker || manager) ? ['需要上级决定时，用 send_message 向直属上级说明问题。'] : []),
    ...(canAsk ? ['需要真人决定时可用 ask_user_question。'] : []),
    ...(canDelegate ? [
      `可用 ${delegate} 委派。按任务难度选择角色，交接范围、输入、权限与验收条件；阶段完成后做一次整体审查。`,
      '权限由宿主校验；需要强制只读时选具备相应能力的目标。推荐池只作建议。',
      ...(catalog ? [`按需用 ${catalog} 查当前模型和来源；省略模型时采用当前角色推荐。`] : []),
      ...(canDelegateManager ? ['manager — 拆分、统筹与验收大型任务。'] : []),
      ...roles.map(id => {
        const info = ROLE_INFO[id], manual = manuals.get(id);
        return `${id}（${manual?.name ?? info?.label ?? id}，${info?.access === 'read' ? '只读' : '执行'}） — ${manual?.whenToUse ?? info?.description ?? ''}${manual ? `；交接：${manual.briefNeeds}` : ''}`;
      }),
    ] : []),
  ].join('\n') };
}
