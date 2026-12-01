/**
 * The seam's consumer-facing contracts: request, result, and capability types
 * for {@link SubagentProvider}, plus the `subagent/start` and `subagent/end`
 * payloads that plugins and hosts observe. Internal control interfaces, such
 * as the manager host, belong with their implementation.
 *
 * @module @deepseek-ai/dsh-subagent/types
 */

import type { SubagentAdmissionSource } from './admission.ts'
import type { SubagentMessageMetadata } from './control-types.ts'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

/** Current concurrency capacity of one subagent tree; observing it reserves no slots. */
export interface SubagentCapacity {
  /** Occupied slots, including starting, resident, and stopping children; excludes the root. */
  readonly running: number
  /** Configured maximum; running may exceed it after the limit is lowered. */
  readonly limit: number
}

/** Identifies one subagent residency epoch across its lifecycle event pair. */
export type SubagentRunId = Branded<'SubagentRunId'>

/**
 * Brand a string as a {@link SubagentRunId}.
 * @param id - the raw run id.
 * @returns the same string, branded.
 */
export function SubagentRunId(id: string): SubagentRunId {
  return id as SubagentRunId
}

/** One managed child execution and its result delivery policy. */
export interface ManagedSubagentActivationSpec {
  /** Registered backend to use. */
  readonly provider: string
  /** Short task label retained in cataloged child membership. */
  readonly label: string
  /**
   * Requested name, unique among the parent's children: 1–32 lower-case
   * letters, digits, or hyphens starting with a letter, other than `lead`.
   * Omission selects the first free `agent-N`.
   */
  readonly name?: string
  /** Optional reserved identity for a local child; external backends allocate their own ids. */
  readonly childId?: SessionId
  /** Trusted consumer entry point; omission identifies a direct service call. */
  readonly source?: SubagentAdmissionSource
  /** Task, parent, and backend-supported execution options. */
  readonly request: Omit<SubagentStartRequest, 'label' | 'signal'>
  /** Trusted consumer's live route check immediately before materialization; omission adds no check. */
  readonly validateAdmission?: (signal: AbortSignal) => Promise<void>
  /** Match a top-level delegate call in the current parent plan; absence preserves unbatched delivery. */
  readonly batchCallId?: ToolCallId
  /** Cancellation before publication; callers own later cancellation through dispose. */
  readonly signal: AbortSignal
  /** Parent delivery notifies the model; caller delivery only returns the result. Local children always enter the parent catalog. */
  readonly delivery: 'parent' | 'caller'
}

/** Activation fields accepted directly by the alpha.3 runtime entry point. */
export type FlatSubagentActivationSpec = Omit<ManagedSubagentActivationSpec, 'request'> & ManagedSubagentActivationSpec['request']

/** Accepted activation input for both direct callers and shared delegation. */
export type SubagentActivationSpec = ManagedSubagentActivationSpec | FlatSubagentActivationSpec

/** A managed execution; disposal addresses this exact activation, never a later resume. */
export interface SubagentActivation {
  /** Stable identity of the child. */
  readonly childId: SessionId
  /**
   * Model-facing name: slash-separated names from the root when every creator
   * below the root is named, otherwise the child Session id.
   */
  readonly name: string
  /** Accepted inbox message, when the backend has a local inbox. */
  readonly messageId?: MessageId
  /**
   * Execution result after teardown settles and notifications are sent; capture failures reject.
   * Local teardown failures are reported by dispose() without replacing a captured result.
   * External teardown failure preserves captured output but settles as error with unverified cleanup.
   */
  readonly result: Promise<SubagentResult>
  /** Stop and release only this activation; rejects on teardown failure. */
  dispose(): Promise<void>
}

/** Model-facing names for a live member and its creator. */
export interface SubagentMemberNames {
  readonly self: string
  readonly parent?: string
}

/** A Host-owned residency hold; it admits no prompt and starts no turn. */
export interface SubagentLiveAcquisition {
  /** Exact live identity for Host services that require an Agent. */
  readonly agent: Agent
  /** Release only this hold, idempotently; accepted work keeps its native lifetime. */
  release(): void
}

