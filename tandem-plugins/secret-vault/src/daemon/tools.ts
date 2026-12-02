import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { VaultError, type JsonValue } from '../contract/common.ts'
import { RequestSecretSchema, UpsertEntryMetaSchema, type PendingSecretPrompt, type SecretPromptResult, type UpsertedEntryMeta, type UpsertEntryMetaInput } from '../contract/user.ts'
import { DaemonRpcError, sanitizeCaller, toVaultError, type VaultClientLike } from './rpc.ts'

export const VAULT_TOOL_NAMES = ['vault_list', 'vault_get', 'vault_save_metadata', 'vault_request_secret'] as const

/** Check whether a session is a subagent or task-scoped fork (including manager presets). */
export function isTaskOrSubagentSession(header: { origin?: unknown; agentPreset?: unknown }): boolean {
  return header.origin === 'subagent'
    || header.agentPreset === 'subagent'
    || header.agentPreset === 'subagent-readonly'
    || header.agentPreset === 'manager'
}

export const VAULT_GET_DESCRIPTION =
  '按名称、别名或 entryId 读取密码库凭据，可指定 password、username、api_key 或 otp。读取或使用前须获得用户在当前任务中的明确授权，备注不构成授权。浏览器填表优先使用 {{vault:<alias>}} 宏。严禁在回复、Git 或日志中回显凭据明文。'

export const VAULT_LIST_DESCRIPTION =
  '查询密码库中已登记条目的非敏感元数据（alias、name、category、site/baseUrl、username、fields、description），不返回任何密码或密钥明文。'

const metadataParameters = {
  alias: { type: 'string', description: '条目别名，例如 example-admin。' },
  category: { type: 'string', enum: ['account', 'api'], description: '账号密码（account）或密钥和 Token（api）。' },
  site: { type: 'string', description: '网站的域名或页面网址。' },
  username: { type: 'string', description: '已知的用户名或账号 ID。' },
  baseUrl: { type: 'string', description: '已知的 API Base URL。' },
  description: { type: 'string', description: '凭据用途或备注，对用户和 AI 可见。' },
} as const

interface CredentialTools {
  request(agent: Agent, prompt: Omit<PendingSecretPrompt, 'sessionId' | 'promptId' | 'existingEntryId'>, signal: AbortSignal): Promise<SecretPromptResult>
  saveMetadata(input: UpsertEntryMetaInput & { caller?: string }, signal: AbortSignal): Promise<UpsertedEntryMeta>
  resolveSessionId?(agent: Agent, signal: AbortSignal): Promise<string | undefined>
}

