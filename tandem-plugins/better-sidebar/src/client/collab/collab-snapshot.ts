/**
 * The collaboration-tree contract (设计稿 5.5 / 6.2, 第二阶段方案 §6 §8).
 *
 * This file IS the snapshot format the future Host plugin
 * `dsh-hypo-collaboration` emits (`snapshot.ts` there, shared with
 * `list_agents`). Better Sidebar's views depend only on these types plus
 * {@link CollabDataSource} / {@link CollabActions}; until the Host plugin is
 * loaded, `native-adapter.ts` maps the native feeds (session list, subagent
 * catalog projection, `subagents.live`, VSP `routeVisibility`) onto the same
 * shape.
 *
 * Every field documents its MEANING and its SOURCE. "Host:" lines describe
 * what the Host plugin must supply; "Native:" lines describe what the native
 * adapter can derive today (absent = the adapter leaves it undefined).
 *
 * Invariants the Host must keep:
 * - `id` / `parentId` are REAL session ids and the REAL parent link; no
 *   visual regrouping (workflow runs, folds) is ever written into them.
 * - `runtime.actual` comes only from this session's verified execution receipt; a
 *   missing record stays missing (the UI says "未知"), never the configured
 *   or assigned route.
 * - Own usage excludes fork-inherited history. Workload pressure can include inherited messages still visible in the request.
 * - Money only when real pricing is known; otherwise tokens.
 */
import type { AgentRoute, AgentRuntime } from '../agent-runtime.ts'

/**
 * Display state of one node. `idle` and `done` are DIFFERENT facts:
 * - `idle` — a resident node with no terminal delivery: it finished a turn
 *   and can take more work (never folded away as "finished");
 * - `done` — a terminal result/delivery exists (auto-folds).
 * `waiting-user` belongs to Main / Manager only ({@link canAskUser}); other
 * roles with a question are `asking-parent`. `queued` = has unmet
 * dependencies or waits for a concurrency slot and has not started.
 *
 * Host: from the authority/projection (turn state, children, question
 * projection, delegation result records). Native: running from the session
 * summary run bit; done/error/cancelled only from terminal evidence (workflow
 * member outcome, team roster status); idle otherwise.
 */
export type CollabNodeState =
  | 'running'
  | 'waiting-children'
  | 'waiting-user'
  | 'asking-parent'
  | 'queued'
  | 'idle'
  | 'unknown'
  | 'done'
  | 'error'
  | 'cancelled'

/** main = the root conversation; manager = a Manager-preset child; worker = every execution/readonly role. */
export type CollabNodeKind = 'main' | 'manager' | 'worker'

/**
 * Role ids of the expert table (方案 §3). `manager` is a tree position, not a
 * routing role, and pairs with `kind: 'manager'`.
 */
export const COLLAB_ROLE_IDS = [
  'executor-light', 'executor', 'mentor', 'reviewer', 'consultant',
  'writer', 'frontend', 'media', 'computer',
] as const
export type CollabRoleId = typeof COLLAB_ROLE_IDS[number] | 'manager'

export interface CollabRole {
  /**
   * Role id. Host: the durable role recorded at first delegation
   * (`delegate.role`). Native: VSP `routeVisibility.role.id` when present
   * (an older id such as `coder` passes through unchanged).
   */
  id: CollabRoleId | (string & {})
  /** English display name, e.g. "Executor · Light". */
  label: string
}

/** Route backend: a native child, or a route run through an external agent (ACP). */
export type CollabBackend = { kind: 'native' } | { kind: 'external'; agent: string }

export interface CollabArtifact {
  label: string
  /** Workspace or absolute path when the artifact is a file. */
  path?: string
}

/**
 * The task card (the old Teams task card folded into the tree).
 * Host: parsed from the Manager's `TASK.md` frontmatter (方案 §4) or the
 * delegate request. Native: absent.
 */
export interface CollabTaskCard {
  goal: string
  acceptance: string[]
  status: 'pending' | 'in_progress' | 'blocked' | 'completed' | 'failed'
  artifacts: CollabArtifact[]
  /**
   * Sub-item progress, "任务 3/5" = completed sub-items / all sub-items.
   * Never a made-up percentage; 0 sub-items = omit.
   */
  progress?: { done: number; total: number; source: 'task-card' }
  /**
   * Where the card was read from. `revision` is the frontmatter revision,
   * `observedAt` the epoch ms the Host last validated it.
   */
  source?: { path: string; revision: number; observedAt: number }
  /** The last read of `source` failed to parse/validate: the card shown is out of date. */
  stale?: boolean
}

export interface CollabActivity {
  /** Epoch ms. */
  at: number
  kind: 'tool' | 'text' | 'message' | 'state'
  /** One-line summary. */
  text: string
}