/**
 * Authority under which one interrupt request is admitted. `user` carries the
 * durable direct-parent address checked against the live target or parent catalog; `ancestor` carries
 * the exact live Agent object that must own the target directly.
 */
export type SubagentInterruptAuthority =
  | { readonly kind: 'user'; readonly parentSessionId?: SessionId }
  | { readonly kind: 'ancestor' | 'parent'; readonly agent: Agent }

/** Options for one model-authored message inside a real subagent tree. */
export interface SubagentSendMessageOptions extends SubagentMessageMetadata {
  /** Trusted Host subsystem name for a notice; not exposed to model tools. */
  readonly systemNotice?: string
  /** Caller cancellation, owning the operation only until inbox acceptance. */
  readonly signal: AbortSignal
}

/**
 * Observe-only identifying detail for a published subagent run, carried by
 * `subagent/start` and `subagent/end`. Local and external activations share it.
 */
export interface SubagentRunInfo {
  /** Unique identity shared by one residency epoch's start/end pair. */
  readonly runId: SubagentRunId
  /**
   * Provider name recorded when the child was first created, retained even
   * after that provider is unregistered.
   */
  readonly provider: string
  /** Durable direct creator, independent of the live subagent tree root. */
  readonly parentSessionId: SessionId
  /** The child agent's id. */
  readonly id: SessionId
  /** Whether this activation owns a local Agent, fixed at publication. */
  readonly local: boolean
}

/**
 * Observe-only outcome detail for a settled subagent run, carried by
 * `subagent/end` and paired with one {@link SubagentRunInfo} by `runId`.
 */
export interface SubagentRunEndInfo extends SubagentRunInfo {
  /** The terminal stop reason. */
  readonly stopReason: SubagentResult['stopReason']
  /** Failed external cleanup, independent of model/configuration evidence. */
  readonly cleanup?: SubagentResult['cleanup']
  /** External model evidence, independent of the terminal reason and assistant output. */
  readonly modelReceipt?: SubagentModelReceipt
  /**
   * The child's final assistant output, selected by the same rule as
   * {@link SubagentResult.output}; absent on infrastructure rejection or when
   * the child produced none.
   */
  readonly lastAssistantMessage?: readonly ContentBlock[]
}

/** Content-free external progress observed in the host clock domain. */
export interface SubagentActivity {
  readonly lastActivityAt: number
  readonly updateCounts: Readonly<Record<string, number>>
  /** Latest context occupancy the external agent reported, when it reports one. */
  readonly usage?: { readonly usedTokens: number; readonly windowTokens?: number }
  /** Token totals the external agent reported for its last completed prompt. */
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly total: number
    readonly cacheRead?: number
    readonly cacheWrite?: number
    readonly thought?: number
  }
}

/**
 * Start-time options supported by a registered backend. The manager checks
 * every requested option before preparing a local child or starting an external
 * execution. depthLimit controls maxDepth; the remaining flag names match
 * SubagentStartRequest fields.
 */
export interface SubagentCapabilities {
  /** External model selection; omission means unsupported, independently of host Agent options. */
  readonly externalModel?: boolean
  /** Reattach to a remote session in a fresh execution, subject to the remote receipt. */
  readonly externalContinuation?: boolean
  readonly agentOptions: boolean
  /** Supports selecting a preset independently of the parent's composition. */
  readonly agentPreset: boolean
  readonly outputSchema: boolean
  readonly depthLimit: boolean
}

/**
 * Task and optional capabilities supplied to a backend. The activation spec
 * shares these task options and defines its own label and cancellation policy.
 */
