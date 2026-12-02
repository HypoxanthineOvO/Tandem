# dsh-hypo-collaboration

## 0.1.0-hypo.20 (2026-11-17)

Accepted explicit `result_status=stopped/interrupted` deliveries and parent-log terminal outcomes map to `cancelled` (Cancelled), not idle-continuable. Continuable terminal nodes retain the existing send capability; ordinary continuable turn/end behavior is unchanged.

已成功投递的显式 `result_status=stopped/interrupted` 结果及父日志终态映射为 `cancelled`（已取消），不再显示“空闲 · 可继续”。可续聊终态节点保留现有发送能力；普通可续聊 turn/end 的空闲逻辑不变。

## 0.1.0-hypo.19 (2026-11-17)

Subagent state display fix (0.2.8 minimal slice): ordinary continuable turn ends, worker activation receipts and continuable ACP end_turn read idle-continuable instead of done; only explicit terminal results, real stops or one-shot ends settle. Unanswered parent questions survive their turn end. Inspection counts an unfinished tool call (tool/call without its tool/result) as activity, so a long synchronous bash never alarms "no activity"; verified waits rank above tool wording. ColdIndex moved to derived-state v2 (old summaries ignored and rebuilt); idle continuable nodes cold-admit without reading as completion, while quiet responsible nodes stay watched. Browser sources give each request an AbortSignal deadline and record freshness for the sidebar's stale annotation.

子代理状态显示修复（0.2.8 最小切片）：普通可续聊回合结束、worker activation 回执与可续聊 ACP end_turn 显示“空闲 · 可继续”，仅明确最终结算、真实停止或一次性结束才显示完成；未回答的 parentQuestion 保留。巡检把未完成工具调用计为活动，长同步 bash 不再误报“无活动”；已确认等待优先于工具文案。ColdIndex 派生版本升 v2（旧摘要失效重建）；空闲可继续节点可冷存但不当作完成，安静而仍有责任的节点继续观察。浏览器 Source 请求带超时并记录新鲜度，供侧栏过期标注。

## Release / 合并发布 0.1.0-hypo.18

Merged from DSH 0.2.8 performance/provider plugins (VSP agy.4-provider-p1.4, collaboration hypo.17) and agy-roles (VSP agy.9, collaboration hypo.15), using the 0.2.6 plugins as the three-way base. Provider P1, revision caches, ColdIndex, paced summaries and independent detail leases are preserved. External readonly-role admission, natural ACP prompts, permission-denial diagnostics, continuation and task-fact readonly projection are included. Configured and actual models remain separate; this package does not deploy or restart DSH.

以0.2.6插件为三方基线，合入0.2.8性能/provider插件（VSP agy.4-provider-p1.4、协作hypo.17）与agy-roles（VSP agy.9、协作hypo.15）。保留Provider P1、revision缓存、ColdIndex、有节奏的摘要重建及独立详情租约；加入外部只读角色准入、自然ACP prompt、权限拒绝诊断、续聊与按任务事实显示只读。配置模型与实际模型分开；本包不执行部署或重启。

External Host/browser plugin. The staged manifest targets Tandem `0.2.3-alpha.3`. Mounting requires the Host admission hooks and question tree APIs listed below. The Tandem source currently rejects all delegated callers in its question service, including Managers. A compatible Host needs to preserve the documented admission, question and session behavior.

## Package

- `src/authority.ts`: durable Main/Manager/worker position, admission/quota and human-interaction providers.
- `src/tool-permissions.ts`: awaited creation-time filtering of inherited/global tools. A readonly preset's own scoped registrations remain owned by that preset; configure the preset itself with genuinely readonly capabilities.
- `src/task-files.ts`: bounded, identity-checked YAML task frontmatter; digest/revision snapshots and stale recovery.
- `src/parent-report.ts`: one direct-human-turn summary reminder; native core owns its once-only permit and correlated `reply_to`.
- `src/questions.ts`, `src/snapshot.ts`, `src/host.ts`: tree/question aggregation, own-route/token evidence and permission-checked operations.
- `src/clock.ts`, `src/inspection-fold.ts`, `src/inspection.ts`: fake-clock-testable mechanical inspection, persistent episode deduplication/escalation and restart recovery.
- `src/remote.ts`, `src/client/index.ts`: authenticated native Connection routes and the browser `hypoCollaboration` service.
- `PROFILE.md`: candidate composition and persona additions for the Manager to merge. Personas are not injected by the plugin.