export interface CollabMetrics {
  /** Current context occupancy, 0–100 (fork-inherited prefix excluded). */
  contextPercent?: number
  /** Only when real pricing is known; otherwise leave undefined and give `tokens`. */
  cost?: { amount: number; currency: 'CNY' | 'USD' }
  /** Own tokens (input incl. cache + output), fork prefix excluded. */
  tokens?: number
}

/**
 * Mechanical inspection state (设计稿 6.2, 方案 §7). Host: inspection service.
 * Native: `working` for running nodes, `waiting` for nodes waiting on
 * children; otherwise absent (not inspected).
 */
export interface CollabHealth {
  state: 'working' | 'waiting' | 'retrying' | 'network' | 'abnormal' | 'recovering'
  /** Epoch ms the node entered this state. */
  since?: number
  /** Short reason, e.g. "18 分钟没有进行中的请求". */
  detail?: string
  /** Present while retrying: the attempt number and the next attempt time. */
  retry?: { attempt: number; nextAt?: number }
}

/**
 * What the CURRENT session may do to this node. The UI only disables
 * controls; the Host/service re-checks every action.
 * - `open`: the node has a transcript the UI can navigate to;
 * - `send`: a message can be delivered (same real root tree);
 * - `interrupt`: true only when the current session is this node's DIRECT
 *   parent (方案 §5).
 */
export interface CollabCapabilities {
  open: boolean
  send: boolean
  interrupt: boolean
}

/** Navigation address, same shape as Better Sidebar's `SidebarSubagentAddress`. */
export interface CollabAddress {
  parentSessionId: string
  childSessionId: string
  mode: 'one-shot' | 'continuable' | 'unknown'
}

/** An observed fact's source and, where available, its position in the owning log. */
export interface CollabFactEvidence { source: string; sessionId?: string; seq?: number }

export interface CollabExecution {
  phase: 'idle' | 'running' | 'queued' | 'retrying' | 'waiting' | 'unknown'
  waitReason?: 'children' | 'user' | 'parent' | 'dependency' | 'background'
  turnId?: number
  requestId?: string
  lastRunOutcome?: 'completed' | 'error' | 'cancelled'
  evidence: CollabFactEvidence
}

export interface CollabTaskFacts {
  attemptId?: string
  outcome: 'unassigned' | 'open' | 'reported' | 'delivered' | 'failed' | 'cancelled'
  parentReceiptId?: string
  evidence: CollabFactEvidence
}

export interface CollabAcceptance {
  status: 'notRequired' | 'pending' | 'accepted' | 'returned' | 'unknown'
  acceptedRevision?: number
  evidence: CollabFactEvidence
}

export interface CollabFactFreshness {
  status: 'fresh' | 'stale' | 'partial' | 'unknown'
  snapshotRevision: number
  observedAt: number
  reasonCode?: string
}

/** Host workload wire sample. Null fields lack telemetry. */
export interface WorkloadV1 {
  readonly v: 1
  readonly scope: 'own-session'
  readonly asOfSeq: number | null
  readonly asOfMs: number | null
  readonly steps: number | null
  readonly context: Readonly<{ usedTokens: number; windowTokens?: number; basis: 'usage-anchored-estimate' | 'estimate' }> | null
  readonly compactions: number | null
  readonly elapsedMs: number | null
  readonly elapsedKind: 'active-turn-wall' | 'task-wall' | null
  readonly freshness: 'fresh' | 'stale' | 'unknown'
  /** ACP only: tool calls the external agent reported. */
  readonly toolCalls?: number
  /** ACP only: token totals of completed prompts. */
  readonly tokens?: Readonly<{ input: number; output: number; total: number }>
}