export interface SubagentStartRequest {
  /** Trusted task instructions repeated and logged on external continuation; omitted means no added preamble. */
  readonly continuationInstructions?: string
  /** Whether the external task belongs to a read-only role; omitted retains conservative historical policy. */
  readonly externalReadonlyTask?: boolean
  /** Optional trusted progress observer; backends without telemetry omit calls. Never carries update content. */
  readonly onActivity?: (activity: SubagentActivity) => void
  /** Exact external model and optional effort; omission leaves remote defaults. Requires externalModel capability. */
  readonly externalModel?: ExternalModelSelection
  /** Initial child directory; relative paths resolve against the parent's current directory. Omitted inherits that directory at start. */
  readonly cwd?: string
  /**
   * Independent preset id; omission joins the parent's current generation.
   * Requires a provider with `capabilities.agentPreset` that does not inherit
   * parent context.
   */
  readonly agentPreset?: string
  /** Optional short display label persisted with a session-backed child. */
  readonly label?: string
  /** Initial task; local continuable children record it as a message from the parent agent. */
  readonly prompt: ContentBlock[]
  /**
   * The spawning agent. Its effective directory supplies the default cwd;
   * in-process children retain its origin, lineage, and delegation depth.
   */
  readonly parent: Agent
  /**
   * Cancellation signal from the spawning context (the tool's `exec.signal`).
   * This is the canonical cancellation channel both before and after startup:
   * a provider rejects `start()` after cleaning partial resources when it
   * fires before the run is published, and cancels the published run's
   * remaining turn work when it fires afterward.
   */
  readonly signal: AbortSignal
  /**
   * Optional host-Agent provider, model, reasoning-effort, and output-token
   * overrides. Requires {@link SubagentCapabilities.agentOptions}; in-process
   * providers resolve them against the parent's current model choice and
   * output-token limit, while the DSH SDK provider merges them over its instance defaults
   * before initializing the separate child runtime.
   */
  readonly agentOptions?: AgentOptions
  /**
   * Object-rooted JSON Schema within `assertObjectJsonSchema`'s enforced subset. Start rejects
   * unsupported schemas or providers without the capability. Data must be plain host-realm JSON;
   * a successful child returns the matching value as {@link SubagentResult.structured}.
   */
  readonly outputSchema?: ObjectJsonSchema
  /**
   * Optional absolute delegation-depth cap for the child being started: its
   * computed depth must be less than or equal to this non-negative safe
   * integer. Requires {@link SubagentCapabilities.depthLimit}; rejected at
   * start otherwise.
   */
  readonly maxDepth?: number
}

/** Provider-facing request with an absolute directory selected before startup. */
export interface ResolvedSubagentStartRequest extends SubagentStartRequest {
  /** Absolute child directory captured from the parent or explicit request. */
  readonly cwd: string
  /** Host-reserved node identity that managed providers should use for a fresh start. */
  readonly hostChildId?: SessionId
  /** Manager-owned remote reattachment; never a request to create a replacement session. */
  readonly continuation?: { readonly childId: SessionId; readonly remoteSessionId: string; readonly state?: string }
}

/**
 * What the continuation manager asks a provider for while materializing one
 * continuable child's FIRST activation. The manager has already reserved the
 * durable child identity and owns every later operation, so this request
 * carries only what distinguishes a fresh child from one seeded with parent
 * history.
 */
export interface ContinuableCreateRequest {
  /** Absolute initial directory captured before provider preparation. */
  readonly cwd: string
  /** The reserved durable child session id, for provider diagnostics. */
  readonly sessionId: SessionId
  /** The delegating parent agent whose history a seeding provider reads. */
  readonly parent: Agent
  /**
   * Caller cancellation, which owns preparation only until the manager accepts
   * the initial prompt into the child's inbox.
   */
  readonly signal: AbortSignal
}

/**
 * A provider's detached contribution to one continuable child's creation. This
 * is DATA, never a capability: it carries no Agent, `AgentHandle`, prompt
 * delivery, result, disposal, or resume operation, because the continuation
 * manager owns the child's whole lifecycle after preparation.
 */
export interface ContinuableCreateSpec {
  /**
   * Unmodified completed-turn prefix of the parent's log, contiguous from seq
   * 0 with lossless JSON and balanced steps and turns; absent for a fresh child.
   * The manager uses its length as the fork cut and stores the prefix as
   * supplied, so a transformed prefix would diverge from the parent history.
   */
  readonly seed?: readonly SessionEvent[]
}