## Forks and continuity branches

Ordinary UI forks keep the source preset and create independent Main sessions. Their `parentSession` records copied history only. Collaboration position, ancestry, child addresses and inspection follow `origin: subagent`, matching native tree routing. Tool and delegation permissions also respect the inherited preset: forks of subagent/subagent-readonly remain restricted, while forks of manager retain Manager dispatch limits. Direct human conversation and continuity binding do not promote a worker: workers still cannot delegate, and only Main can create a Manager. Manager branches may create execution and readonly children within the native depth budget.

## External ACP tasks

External ACP executions are not local DSH Agents or continuable Sessions. The existing Main/Manager/worker admission still checks the native caller; no prompt, model selection or ACP permission label grants the external process the native readonly preset or OS confinement. VSP always rejects external Manager dispatch; Reviewer and Consultant require provider instruction-only readonly opt-in. External route receipts are stored on the parent Session. The tree and `collab_status` read each external catalog identity's receipt from its authorized direct parent's own log suffix. Backend/provider labels are generic, not AGY-specific. `running`, `completed`, errors and cancellation map to running/done/error/cancelled; absent or unrecognized state is explicitly unknown, never idle. Cleanup failure overrides completion and directly shows unverified process quiescence. Requested/configuration-confirmed models remain separate from independently evidenced actual models. External nodes have no open action, local Session or native token usage. Settled nodes can send when remote continuation is available. Only the direct parent may issue model-authored external follow-ups; browser input retains user attribution and suppresses automatic parent settlement.

Task readonly projection follows continuation semantics: descriptor.readonlyTask, then an explicit readonlyTask in the saved policy, then a known historical external-task role. Only absent task facts fall back to the receipt marker. Explicit false suppresses readonly even when an old provider-level receipt says instruction-only; starting a new running turn preserves task facts, not the erroneous projected label. Original receipts remain historical evidence, and sandbox:not-guaranteed is unchanged.

Prior-process running receipts are reconciled under the native child lock only while the root is already online. Reads never create a root Agent. With the root offline, snapshot and inspection show “可能已中断，待根会话打开后对账”, disable send, exclude child waits and quiet-work alarms, and wait for a later online read to persist interruption. Current-process running receipts are never reconciled this way.

## Config

| Field | Default |
|---|---|
| `dataDir` | `$DSH_HOME/collaboration` (when DSH_HOME is unset, `~/.dsh/collaboration`) |
| `maxManagers` | `4` |
| `executorQuietMs` | `900000` |
| `managerQuietMs` | `1800000` |
| `streamSilentMs` | `600000` |
| `retryContinuousMs` | `1800000` |
| `tickMs` | `60000` |
| `inspectionOperationMs` | `5000` per inspection read, write, receipt lookup or delivery |
| `recoveringMs` | `60000` |
| `inactiveAfterMs` | `172800000` (48 hours) |
| `snapshotTtlMs` | `1500` |
| `coldIndexSize` | `4096` lightweight rows and pending rebuilds |
| `topologyConcurrency` | `8` header-only probes, maximum `32` |
| `summaryBackgroundMs` | `25` between serial background observations |
| `clientPollMs` | `3000`, minimum `1000` |
| `readonlyAllow` | `read`, `read_image`, `glob`, `grep`, `bash`, `web_search`, `web_fetch`, `browser_bridge`, `browser_read`, `vault_list`, `vault_get`, `skill`, `working_directory`, `time`, `current_time`, `get_current_time`, `send_message`, `list_agents`, `collab_status`, `collab_update_task`, `agent_runtime`, `quota_status` |
| `workerDeny` | `delegate`, `delegate_expert`, `subagent`, `subagent_fork`, `workflow`, `ask_user_question`, `agent_teams_*`, `configure_provider_policy`, `provider_capacity`, `quota_status`, `agent_runtime`, `interrupt`, `interrupt_agent`, `list_agents`, `vault_request_secret`, `vault_save_metadata` |

