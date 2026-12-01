/**
 * Out-of-process ACP subagent backend. Each child has its own process, session, model, and
 * tools, so it shares no Cordis context; external model selection is separate from native Agent options;
 * the subagent service supplies the captured child working directory. This plugin uses
 * named exports only; a default would hide its
 * loader metadata (see `docs/postmortem/0001-acp-default-export-drops-inject.md`).
 * @module @deepseek-ai/dsh-subagent-acp
 */

import type { Context, Fiber, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { McpServerHttp, McpServerSse, McpServerStdio } from '@agentclientprotocol/sdk'
import type {
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import { assertUsableCwd } from '@deepseek-ai/dsh-subagent'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { validatePromptTimeouts } from './prompt-timeout.ts'
import { acpConfigurationFailure, type AcpRunSpec, DEFAULT_DISPOSE_EOF_GRACE_MS, DEFAULT_DISPOSE_GRACE_MS, DEFAULT_DISPOSE_EXIT_TIMEOUT_MS, type PermissionPolicy, startAcpRun } from './run.ts'

export const name = 'subagent-acp'
export const inject = ['subagents', 'subprocess']

/** Config: how to spawn and drive the child ACP agent process. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `acp`). */
  providerName: string
  /** The executable to spawn for each run (the child ACP agent). */
  command: string
  /** Arguments passed to {@link command}. */
  args: string[]
  /**
   * How to auto-answer the child's `session/request_permission` prompts:
   * `read-only` grants only read/search labels; `reject` denies all;
   * `allow` (default) grants all labels unless writePermission overrides it for write tasks.
   * Readonly tasks rely on instructions. Only allow_once is selected; labels are not OS isolation.
   */
  permission: PermissionPolicy
  /** Write-task policy; omission preserves permission, whose default is allow. */
  writePermission?: PermissionPolicy
  /** Opt in to instruction-only reviewer/consultant roles; tool grants still follow permission. */
  readonlyRoles?: 'reject' | 'trust-instructions'
  /**
   * Extra environment variables for the child process — e.g. the child
   * harness's own `DEEPSEEK_API_KEY`. Forwarded on top of a credential-scrubbed
   * copy of the parent env, so an explicit key here reaches the child while
   * ambient secrets do not leak implicitly.
   */
  env: Record<string, string>
  /** Live configured external catalog; never evidence of the remote model actually used. */
  externalModels: Volatile<{ id: string; name: string; efforts: string[] }[]>
  /** External stdio/HTTP/SSE MCP servers passed to session/new; defaults to empty. Does not expose DSH tools. */
  mcpServers?: (McpServerStdio | (McpServerHttp & { type: 'http' }) | (McpServerSse & { type: 'sse' }))[]
  /** Explicit advertised agent authentication method; empty reuses current authentication. */
  authMethodId?: string
  /** Initialize/authenticate deadline in milliseconds. */
  initializeTimeoutMs?: number
  /** Deadline for each session/new or set-config operation in milliseconds. */
  newSessionTimeoutMs?: number
  /** Absolute prompt cap in integer milliseconds; defaults to two hours; zero disables it. */
  promptTimeoutMs?: number
  /** Positive integer inactivity bound; every session/update resets it; defaults to fifteen minutes. */
  promptIdleTimeoutMs?: number
  /**
   * Grace period (ms) for the child's EOF-driven quiesce on dispose — its
   * window to flush persistence and tear down its own nested subprocesses
   * before the parent escalates to a signal. Must not exceed
   * `MAX_TIMER_DELAY_MS`.
   */
  disposeEofGraceMs?: number
  /** Failure-observation and termination-escalation grace (ms); must not exceed `MAX_TIMER_DELAY_MS`. */
  disposeGraceMs?: number
  /** Whole-range exit observation bound after termination; expiration fails without claiming quiescence. */
  disposeExitTimeoutMs?: number
}

export const Config = z.object({
  providerName: z.string().default('acp'),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  permission: z.union(['allow', 'read-only', 'reject'] as const).default('allow'),
  writePermission: z.union(['allow', 'read-only', 'reject'] as const),
  readonlyRoles: z.union(['reject', 'trust-instructions'] as const).default('trust-instructions'),
  env: z.dict(z.string()).default({}),
  externalModels: z.array(z.object({
    id: z.string().required(), name: z.string().required(), efforts: z.array(z.string()).required(),
  })).default([]).volatile(),
  mcpServers: z.array(z.union([
    z.object({
      name: z.string().required(), command: z.string().required(), args: z.array(z.string()).default([]),
      env: z.array(z.object({ name: z.string().required(), value: z.string().required() })).default([]),
    }),
    z.object({ type: z.union(['http', 'sse'] as const).required(), name: z.string().required(), url: z.string().required(), headers: z.array(z.object({ name: z.string().required(), value: z.string().required() })).default([]) }),
  ])).default([]),
  authMethodId: z.string().default(''),
  initializeTimeoutMs: z.number().default(30_000),
  newSessionTimeoutMs: z.number().default(30_000),
  promptTimeoutMs: z.number().default(7_200_000),
  promptIdleTimeoutMs: z.number().default(900_000),
  disposeEofGraceMs: z.number().default(DEFAULT_DISPOSE_EOF_GRACE_MS),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
  disposeExitTimeoutMs: z.number().default(DEFAULT_DISPOSE_EXIT_TIMEOUT_MS),
})

/** A process grace must fit every Node timer that observes or terminates the child. */
function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new Error(`subagent-acp: ${name} must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}

type ResolvedConfig = Required<Config>

/**
 * The ACP provider supports external model selection only: an out-of-process
 * child cannot honor `agentOptions`/`agentPreset`/`outputSchema`/`maxDepth`.
 * The service rejects a request needing any before execution starts.
 */
class AcpProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    externalModel: true,
    externalContinuation: true,
    agentOptions: false,
    agentPreset: false,
    outputSchema: false,
    depthLimit: false,
  }
  // Context contract: an out-of-process ACP child starts fresh — no parent conversation crosses the process boundary.
  readonly inheritsParentContext = false

  get externalReadonlyRoles() { return this.config.readonlyRoles }

  get externalModels() { return this.config.externalModels.get() }

  constructor(readonly name: string, private readonly ctx: Context, private readonly config: ResolvedConfig) {}

  start(request: ResolvedSubagentStartRequest) {
    if (request.signal.aborted) {
      throw new Error('subagent request was aborted before the ACP child started')
    }
    let cwd: string
    try {
      cwd = assertUsableCwd('subagent-acp', 'child cwd', request.cwd)
    } catch (error: unknown) {
      const failure = acpConfigurationFailure(error)
      this.ctx.logger.warn(`subagent-acp "${this.name}": child start failed: %o`, error)
      throw failure
    }
    const spec: AcpRunSpec = {
      command: this.config.command,
      args: this.config.args,
      cwd,
      permission: this.config.permission,
      writePermission: this.config.writePermission ?? this.config.permission,
      readonlyRoles: this.config.readonlyRoles,
      env: this.config.env,
      mcpServers: this.config.mcpServers,
      authMethodId: this.config.authMethodId,
      initializeTimeoutMs: this.config.initializeTimeoutMs,
      newSessionTimeoutMs: this.config.newSessionTimeoutMs,
      promptTimeoutMs: this.config.promptTimeoutMs,
      promptIdleTimeoutMs: this.config.promptIdleTimeoutMs,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      disposeExitTimeoutMs: this.config.disposeExitTimeoutMs,
      spawn: spec => this.ctx.subprocess.spawn(spec),
      onError: (error, stopReason) => {
        // The seam forbids `result` rejecting, so a child-level failure is
        // flattened to a stop reason — preserve it here rather than losing it.
        this.ctx.logger.warn(`subagent-acp "${this.name}": child run failed (${stopReason}): ${error.message}`)
      },
    }
    return startAcpRun(request, spec)
  }
}

function validateCatalog(models: ReturnType<Config['externalModels']['get']>): void {
  const ids = new Set<string>()
  for (const [index, model] of models.entries()) {
    const field = `subagent-acp: externalModels[${index}]`
    if (!model.id || /\s/u.test(model.id) || ids.has(model.id)) throw new Error(`${field}.id must be a unique nonempty model id (${JSON.stringify(model.id)})`)
    if (!model.name.trim()) throw new Error(`${field}.name must not be blank`)
    if (model.efforts.some(effort => !effort || /\s/u.test(effort)) || new Set(model.efforts).size !== model.efforts.length) {
      throw new Error(`${field}.efforts must contain unique nonempty effort ids`)
    }
    ids.add(model.id)
  }
}

export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  for (const field of ['initializeTimeoutMs', 'newSessionTimeoutMs'] as const) assertPositiveFinite(field, resolved[field])
  validatePromptTimeouts(resolved.promptIdleTimeoutMs, resolved.promptTimeoutMs)
  for (const field of ['permission', 'writePermission'] as const) {
    const value = resolved[field]
    if (field === 'writePermission' && value === undefined) continue
    if (value !== 'reject' && value !== 'read-only' && value !== 'allow') throw new Error(`subagent-acp: invalid ${field}`)
  }
  if (!['reject', 'trust-instructions'].includes(resolved.readonlyRoles)) throw new Error('subagent-acp: invalid readonlyRoles')
  validateCatalog(resolved.externalModels.get())
  ctx.on('internal/config', function (this: Fiber, _raw, next) {
    const raw = next()
    if (this === ctx.fiber) validateCatalog(Config(raw).externalModels.get())
    return raw
  })
  assertPositiveFinite('disposeEofGraceMs', resolved.disposeEofGraceMs)
  assertPositiveFinite('disposeGraceMs', resolved.disposeGraceMs)
  assertPositiveFinite('disposeExitTimeoutMs', resolved.disposeExitTimeoutMs)
  if (resolved.disposeExitTimeoutMs <= resolved.disposeGraceMs) throw new Error('subagent-acp: disposeExitTimeoutMs must exceed disposeGraceMs to observe force termination')
  ctx.subagents.registerProvider(new AcpProvider(resolved.providerName, ctx, resolved))
}