/**
 * Why a subagent run ended. Merge-extensible (a backend may add variants);
 * consumers branch on the known cases and fall through `default`. The known
 * cases mirror the harness turn-end vocabulary so the tool layer can map a
 * non-`completed` result to an `isError` tool result.
 */
export interface SubagentStopReasonMap {
  /** The child finished its turn normally. */
  completed: 'completed'
  /** Cancelled through the request signal or disposal. */
  aborted: 'aborted'
  /** Model or transport failure. */
  error: 'error'
  /** The child hit its token ceiling before finishing. */
  'max-tokens': 'max-tokens'
  /** The child declined the task. */
  refusal: 'refusal'
}

/** The union over {@link SubagentStopReasonMap} — widens automatically as backends merge in variants. */
export type SubagentStopReason = SubagentStopReasonMap[keyof SubagentStopReasonMap]

/** Opaque external model identifiers and effort values, validated by the backend against its remote catalog. */
export interface ExternalModelSelection {
  readonly model: string
  /** Omission keeps the remote effort default; never inferred from the model name. */
  readonly effort?: string
}

/** A timestamped ACP configuration receipt; it does not identify a model execution. */
export interface SubagentModelConfigEvidence {
  readonly source: 'session/new' | 'session/resume' | 'session/load' | 'session/set_config_option' | 'config_option_update'
  readonly observedAt: string
  /** Validated routing options only; arbitrary remote titles and metadata are not retained. */
  readonly configOptions: readonly { readonly id: string; readonly currentValue: string }[]
}

/** Requested selection, remote configuration confirmation, and actual request evidence are independent facts. */
export interface SubagentModelReceipt {
  /** External read-only is instruction-based, not an OS sandbox guarantee. */
  readonly readonly?: 'instruction-only'
  readonly sandbox?: 'not-guaranteed'
  /** This turn's denied ACP permissions; closed labels only, never command text. Absence is no recorded denial. */
  readonly permissionDenied?: {
    readonly count: number
    readonly kinds: readonly ('read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other' | 'unknown')[]
    readonly policy: 'reject' | 'read-only' | 'allow'
  }
  readonly requested?: ExternalModelSelection
  readonly configured?: ExternalModelSelection & { readonly source: 'acp-config-options'; readonly confirmedAt: string }
  /** Absent means actual model and effort are unverified, even when configured is present. */
  readonly actual?: ExternalModelSelection & { readonly source: string; readonly observedAt: string }
  readonly remoteSessionId?: string
  /** Present only when remote reattachment was advertised. State is backend-owned, credential-free policy data. */
  readonly continuation?: { readonly state?: string }
  readonly evidence?: readonly SubagentModelConfigEvidence[]
}

/**
 * The terminal outcome of a subagent run, resolved by {@link SubagentRun.result}.
 */
export interface SubagentResult {
  /** Present when external cleanup failed; absence alone supplies no additional cleanup guarantee. */
  readonly cleanup?: { readonly status: 'failed'; readonly quiescence: 'unverified' }
  /** External backend receipt; absence supplies no evidence about the actual model. */
  readonly modelReceipt?: SubagentModelReceipt
  /**
   * The child's final assistant output is the content of its last non-empty
   * assistant message. Empty-content messages, including usage-only messages,
   * are skipped. Without a non-empty message, the output is its accumulated
   * assistant text stream, or `[]` when the child produced neither.
   */
  readonly output: readonly ContentBlock[]
  /**
   * The structured result after a requested `outputSchema` was successfully
   * satisfied. Requesting a schema does not guarantee presence: a provider can
   * end with `stopReason: 'error'` when the child fails or finishes without a
   * valid capture. The structured value is validated against the requested
   * output schema by the provider; `unknown` here because the seam is
   * schema-agnostic.
   */
  readonly structured?: unknown
  /**
   * Provider-authored, non-assistant failure detail for a non-`completed`
   * result. Providers keep this text free of tool inputs, file contents,
   * environment values, credentials, and raw protocol payloads, and limit it
   * to 4096 UTF-8 bytes. Consumers present it separately from {@link output}.
   */
  readonly diagnostic?: string
  /** Why the run ended. A non-`completed` reason means `output` may be partial. */
  readonly stopReason: SubagentStopReason
}