Worker permissions apply to tool discovery and execution, including preset-scoped tools and independent forks retaining worker presets. Readonly workers use `readonlyAllow`. Other workers use `workerDeny`, which accepts a trailing `*` for a prefix match. A delegated worker can update its own task card. A worker can use `continuity_prepare`, `continuity_commit`, and `continuity_commit_read` only while bound as the continuity branch. Main and Manager presets retain their own permissions. Admission and human-interaction policies also guard direct service and workflow calls. Manager quota counts native activation reservations. Tests can supply the optional Host `collaborationClock` service.

The bundled `cordis.patch.yml` inserts one `hypo-collaboration` entry. Set native `userQuestions.requirePolicy: true` in the candidate profile to fail closed if this plugin is absent. Core total activation limits remain native-owned.

## Manager checkpoint recovery

If compaction pauses because the task card does not cover current work, review the card and the history in the affected Manager conversation. Copy the `补卡确认 {…}` input shown in the error into that same conversation while it is idle. Keep the displayed history, revision, and digest coordinates. Put any task-card corrections in `patch`; send `patch: {}` only if the card already covers the work. The Host accepts this confirmation only from the authenticated browser conversation. The same Manager retries normal compaction after saving the exact card and confirmation; stale coordinates do not authorize compaction.

Manager 因任务卡未覆盖当前历史而暂停压缩时，先核对该 Manager 的任务卡和历史。等同一会话空闲后，把报错中给出的 `补卡确认 {…}` 发回该会话。保留显示的历史位置、卡片版本和摘要；有修订就填入 `patch`，卡片已覆盖当前工作才发送空补丁 `patch: {}`。Host 只接受该会话经浏览器认证的输入，保存卡片和确认记录后，由同一 Manager 按原规则重试压缩。坐标过期时不会授权压缩。

## Workload

The tree summary and node detail use the Host's own-session workload sample. Steps exclude inherited history and repeat attempts; active-turn time excludes gaps between turns. Context estimates can include inherited messages still visible to the model. Cold nodes show a cached observation or unknown; ACP reports task duration only when a matching start and end are available. The tree summary stream sends labels without a raw sample when there are no recorded steps, context, compactions, or elapsed time. Node details retain the full sample when available.

树摘要和节点详情共用 Host 的本会话工作量样本。步数不重复计算继承历史或重试；回合耗时不含回合间闲置。上下文估算包含模型仍可见的继承内容。冷节点显示缓存样本或未知；ACP 只在有匹配的开始、结束记录时显示任务耗时。没有记录到步数、上下文、压缩或耗时时，树摘要流只发送标签，不发送原始样本；节点详情仍保留可用的完整样本。

Explicit reports and card handoffs carry the workload accepted with that delivery. Retries reuse it. A terminal card reviewed in a direct browser turn goes to Main, including when the direct parent receives a batch result. Other terminal cards go to the direct parent.

显式汇报和任务卡交接携带本次已接受的工作量样本，重试沿用该样本。经过浏览器直聊复核的终态卡交给 Main，直属父级收到批次结果时也是如此。其余终态卡交给直属父级。

## Browser integration / RPC

The chosen integration is **a browser-side Cordis service**, not a BS-specific transport adapter. `ctx.get('hypoCollaboration')` exposes `source(currentSessionId)`, `badgeSource(currentSessionId)` and `actions(currentSessionId)`, structurally identical to BS's published `collab-source.ts` / `collab-snapshot.ts`. The local snapshot declarations copy that interface without runtime-importing BS; the only import-path adjustment is the colocated runtime receipt type. The service opens sessions using native `uiWorkspace.openSession` with the true subagent address.

With the shared Host state owner mounted, `treeSource(viewerSessionId)` and `treeBadgeSource(viewerSessionId)` follow separate resources. Tasks, Graph, and the drawer share the tree for the same viewer; a closed drawer leaves only the badge subscribed. The source distinguishes partial coverage from proved emptiness and keeps same-viewer data stale across temporary failures, but clears it on revocation. Children, node details, and question rows are read on demand; an expired cursor is renewed only for that parent. `treeActions` navigates from the scoped address instead of requesting a legacy snapshot.

