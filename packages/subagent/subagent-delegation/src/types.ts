/** Consumer-neutral requests and deployment-owned delegation permissions. */
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentActivity, ManagedSubagentActivationSpec, SubagentProvider } from '@deepseek-ai/dsh-subagent'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ModelSelectionPolicy } from './model-selection.ts'
import type { PresetSelectionConfig } from './preset-selection.ts'

/** Deployment configuration registered by a tool or orchestration plugin, never model JSON. */
export interface DelegationConfig extends PresetSelectionConfig {
  /** Default registered backend, such as spawn or fork. */
  readonly provider: string
  /** Explicit alternate backend used only for inheritContext=true; omission forbids switching. */
  readonly forkProvider?: string
  /** External backend allowlist. Omission forbids that path; native preset defaults never apply to it. */
  readonly externalProviders?: readonly string[]
  /** Child defaults merged with compatible parent route values. */
  readonly agentOptions?: AgentOptions
  /** Deployment depth cap; omission reads the current Host setting. */
  readonly maxDepth?: number | 'provider-managed'
  /** Whether callers may request child LLM overrides. */
  readonly modelSelectionEnabled?: boolean
  /** Sample the current Host setting for discovery and model selection. */
  readonly modelSelectionSettings?: boolean
  /** Require selected routes to be in that Host pool at resolution and activation; omitted leaves the pool advisory. */
  readonly enforceHostModelPool?: boolean
  /** Explicit deployment allowlist, independent of the Host setting. */
  readonly modelSelectionPolicy?: ModelSelectionPolicy
  /** Check the exact route against live deployment restrictions; omission adds none. */
  readonly validateRoute?: (parent: Agent, route: DelegationRoute, starting: boolean) => void
}

/** Exact execution route selected before activation. */
export interface DelegationRoute {
  readonly provider: string
  readonly model: string
}

/** Verified features of the selected execution target, not model request evidence. */
export interface DelegationTarget {
  readonly route: DelegationRoute | undefined
  readonly capabilities: {
    readonly inheritsHistory: boolean
    readonly interactive: boolean
    readonly readonlyIsolation: 'enforced-preset' | 'instruction-only' | 'unsupported'
    readonly outputSchema: boolean
    readonly cancellation: true
  }
}

/** Opaque registration permission, valid only while its registering Context remains mounted. */
export interface DelegationPolicy {
  /** Instance-local token, not a tool name. */
  readonly token: symbol
}

/** One task with no model-facing schema or tool-registry dependency. */
export interface DelegationRequest {
  /** Trusted task instructions repeated and logged on external continuation; omitted means no added preamble. */
  readonly continuationInstructions?: string
  /** Whether the external task belongs to a read-only role; omitted retains conservative historical policy. */
  readonly externalReadonlyTask?: boolean
  /** Task content; text becomes a single text block. */
  readonly prompt: string | readonly ContentBlock[]
  /** Human-readable child task name. */
  readonly label: string
  readonly name?: string
  /** Optional independent child preset, restricted to the registered allowlist. */
  readonly agentPreset?: string
  /** Select a deployment-allowed external backend instead of a native LLM route. Requires externalModel. */
  readonly externalProvider?: string
  /** Trusted external progress sink; omitted for consumers that do not collect telemetry. */
  readonly onActivity?: (activity: SubagentActivity) => void
  /** External agent selection; never merged with native Agent options. */
  readonly externalModel?: { readonly model: string; readonly effort?: string }
  /** Optional exact route override; provider and model must be supplied together. */
  readonly provider?: string
  readonly model?: string
  /** Omission keeps compatible reasoning effort or uses the changed route's default. */
  readonly reasoningEffort?: string
  /** Choose the registered context-inheriting backend, without inheriting permissions. */
  readonly inheritContext?: boolean
  /** Optional initial directory; omission captures the parent's current directory. */
  readonly cwd?: string
  /** Optional local child id; omission allocates an id when reservation hooks are used. */
  readonly childId?: SessionId
  /** Optional object-rooted output schema, passed to the structured-output runtime. */
  readonly outputSchema?: ObjectJsonSchema
  /** Default parent notification, or caller-owned workflow result collection. */
  readonly delivery?: 'parent' | 'caller'
  /** Admission attribution; omission identifies a direct service consumer. */
  readonly source?: 'tool' | 'workflow' | 'remote' | 'service'
}

/** Resolved, single-use permission to start one child; mutation does not change the owned spec. */
export interface DelegationSpec {
  /** Backend selected by the registered configuration. */
  readonly provider: string
  /** Optional caller-supplied reserved local identity. */
  readonly childId?: SessionId
}

/** Identity preparation hooks; both are awaited before initial task submission. */
export interface DelegationStartHooks {
  /** Static assistant delegate's call id; omit for direct services and nested calls. */
  readonly batchCallId?: ToolCallId
  /**
   * Prepare external identity/policy state under the reserved local id before creation.
   * Return a disposer for temporary state; it runs on success, failure, and cancellation.
   */
  readonly onChildReserved?: (childId: SessionId) => void | (() => void) | Promise<void | (() => void)>
  /** Append and flush child-owned identity records before its first model request. */
  readonly beforeChildStart?: (child: Agent, signal: AbortSignal) => void | Promise<void>
}

/** Private resolved state retained by the service, not accepted from callers. */
export interface ResolvedDelegation {
  readonly activation: Omit<ManagedSubagentActivationSpec, 'signal'>
  readonly policy: DelegationPolicy
  readonly parent: Agent
  readonly provider: SubagentProvider
  readonly target: DelegationTarget
  readonly revalidate: (signal: AbortSignal) => Promise<void>
}
