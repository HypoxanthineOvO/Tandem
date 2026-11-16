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
 * - `runtime.actual` comes only from THIS session's own request records; a
 *   missing record stays missing (the UI says "未知"), never the configured
 *   or assigned route.
 * - Tokens and context exclude what a fork inherited from its parent.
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
  /** Free-text addition to the state, e.g. "等作者确认分镜". */
  stateDetail?: string
  /** The session on screen. */
  current?: boolean
  /** VSP route receipt; `actual` missing = "未知" (never configured). */
  runtime?: AgentRuntime
  backend: CollabBackend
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
  capabilities: CollabCapabilities
  /** Epoch ms. */
  startedAt: number
  endedAt?: number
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
}

/** Rule: only Main and Manager ask the user / enter `waiting-user`. */
export function canAskUser(node: Pick<CollabNode, 'kind'>): boolean {
  return node.kind === 'main' || node.kind === 'manager'
}

/** The data interface the views depend on. */
export interface CollabDataSource {
  getSnapshot(): Promise<CollabSnapshot>
  /** Later snapshots; returns the unsubscribe. Must not re-push the current one. */
  subscribe(listener: (snapshot: CollabSnapshot) => void): () => void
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

/** Node and queue operations. The service re-checks every permission. */
export interface CollabActions {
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
export interface HypoCollaborationService {
  /** A data source for the tree that contains `currentSessionId`. */
  source(currentSessionId: string): CollabDataSource | undefined
  /** Actions performed AS `currentSessionId`. */
  actions(currentSessionId: string): CollabActions | undefined
}