挂载共享 Host 状态服务时，`treeSource(viewerSessionId)` 和 `treeBadgeSource(viewerSessionId)` 分别订阅树和徽标。同一查看者的 Tasks、Graph 和抽屉共用树数据；抽屉关闭后徽标仍可独立订阅。数据源区分部分结果和已确认无子节点：暂时故障保留同一查看者的旧值并标为过期，权限撤销则清除。子节点分页、节点详情和问题正文均按需读取；游标过期只重取对应父页。`treeActions` 使用限定范围的会话地址导航，不请求旧快照。

The compatibility `source` and `badgeSource` poll only while subscribed and stop after unsubscribe or disposal. Do not mount compatibility sources alongside scoped ones for the same view. Host inspection is independent of browser subscriptions and makes no model requests while nodes are normal.

These are authenticated user controls: the signed-in user acts as the selected viewer session, not as a model caller receiving extra permission. Every tree membership/direct-parent check still runs on the Host. All HTTP endpoints are `POST /api/collab.<method>`, registered through the native Connection fetch registry, using the same client-request/server-response envelopes as VSP. The browser calls `connection.rpc.call('/api', 'collab.<method>', payload)`; all replies use `{ok,value}` / `{ok:false,error:{code,message,details}}` envelopes. Collaboration publishes only allowlisted business codes and safe messages; `details.retryable` controls whether a failed read can keep polling. Snapshot subscribers may receive read failures as well as later successful snapshots. A delta that cannot be applied triggers one full-baseline request within the same deadline.

| Method | Parameters | Value |
|---|---|---|
| `collab.snapshot` / `collab.poll` | `{sessionId,detailIds?,afterRevision?}` | `CollabSnapshot`, or exact-baseline node delta (`baseRevision`, changed `nodes`, `removed`) |
| `collab.badge` | `{sessionId}` | `{revision,total,running,decisions,partial}`; external children included, no cold body observations |
| `collab.config` | `{}` | `{pollMs}` |
| `collab.sendMessage` | `{sessionId,targetId,text}` | `CollabActionResult` |
| `collab.interrupt` | `{sessionId,targetId}` | `CollabActionResult`; target's true direct parent must equal viewer |
| `collab.stageAnswer` | `{sessionId,targetId,callId,questionId,selected,custom?,skipped?,expectedRevision}` | `CollabActionResult` with actual `revision` and persisted `questions` |
| `collab.answerQuestion` | `{sessionId,targetId,callId,answers,expectedRevision}` | `CollabActionResult` with native submission status, actual `revision` and persisted `questions` |

`sessionId` is the viewer; `targetId` is the recipient/asking session. Every action resolves the viewer's real root and checks target membership. Answers are `{questionId, selected:string[], custom?, skipped?}`; option ids equal their native option labels. Explicit skip requires empty selected and no custom text. `stageAnswer` durably saves exactly one question without submitting the batch. Snapshot rows include native batch `revision`, saved `answer`, and unsubmitted `staged` fields; saved unsubmitted batches remain `partial`. Final submission validates the complete native batch and uses durable native `submitBatch`. Both operations require the native `question.revision` the user actually saw (not the tree-wide `CollabSnapshot.revision`); the Host never substitutes its newest revision. Native transactions provide first-acceptance idempotence and revision comparison. Every receipt, including conflict/already-submitted, returns the actual persisted question rows and revision so callers display accepted answers rather than the rejected local draft. Live and cold owners use optional native `subagents.acquireLive(undefined,targetId,signal)`, then submit and release the Host hold without inserting a restoration prompt. The hold also prevents idle teardown from closing a writer between consecutive stage-only operations. An older core without this method returns an explicit recovery-required failure rather than creating a root or fabricating acceptance.

`collab_status` and the browser expose four separate facts: `execution` (phase, verified wait, last run outcome), `taskFacts` (attempt and delivery), `acceptance` (parent acceptance), and `freshness` (source cut and reason). `task` still carries the editable card. Active work and verified waits take precedence in the legacy `state`. A continuable turn ending normally does not settle its task. An accepted result from the true direct parent’s inbox remains reported until the linked turn closes normally; successful delivery is not acceptance. Only a validated, later parent subtask decision can record acceptance. Missing parent evidence is unknown; sibling messages never settle the sender.

Snapshot, poll and badge requests forward the browser request signal into the Host read and its caller-owned metadata probes. Cancelling one request releases that waiter. A foreground-only shared build is cancelled when its last waiter leaves. A retained indexing job continues independently until its own build deadline or Host disposal.