export interface CollabNode {
  /** Real session id. */
  id: string
  /** Real direct parent session id; absent on the root. */
  parentId?: string
  /** Host: durable tree position. Native: root → main, role `manager` → manager, else worker. */
  kind: CollabNodeKind
  /** Tree name. Host: `descriptor.label` (delegate `name`). Native: catalog label / title. */
  label: string
  role?: CollabRole
  state: CollabNodeState
  execution?: CollabExecution
  taskFacts?: CollabTaskFacts
  acceptance?: CollabAcceptance
  freshness?: CollabFactFreshness
  /** Free-text addition to the state, e.g. "等作者确认分镜". */
  stateDetail?: string
  /** The session on screen. */
  current?: boolean
  /** VSP route receipt; `actual` missing = "未知" (never configured). */
  runtime?: AgentRuntime
  backend: CollabBackend
  /** Parent-log external receipt; no local Session or inferred actual model. */
  external?: { permissionDenied?: { count: number; kinds: readonly string[]; policy: 'reject' | 'read-only' | 'allow' }; pendingReconciliation?: boolean; readonly?: 'instruction-only'; sandbox?: 'not-guaranteed'; lastActivityAt?: number; updateCounts?: Readonly<Record<string, number>>; status: string; actualVerified: boolean; cleanup?: { status: 'failed'; quiescence: 'unverified' } }
  metrics?: CollabMetrics
  /** Newest tool call or output line. Native: `subagents.live` text / activity. */
  lastAction?: CollabActivity
  /** Recent activity, oldest first. */
  activity: CollabActivity[]
  task?: CollabTaskCard
  /** Sibling ids this node waits for; rendered as text ("等上面两个"). Host: task card `dependsOn`. */
  dependsOn?: string[]
  /** While `asking-parent`: the question sent to the parent. */
  parentQuestion?: { text: string; at: number }
  health?: CollabHealth
  workload?: WorkloadV1
  /** Label supplied by the Host formatter, not computed at render time. */
  workloadText?: Readonly<{ zh: string; en: string }>
  capabilities: CollabCapabilities
  /** Epoch ms. */
  startedAt: number
  endedAt?: number
  /** Last committed activity in a lightweight summary. */
  lastActivityAt?: number
  /** Unknown data never implies a terminal result. */
  detailLevel?: 'unknown' | 'summary' | 'full'
  /** Navigation target; absent on the root (open it by id). */
  childAddress?: CollabAddress
  /**
   * Only part of this node's data could be read (e.g. VSP unavailable). The
   * UI keeps the node and says which part is missing.
   */
  partial?: string[]
}

export interface CollabQuestionOption { id: string; label: string; hint?: string }

/**
 * Lifecycle of one question in the decision queue (方案 §6):
 * - `open`: waiting for the user;
 * - `continued`: the asker's timed wait ran out and it went on with an
 *   assumption — an answer is still delivered;
 * - `partial`: some questions of the same call have staged (saved) answers;
 * - `answer-queued`: durably accepted by the Host, not yet delivered ("已提交");
 * - `answered`: delivered to the asker ("已送达");
 * - `skipped`: the user explicitly skipped it;
 * - `cancelled`: the asking call ended/was cancelled; no answer needed.
 */
export type CollabQuestionStatus =
  | 'open' | 'continued' | 'partial' | 'answer-queued' | 'answered' | 'skipped' | 'cancelled'

/**
 * One question addressed to the user. Only Main / Manager ask the user;
 * `originId` names the lower node a Manager escalated for.
 * Identity: (sessionId, callId, questionId); one tool call may carry several
 * questions (a "batch"), answered together.
 */
export interface CollabQuestion {
  /** Stable UI key; Host: `${sessionId}:${callId}:${questionId}`. */
  id: string
  /** The asking session (== askerId for direct asks). */
  sessionId: string
  /** The `ask_user_question` tool call id. */
  callId: string
  /** The question id inside that call. */
  questionId: string
  /** The Main / Manager node that asked. */
  askerId: string
  /** The lower node the question was escalated for. */
  originId?: string
  header?: string
  text: string
  /** One or two lines of background. */
  context?: string
  options: CollabQuestionOption[]
  multiSelect: boolean
  /** Whether a free-text answer is accepted. */
  allowCustom: boolean
  createdAt: number
  status: CollabQuestionStatus
  /**
   * Optimistic-concurrency revision of this question's row (Host: bumped on
   * every stage/submit/status change of the call). Sent back as
   * `expectedRevision`; a stale one is rejected as `conflict`.
   */
  revision: number
  /**
   * The durably STAGED answer (saved per question, not yet submitted). The UI
   * re-fills from it after reload and only edits questions without one.
   */
  staged?: { selected: string[]; custom?: string; skipped?: boolean }
  /** The submitted answer; `selected` holds option ids (empty when skipped). */
  answer?: { selected: string[]; custom?: string; at: number }
}

export interface CollabSnapshot {
  /** Monotonic per source; a lower revision never replaces a higher one. */
  revision: number
  /** Epoch ms the snapshot was assembled. */
  at: number
  rootId: string
  currentSessionId: string
  /** Flat table; parent/child only via `parentId`. */
  nodes: Readonly<Record<string, CollabNode>>
  /** Decision queue: every question to the user, including settled ones. */
  questions: readonly CollabQuestion[]
  /** Last mechanical inspection pass; absent = inspection not available. */
  inspection?: { at: number }
  /** Which source produced this snapshot (UI shows "原生数据" hints). */
  source: 'host' | 'native'
  /** Missing or revision-stale topology branches are being rebuilt. */
  partial?: string[]
}