export function createDaemonVaultTools(
  client: VaultClientLike,
  isReadonlyAgent: (agent: Agent) => boolean,
  credentials?: CredentialTools,
): {
  definitions: ToolDefinition[]
  register(registry: { register(tool: ToolDefinition): () => void }): () => void
} {
  const vaultList = defineTool({
    name: 'vault_list',
    description: VAULT_LIST_DESCRIPTION,
    parameters: {
      query: {
        type: 'string',
        description: '可选搜索词，按 alias、name、site、baseUrl、username 或 description 不区分大小写过滤。',
      },
      category: {
        type: 'string',
        description: '可选类别过滤（如 account、api、login）。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec): Promise<JsonValue> {
      if (!exec.agent) throw new VaultError('EXECUTION_CAPABILITY_DENIED')
      const res = await client.list(
        {
          ...(typeof args.query === 'string' && args.query.trim() ? { query: args.query.trim() } : {}),
          ...(typeof args.category === 'string' && args.category.trim() ? { category: args.category.trim() } : {}),
        },
        exec.signal,
      )
      return res as unknown as JsonValue
    },
  })

  const vaultGet = defineTool({
    name: 'vault_get',
    description: VAULT_GET_DESCRIPTION,
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: '条目的 alias、name 或 entryId（不区分大小写）。',
      },
      field: {
        type: 'string',
        description: '可选字段名或别名（如 password、username、api_key、otp）；省略时返回该条目的全部字段。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec): Promise<JsonValue> {
      if (!exec.agent) throw new VaultError('EXECUTION_CAPABILITY_DENIED')
      if (typeof args.name !== 'string' || !args.name.trim()) {
        throw new VaultError('INVALID_REQUEST')
      }
      const caller = sanitizeCaller(`dsh-ai:${String(exec.agent.session.id)}`)
      const sessionId = await credentials?.resolveSessionId?.(exec.agent, exec.signal)
      const res = await client.get(
        {
          name: args.name.trim(),
          ...(typeof args.field === 'string' && args.field.trim() ? { field: args.field.trim() } : {}),
          ...(sessionId ? { sessionId } : {}),
          caller,
        },
        exec.signal,
      )
      return res as unknown as JsonValue
    },
  })

  const saveMetadata = defineTool({
    name: 'vault_save_metadata',
    description: '为保密输入占位符或现有条目补充非秘密元数据，返回条目信息和引用宏。',
    parameters: {
      target: { type: 'string', required: true, description: '保密输入的 sec_ ID、条目别名、名称或 entryId。' },
      name: { type: 'string', description: '条目的显示名称。' },
      ...metadataParameters,
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec): Promise<JsonValue> {
      if (!exec.agent || isReadonlyAgent(exec.agent) || isTaskOrSubagentSession(exec.agent.session.header)) throw new VaultError('EXECUTION_CAPABILITY_DENIED')
      const input = UpsertEntryMetaSchema.safeParse(args)
      if (!input.success) throw new VaultError('INVALID_REQUEST')
      const caller = sanitizeCaller(`dsh-ai:${String(exec.agent.session.id)}`)
      const req = { ...input.data, caller }
      try {
        const saved = await (credentials ? credentials.saveMetadata(req, exec.signal) : client.entriesUpsertMeta(req, exec.signal))
        const { entryId, alias, name, category, site, username, baseUrl, fields } = saved
        return { savedToVault: true, entryId, alias, name, category, fields, macro: `{{vault:${alias}}}`,
          ...(site == null ? {} : { site }), ...(username == null ? {} : { username }), ...(baseUrl == null ? {} : { baseUrl }) }
      } catch (error) {
        if (error instanceof DaemonRpcError && error.code === 'EPHEMERAL_SECRET') {
          const target = input.data.target
          return {
            savedToVault: false,
            alias: target,
            macro: `{{vault:${target}}}`,
            note: '用户选择了不保存到密码库，仅作为当前会话临时凭据使用；可按授权直接使用 macro 或调用 vault_get。',
          }
        }
        throw toVaultError(error)
      }
    },
  })

  const requestSecret = defineTool({
    name: 'vault_request_secret',
    description: '在当前对话显示保密表单，请用户输入凭据并选择是否保存到密码库。只返回处理结果和引用宏。',
    parameters: {
      ...metadataParameters,
      name: { type: 'string', required: true, description: '凭据显示名称，例如 Example Admin。' },
      askUsername: { type: 'boolean', description: '请用户填写或确认用户名或账号 ID。' },
      usernameLabel: { type: 'string', description: '用户名字段的显示标签。' },
      secretLabel: { type: 'string', description: '凭据字段的显示标签，例如系统访问令牌。' },
      saveByDefault: { type: 'boolean', description: '保存到密码库的初始选项，默认为 true。' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec): Promise<JsonValue> {
      if (!exec.agent || isReadonlyAgent(exec.agent) || isTaskOrSubagentSession(exec.agent.session.header)) throw new VaultError('EXECUTION_CAPABILITY_DENIED')
      if (!credentials) throw new VaultError('NOT_IMPLEMENTED')
      const input = RequestSecretSchema.safeParse(args)
      if (!input.success) throw new VaultError('INVALID_REQUEST')
      return credentials.request(exec.agent, input.data, exec.signal)
    },
  })

  const definitions = [vaultList, vaultGet, saveMetadata, requestSecret]
  return {
    definitions,
    register(registry) {
      const disposers = definitions.map(tool => registry.register(tool))
      return () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    },
  }
}