/**
 * Backend execution handle owned directly by the activation registry.
 * A result may become available before resource release; the manager always
 * disposes the handle and awaits cleanup. Backend startup failures clean up
 * partial resources before rejecting, while accepted execution failures settle
 * through result.
 */
export interface SubagentRun {
  /** Provider-minted id, unique across all parents, providers, and local Sessions in this runtime. */
  readonly id: SessionId
  /**
   * Resolves with the child's terminal {@link SubagentResult} when the run
   * settles. Does NOT reject on a child-level failure — a model/transport
   * failure resolves with `stopReason: 'error'` so the consumer maps it to an
   * `isError` tool result. Rejects on an infrastructure fault the seam cannot
   * represent as a stop reason.
   */
  readonly result: Promise<SubagentResult>
  /**
   * Cancel remaining work, reach child quiescence, and release resources.
   * Idempotent.
   */
  dispose(): Promise<void>
}

/**
 * One registered transport for running child agents. Providers are trusted
 * same-process implementations; callers treat descriptors and returned values
 * as borrowed immutable data. The service may call one provider concurrently
 * for distinct children. Providers isolate operation-local mutable state; a
 * shared capacity controller may delay an operation but must not couple its
 * settlement or cleanup to a sibling.
 */
export interface SubagentProvider {
  /** Unique registry name (e.g. `spawn`, `fork`, `acp`). */
  readonly name: string
  /** The start-time features this provider supports (see {@link SubagentCapabilities}). */
  readonly capabilities: SubagentCapabilities
  /** Deployment-configured external catalog, not remote discovery or execution evidence. Absent means no external catalog. */
  /** Deployment opt-in for instruction-only reviewer/consultant admission; absent rejects. */
  readonly externalReadonlyRoles?: 'reject' | 'trust-instructions'
  readonly externalModels?: readonly { readonly id: string; readonly name: string; readonly efforts: readonly string[] }[]
  /**
   * Whether the child sees the parent's completed-turn prefix. This is descriptive, not a
   * service-validated start capability: the model-facing tool derives truthful wording from it.
   * It says nothing about tool registration, injected services, or authority inheritance.
   */
  readonly inheritsParentContext: boolean
  /**
   * Optional static provider-owned provider/model route for child Agent
   * options. Consumers merge tool/model overrides over these values before
   * preflight; providers whose route derives from the parent omit it. The value
   * is detached immutable data and requires `agentOptions` support.
   */
  readonly agentRouteDefaults?: Readonly<{ provider: string; model: string }>
  /**
   * Establish one external execution and return its owned handle.
   * The service has already validated that every requested start-time
   * capability is supported. Before fulfillment, the provider owns setup and
   * cleans any unpublished partial resources before rejecting. Ownership transfers on
   * fulfillment; subsequent turn or infrastructure failure settles through
   * the returned run. Distinct starts may overlap; cancellation, failure,
   * result settlement, and disposal remain independent for each run.
   */
  start?(request: ResolvedSubagentStartRequest): Promise<SubagentRun>
  /**
   * OPTIONAL (continuable-creation capability): contribute the detached
   * creation inputs that distinguish this provider's continuable children —
   * only whether the child session is seeded with parent history. Method
   * presence selects local activation execution. Providers without it execute
   * through start and do not accept subsequent messages.
   *
   * This is the provider's ONLY participation in a continuable child. The
   * continuation manager owns identity reservation, composition, Agent
   * creation, prompt delivery, cold resume, ownership, and disposal, so a
   * provider never sees the child's Agent, handle, turns, or teardown.
   * Distinct preparations may overlap; each follows its own signal and returns
   * data belonging only to `request.sessionId`.
   */
  prepareContinuable?(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec>
}