/** Rule: only Main and Manager ask the user / enter `waiting-user`. */
export function canAskUser(node: Pick<CollabNode, 'kind'>): boolean {
  return node.kind === 'main' || node.kind === 'manager'
}

/** The data interface the views depend on. */
export interface CollabDataSource {
  getSnapshot(): Promise<CollabSnapshot>
  /** Later reads; returns the unsubscribe. Does not replay the current snapshot. */
  subscribe(listener: (snapshot: CollabSnapshot) => void, onError?: (error: unknown) => void): () => void
  /** Transport freshness of this poll source; absent = the source does not track it. Business state never derives from it. */
  freshness?(): CollabSourceFreshness
}

/** Poll-transport bookkeeping: when the last request succeeded and how many attempts failed since. */
export interface CollabSourceFreshness {
  /** Epoch ms of the last successful refresh; absent = never succeeded. */
  lastSuccessAt?: number
  failures: number
  /** Revisions are comparable only within this connection generation when present. */
  generation?: number
  /** Base visible-poll interval in ms while the tree is polled (TODO(backend-06): absent once pushed). */
  pollMs?: number
}

export interface CollabActionResult {
  ok: boolean
  /** Human-readable outcome (shown as a status line). */
  message?: string
  /** Current revision after the operation (stage/submit). */
  revision?: number
  /**
   * stage/submit — on success AND on conflict / already-submitted — return the
   * call's CURRENT persisted rows. The UI shows these (the accepted answers,
   * e.g. A when B was requested but A was already submitted) instead of its
   * local draft, and takes `revision` from them.
   */
  questions?: readonly CollabQuestion[]
}

/** Stage (durably save) one answer before the call is submitted. */
export interface CollabStageInput {
  /** The viewing session; must equal the session `actions(viewer)` is bound to. */
  sessionId: string
  /** The asking node (askerId). */
  targetId: string
  callId: string
  questionId: string
  selected: string[]
  custom?: string
  skipped?: boolean
  /** The question row's `revision` as rendered (call-level, not `snapshot.revision`). */
  expectedRevision: number
}

/** One answer of a batch; `skipped: true` with empty `selected` = explicit skip. */
export interface CollabAnswerInput {
  questionId: string
  selected: string[]
  custom?: string
  skipped?: boolean
}

/** One consumer's detail hold. Failed initial reads retain the hold for visible-poll retries until idempotent release. */
export interface CollabDetailLease {
  ready: Promise<CollabActionResult>
  release(): void
}

/** Node and queue operations. The service re-checks every permission. */
export interface CollabActions {
  /** Hold detailed observation only while a node card is viewed. */
  acquireDetail?(nodeId: string): CollabDetailLease
  openSession(nodeId: string): Promise<CollabActionResult>
  sendMessage(nodeId: string, text: string): Promise<CollabActionResult>
  stop(nodeId: string): Promise<CollabActionResult>
  changeModel?(nodeId: string, route: AgentRoute): Promise<CollabActionResult>
  /** Durably stage one question's answer (per-question save). */
  stageAnswer(input: CollabStageInput): Promise<CollabActionResult>
  /**
   * Submit the staged answers of ONE call at once. `sessionId` is the asker
   * (the bound actions add the viewer). `expectedRevision` is the call-level
   * question `revision` as rendered (the highest row revision of the call),
   * never the tree-level `snapshot.revision`. Resolves after the Host
   * durably accepted them (→ `answer-queued`); delivery shows up later as
   * `answered`.
   */
  answerQuestions(batch: { sessionId: string; callId: string; answers: CollabAnswerInput[]; expectedRevision: number }): Promise<CollabActionResult>
}

/**
 * The optional Host service face Better Sidebar looks up through
 * `ctx.get('hypoCollaboration')`. When absent, the native adapter is used.
 */
export interface CollabBadgeSnapshot { revision: number; total: number; running: number; decisions: number; partial: boolean; /** Descendants whose last known state is failed. */ failed?: number }
export interface CollabBadgeSource {
  getSnapshot(): Promise<CollabBadgeSnapshot>
  subscribe(listener: (snapshot: CollabBadgeSnapshot) => void): () => void
  /** Transport freshness of this poll source; absent = the source does not track it. */
  freshness?(): CollabSourceFreshness
}
export interface HypoCollaborationService {
  /** Lightweight counts include external children and staged, unsubmitted questions. */
  badgeSource?(currentSessionId: string): CollabBadgeSource
  /** A data source for the tree that contains `currentSessionId`. */
  source(currentSessionId: string): CollabDataSource | undefined
  /** Actions performed AS `currentSessionId`. */
  actions(currentSessionId: string): CollabActions | undefined
}