## Scoped tree reads (B-1)

The tree refolds a previously resident child when it first sees a stored revision or when that revision changes.

树首次读到曾驻留子级的存储版本，或发现该版本变化时，会按会话记录重新计算子级状态。

| Method | Request | Result |
|---|---|---|
| `collab.first` | `{viewerSessionId}` | `epoch`, `revision`, `at`, `rootId`, `currentSessionId`, flat `nodes` containing real Main and verified direct children, `source`, `partial`, `state`, `counts`, `questionRevision`, and `children` page metadata. |
| `collab.children` | `{viewerSessionId,rootId,parentId,epoch,parentRevision?,cursor?,limit?,firstRevision?}` | The selected parent's immediate `nodes`, its page metadata, and metadata for returned parents. The default page limit is 100, maximum 200. |
| `collab.detail` | `{viewerSessionId,rootId,nodeId}` | `{epoch,revision,detailRevision,rootId,node}`; only the selected node and its direct owner are read. |
| `collab.badge` | `{viewerSessionId}` | `{epoch,revision,total,running,decisions,partial,state}`. Reads aggregate counts without walking the tree. `{sessionId}` remains a legacy request. |
| `collab.questions` | `{viewerSessionId,rootId}` | `{epoch,revision,rootId,questions,partial}`; each question retains its own native batch revision for answer CAS. |

Native detail runtime separates `prepared` (request header), `dispatched` (the route in a dispatch or terminal receipt with transport or response evidence), and `actual` (an independently observed route carried by that attempt's receipt). `execution` includes the owning `attemptId` and phase. Preparation alone and a terminal result before dispatch do not establish a current route. Client readers treat legacy native snapshot `actual` without execution evidence as `prepared`; independently verified external receipts retain their meaning. The canonical Session log and VSP receipt schema are unchanged.

`children` describes each parent using `parentId`, `parentRevision`, `knownChildCount`, `childCount` (only when verified complete), `hasChildren` (`true`, `false`, or `unknown`), `hasMore`, and optionally `nextCursor`. `hasMore` refers to pagination within confirmed rows, not whether indexing is complete. `partial` with `state: indexing` never means that unconfirmed children are absent. Tree summaries omit transcripts, task cards, question bodies, route history, metrics and activity. A native row carries at most its latest observed model (independently verified actual, or a successful transport-evidenced dispatch), a different dispatch route from that same attempt when applicable, and its committed pending model choice. Followed first layers and opened child pages schedule small background reads of missing cold receipts; the baseline never waits for them and Agent activation is unnecessary. Viewer-derived `current` and capabilities are computed on read; every action still rechecks live authority.

The Host keeps `collab-snapshot-v1.sqlite` in its private collaboration directory using WAL. It stores verified topology and lightweight display facts, not the canonical Session log. An incomparable root rebuild changes `epoch`. Resource revisions advance on relevant transactions only; compare them within the same scope and epoch. A parent cursor is signed for a viewer, root, parent, epoch, and `parentRevision`; `stale-parent` calls for reloading only that parent's first page, while `stale-epoch` calls for reloading the root baseline. A persisted provider-instance revision is never used as restart evidence. If a durable source witness is unavailable, a previous index can supply stale topology while bounded background verification runs. A corrupt SQLite cache is set aside and rebuilt, without touching any Session log. A changed cold source revision triggers a fresh fold. Cold hydration refreshes pending question counts and owners with the summary.

`hostState.follow` may supply the only initial baseline: use `{kind:"collab.first"|"collab.badge",scope:viewerSessionId}`. `collab.children` and `collab.detail` use a scope string containing the JSON tuple `[viewerSessionId,rootId,parentIdOrNodeId]`, and `collab.questions` uses `[viewerSessionId,rootId]`. Providers register as reversible effects and verify viewer and target ancestry before delivery. A same-scope stale index is a valid baseline with `state: stale`; it can show known rows but cannot establish an empty or fresh tree. The first layer distinguishes `refreshState: refreshing` while verification is pending from `refreshState: failed` when it has failed. The mux versions coverage changes separately from the domain revisions used by paging. A followed stale or indexing first layer requests at most three delayed confirmations while subscribed, then leaves retry to the viewer. There is no steady-state polling or duplicate initial unary read. Compatibility clients may still use `collab.snapshot`/`poll` and legacy badge.

The followed `collab.first` includes Main and at most 64 direct children. If known rows remain, Main's descriptor includes `hasMore` and `nextCursor`, even when the index is stale or indexing. Tasks and Sidebar publish the head immediately and follow its cursors through `collab.children`, sending Main as `parentId`, its `parentRevision`, and the head's `revision` as `firstRevision`. The cursor remains valid only for that viewer, root, epoch and revision pair. Exhausting the cursor removes the pagination limit from the view; stale and indexing views remain partial until the Host confirms coverage. The client stops old requests on replacement, release, or read failure, and keeps accepted rows marked stale on a temporary failure. The head and continuations cap serialized row bytes independently of child count. An exceptionally large summary preserves its row and navigation address; the detail endpoint retains its full metadata. Unary `collab.first` still returns the full first layer.

Error codes are `collab-invalid-request`, `collab-not-found`, `collab-forbidden`, `stale-epoch`, `stale-parent`, `collab-read-failed`, `collab-cancelled`, and `collab-timeout`, with `details.retryable`. A temporary read failure may retain same-scope old values marked `stale`; a scope denial clears those values. Unauthorized, missing, and invalid scopes are not retried automatically. Cold reads use up to `treeColdConcurrency` (default 4) total and `treeColdPerRoot` (default 2) per root, with at most one background slot. `treeRetryMs` (default 5000) gates retries without holding a slot. The detail cache retains verified results for up to `treeDetailCacheMs` (default 300000). `treeReadDeadlineMs` (default 10000) bounds the caller from authorization through result readiness; `treeBuildDeadlineMs` (default 30000) bounds admitted build work. Queue slots remain occupied until the underlying I/O and decoding actually settle. The deadline cannot make a provider that ignores its signal interruptible.

## Task files / persistence

Manager files are `dataDir/<realRootId>/<managerId>/TASK.md`. Initial creation is exclusive and does not overwrite existing files. A required per-Agent prompt context supplies the absolute path and is recorded by the native request assembler. File size is limited to 256 KiB; symlink files, foreign identities, duplicate YAML keys, invalid/cyclic dependencies and backwards revisions are rejected. Content changes require a higher revision. File writes/edits are validated after success when the resolved path equals this Manager's task path; resume also validates. Manager completion reports require a valid completed card checkpoint before any delivery. The six structured report kinds go only to the direct parent; ordinary messages and the existing human-summary protocol are separate. Artifact entries are objects with a required `label` and optional `path`, as shown in the recorded Manager hint and the file template. Validation never writes the file or replaces an accepted snapshot on failure. The task card and `collab_status` identify the field, reason, observed revision when attributable, and the last accepted revision when available. Without an accepted revision the diagnostic is `invalid`, not `stale`.

Plugin records are ignorable native plugin records, not new core Session event discriminators: `plugin:hypo-collab/task-snapshot`, `plugin:hypo-collab/task-validation`, `plugin:hypo-collab/result`, `plugin:hypo-collab/inspection`. Readers validate plugin payloads before use. Task snapshots carry digest, revision, validated fields and observation time. Inspection records carry nodeId, episode, active state and accepted report destinations. A cold-node episode is recorded on a writable ancestor with the original nodeId and restored from the tree's logs. Stable native message effect ids cover crashes between inbox acceptance and recording a delivery receipt. Persist/flush failures do not report successful acceptance.

## Inspection

Restart restoration groups inspection records in one event scan, yields between batches, and never evaluates an already-restored node's provider. Root snapshots share an in-flight build and a short revision/TTL cache across viewers. The disposable `cold-index-v3.json` stores parent-owned topology, terminal/activity/attention summaries, role, last activity, questions, external receipts and inspection receipts. Normal question changes and terminal disposal update it. Headers verify lifecycle/ancestry and revision before a cold summary can attest state. Initial tree reads consult this index and the durable catalog projection, without observing unselected cold bodies. A missing or changed summary is `unknown` with `partial`; failed validation never reuses an old terminal result or skips inspection as inactive. Missing catalogs make topology explicitly incomplete until background discovery reaches them. An index file larger than 4 MiB is skipped at startup.

The foreground loads only the current/viewed nodes, live or known responsibility nodes and their ancestor chains. Other missing summaries, including inspection cache misses, enter one host-owned serial queue, paced by `summaryBackgroundMs`; header probes use `topologyConcurrency`. All admitted inspection nodes, including late cold responsibility nodes, include their complete ancestor chain before task/question folding or episode replay. Ancestor receipts preserve episode numbers and delivery effect identities through restart. Unknown inspection nodes remain unclassified until rebuilt and join the next pass; their queued body read need not occur inside the same inspection call. Live/known responsibility chains and failed diagnostics are checked synchronously. Queue length and index rows share the `coldIndexSize` bound, and teardown cancels/drains owned work. Concurrent detail and background reads of one cold node share an observation. Each successful rebuild increments the revision; browser polls receive changed nodes/removals against their exact previous revision, or a full snapshot when that baseline is unavailable. Node details use acquireDetail(nodeId), returning a per-consumer ready promise and idempotent release closure. A failed initial request retains its hold for visible-poll retries; closing it cannot release another consumer's card. Summary navigation and message capabilities are reconstructed from the verified catalog mode. Badge sources read only lightweight metadata/projections and parent-owned external receipts; unsubmitted `partial` decisions remain pending. Hidden pages stop both sources. Continuity histories, historical reminder records and uncertain external cleanup retain conservative attention until their responsibility can be established.

A user question blocks only when its tool call is still executing on a live running Agent and its underlying batch phase remains foreground `open`. A `continued` decision is answerable but does not imply waiting; `partial` inherits its durable foreground/continued phase. Priority: terminal/no outstanding responsibility → no inspection; retry longer than its budget → abnormal; active request silent at its deadline → abnormal; explicit user/parent/child/dependency/job wait → normal waiting; bounded retry → retrying/network; otherwise work until the position's quiet deadline. Quiet/stream deadlines are inclusive; the continuous retry budget is exceeded strictly after its deadline. Native assistant-stream frames track current output; durable events reconstruct work/retry state. The `recoveringMs` observation period stays internal; the browser receives the real node state without a recovery badge. Only abnormal episodes deliver a persistent report; the direct parent receives it unless that parent is also abnormal, in which case it escalates toward the root. A root anomaly is UI-only. Recovery closes the episode; a later abnormality opens another. Inspection never stops or redelegates work.

External inspection uses verified `lastActivityAt` in the parent receipt, not receipt age or nonexistent local stream frames. A running external child makes its parent wait normally; when telemetry exists, no session/update for `executorQuietMs` is abnormal. Legacy receipts and backends without updates display activity telemetry unavailable and do not age-alert. Unknown external status and cleanup failure are abnormal even without a local Session; settled success/cancellation and ordinary execution errors have no quiet-work alarm. Cleanup failure remains abnormal after settlement until a newer receipt resolves it. Reports and deduplication records live on a writable native ancestor with the external node ID. Restart restoration reads only that external node's authorized ancestor chain, including episodes stored above a cold Manager, preserving episode numbers and delivery effect ids.

## Development / verification

Cold Session detail reads use the Host's disposable observations. Collaboration releases each lease and relies on the Host's bounded prepared-observation cache.

Node 24.16.0 is used here. `node_modules/@deepseek-ai/*` links to the new candidate core (vendor services link to its vendor directories); third-party links also resolve within that candidate. Build/typecheck/test do not require credentials or real model requests.

```sh
npm run typecheck
npm test
npm run build
npm pack --pack-destination artifacts
```

The tests boot a test-only `cordis.yml` with the real Loader, AgentLoop, JSONL persistence, presets, subagents, policies and this plugin; only model responses/time are synthetic. Tests cover execution-level readonly filtering, worker service/workflow/human denials, atomic fifth-Manager rejection, logged human-summary text and once-only correlated delivery, fake-clock direct-parent inspection, cold answer acquisition, lifecycle disposal, task stale/recovery, actual-route and token evidence and browser source sharing.

## Known limitations / deferred work

- Per-request pool `queued/admitted/cancelled` telemetry is not available from VSP yet. Inspection uses request-without-stream/retry evidence; it does not turn pool-wide counts into individual node states. A validated dependency is a dependency wait, not a provider queue.
- `originId` is deliberately omitted: there is no verified same-turn worker-question → Manager-question association. The asker always receives the answer; no guessed origin receives a duplicate.
- Context percentages and money are absent without fork-excluded context accounting or real pricing. Token totals include only the session's own provider-reported buckets and retry attempts.
- External backend activity/stream telemetry is unavailable between status receipts. Receipt-age warnings identify missing evidence, not confirmed process failure; terminal/cleanup outcomes require an explicit parent-log receipt.
- If neither a persisted topology summary nor a catalog projection exists, the first screen contains only reachable known nodes and an explicit partial marker; background discovery adds deeper branches. The first complete historical replay is not a first-screen prerequisite.
- Child model changes are not exposed through collaboration RPC; its UI entry is disabled until a later release.

Navigation reuses the displayed snapshot instead of awaiting a second full-tree read. Cold detail reads are shared per node; background summary observations are serial and separately paced. Detail text preserves Markdown with redaction and a 16 KiB bound per entry.

Native message IDs deduplicate inbox acceptance and later model admission, preserving the receiver’s first admission position. A later ordinary turn does not reopen the task; only a verified new delegation does. Unsuccessful run outcomes remain visible independently of earlier reports. Parent tool receipts and child inbox answers correlate by messageId (or native effectId when only rendered receipt text was persisted); the inbox acceptance wins and the answer targets its original question.

Inspection reports `lastAttemptAt`, `lastFullPassAt` and `lastPass` (`full`, `partial`, or `cancelled`). A node or tree failure does not stop an unrelated observation. `inspectionDelivery` identifies the effect being reconciled. `accepted` requires the recipient’s inbox record and a successful durability checkpoint. Failure after send is kept unknown and rechecked by effect ID; an uncertain send is not repeated. The former `inspection.at` remains the most recent full pass, never the latest partial attempt.

### Structured task-card updates / 结构化任务卡写入

`collab_update_task` is available to the Manager that owns the card via a real delegation edge. Read revision and SHA-256 digest from `collab_status`; supply both with `patch` and a unique `requestId`. The patch replaces only task fields, preserves the Markdown body, and checks the shared YAML rules and direct-child ownership before writing. External changes at the same revision conflict by digest.

只有通过真实委派获得该卡的 Manager 才能执行 `collab_update_task`。先从 `collab_status` 读取同一张卡的 revision 和 SHA-256 digest，再连同 `patch`、唯一 `requestId` 一起提交。补丁只替换任务字段，保留 Markdown 正文，写前按共享 YAML 规则校验，并核对每个从属子节点。外部编辑即使没改 revision，只要 digest 不同也会冲突。

`file-written-snapshot-pending` means the file changed but the Session checkpoint did not resolve. Repeat the same request ID and inputs to confirm only the matching on-disk digest and finish the checkpoint without rewriting the file. A different file revision or digest requires a fresh read. While pending, the tree keeps the previous accepted card and marks its snapshot stale. The owner serializes managed changes; arbitrary disk writers are not locked and remain subject to read-time diagnostics.

`file-written-snapshot-pending` 表示已改文件，尚未确认会话快照落盘。用原 requestId 与原参数重试：只核对当前文件 digest 并补刷快照，不重写文件。出现其他 revision 或 digest 时重新读取。快照待确认期间，协作树保留最近一次采纳的卡并标记陈旧。受管写入由任务所有者串行处理；任意外部写不受此锁保护，读取时会诊断无效或陈旧的卡。

Native `write` and `edit` validate the complete task file before replacing it. Only its verified owner can change it; field, revision, or ownership errors leave the original file untouched. Unsupported editors, direct filesystem calls without the owner, and Sidebar saves, uploads, renames, or removals must use `collab_update_task` instead. External programs can still modify bytes; their changes are validated on read.

When native `write` has already published the bytes, retrying the identical content confirms the pending Session snapshot without replacing the file.

原生 `write` 和 `edit` 在替换前校验完整任务卡。仅经核验的所有者可修改；字段、修订或归属不合法均不会改动原文件。不支持校验的编辑器、不带所有者身份的直接文件系统调用，以及侧栏保存、上传、改名、删除均需改用 `collab_update_task`。外部程序仍可能修改文件，读取时会校验。
