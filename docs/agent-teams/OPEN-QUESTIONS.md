# OPEN-QUESTIONS

## 0.1.0 当前状态

原生协作与专家运行时已进入可安装的 `packages/agent-teams`：V3/继承路由、双面 CAS、通用恢复、统一 RuntimeRow、旧只读别名、角色资源和专家设置页均已实现。具体测试迁移见 [TEST-MIGRATION](<TEST-MIGRATION.md>)。

后续里程碑：Provider 物理选卡 lease/双装协调、Core 设置所有权 seam、热装卸 I04、旧 Teams 恢复。完整跨栈契约矩阵保留 16 条 TODO；本次运行插件的测试单独覆盖其中已实现的通用子场景。全继承下的单独 Effort override 是已知 P2，当前需同时提供精确模型。

下面保留步骤 1 原型的历史问题和候选接点；其“未实现”描述以本节和当前代码为准。

## 步骤 1 历史记录

本文件记录早期边界契约第 7 节“步骤 1 接口原型”中的契约缺口、生命周期问题和 Core 候选接点；原始规划材料由维护者保留。Core 链接统一指向发布固定提交，文中的候选行号来自历史原型，仅供定位背景。**契约未改**；下列问题留给 Mentor 判断，代码中采取的行为只覆盖原型可验证范围，不代表已定协议。

代码只实现了第 2–5 节中不依赖真实 DSH 运行时的部分：公开类型、严格 decoder、V1/V2→V3 迁移、请求授权、保存期池校验、内存版 Provider 选卡和降级显示投影。第 6 节中标为 `todo` 的测试逐条对应下面 Q1–Q7。

## Q1 请求级 prepared dispatch / lease（I03、I04、F03）

**契约要求**：`operationId + decisionId + service generation` 绑定单次请求，适配层消费后即失效；不能由模型参数伪造；不能把凭据/函数/lease 写进会话 JSON。

**现状**：Core 已有适配器级 `prepareCall`，但没有 Provider 选卡决策与“一次物理派发”绑定的接点。候选接点：

- [Core agent.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/core/agent-loop/src/agent.ts>)（历史候选 :602）：`dispatch.waterfall('agent/request', …)` —— 唯一在 request/header 落盘前的策略改写点。
- 同文件 `:612`：`this.loopCtx.llm.prepareCall(proposedConfig, signal)` —— 已解析出的调用句柄，适合挂一次性的 dispatch 声明。
- [Core llm/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/llm/llm/src/index.ts>)（历史候选 :195）（`PreparedAdapterCall`）、`:290`（适配器 `prepareCall`）、`:956`（服务 `prepareCall`，在 `:964` 收窄到单个 registration 代次）。
- 维护者保留的旧 Provider 适配器 prepared stream 记录仅用于候选接点分析；其代码未纳入本仓库，**不证明账号适配器已可用**。

**倾向方案**：给 `PreparedAdapterCall` 增加可选的、进程内不序列化的 `dispatchLease` 字段（含 `operationId/decisionId/generation`），由 AgentTeams 协调器在 `agent/request` waterfall 阶段生成；Provider 适配层在 `stream` 第一次消费时校验并作废。lease 不进入 header、会话事件或 Settings。若必须新增 Core seam，作为独立最小补丁，不 monkey patch。

**需要 Mentor 决定**：lease 放进 `PreparedAdapterCall` 还是新的 `llm.prepareCall` 返回对象；`agent/request` waterfall 是否允许 Provider 插件参与；失败/取消时谁负责释放 lease。

## Q2 回执写入者与持久失败语义（I03、P04、F02、F03）

**契约要求**：`selected` 只表示 pin 已持久化；调用者验证绑定/目录后先写并 flush `admitted` 回执再派发；flush 失败不得发请求并返回 `persistence-failed`；取消/回执失败可保留 pin。Provider-only 用 `appendPluginRecord` 写窄回执；双方安装时回执交传入的 sink，AgentTeams 写 generic journal，不双写。

**缺口**：

1. `ProviderRoutingV1.selectAccount(input, signal)` 没有 sink 参数，`persistence-failed.phase='receipt'` 却由 Provider 结果类型表达。原型把 `AccountReceiptSink` 注入 `createFakeProvider`，并在 `selectAccount` 内 flush；这只是一种可行绑定。
2. 普通 429 与额度证据的关联：`classifyFailure(input, evidence)` 的 `evidence` 没有 account 关联，无法严格判断“这条证据属于哪张卡”。原型只做保守升级（有新鲜 `quota-exhausted` 证据才报 quota），并把普通 429 固定为 `rate-limit`。
3. 同一 `operationId` 用不同 request 重试未定义。原型抛 `FakeProviderError`（`operationId is reused for a different request`），不静默重选。
4. `evidence-unavailable` 触发条件未定义。原型不主动返回该结果；需要时由后续真实 Provider 实现补规则。
5. `expandChannels(logical)` 的返回值是否包含 logical 自身未定义。原型返回配置的频道列表，缺省为 `[logical]`。

**倾向方案**：sink 由组合根（Host）在构造服务时注入，`selectAccount` 不新增参数；receipt flush 失败时保留 pin 并把 `decisionId` 留给 AgentTeams 读回；`evidence-unavailable` 只允许在“必须有额度证据才能判断且读取失败”时返回，不得升级为 quota。

## Q3 设置所有权 lease（S02）

**契约要求**：Core 在同一串行化域内签发 capability；claim 等待在飞写入/回滚结束；RPC 不转发 capability；卸载先停新保存、等在飞事务、再释放；lease 不持久化，崩溃不留永久锁；磁盘手改走冲突提示。

**候选接点**：

- [Core settings/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/settings/settings/src/index.ts>)（历史候选 :347）（`update`）、`:357`（`replace`）、`:367`（`mutate`）、`:377`（`write`，`configEditor.edit` 前唯一复核点）。
- [Core config-editor/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/boot/config-editor/src/index.ts>)（历史候选 :87）（`edit`），应按契约新增相邻 `src/write-ownership.ts`。
- 原生模型页：[Core ui-settings-subagent/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/client/ui-settings-subagent/src/client/index.ts>)（历史候选 :62）（limits 表单）、`:65`（模型表单）、`:85`（页面注册）；`subagent-model-selection-card-controller.ts:262`（`save`）；`SubagentCard.tsx:45`（模型区渲染点）。

**需要 Mentor 决定**：capability 以对象身份 + fiber 存活验证的实现位置（ConfigEditor 还是 settings）；AgentTeams 专用保存 RPC 的输入/权限/CAS 形态；claim 与写锁是否共用同一个队列；owner 投影的 revision 与 Settings revision 是否同源。

## Q4 重启/恢复折叠与创建授权（A03、R01–R03）

**契约要求**：按 session 自身事件序号折叠，先恢复 selection/reset epoch 与创建授权，再恢复逻辑 sticky、physical pin、排除账号和预算；原生 model/selection 或 reset 使旧 epoch 无效；`requested/logical/dispatch` 分开；fork 的 `inheritedEventCount` 之前事件不算自身调用。

**候选接点**：

- [Core session/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/core/session/src/index.ts>)（历史候选 :492）（`appendPluginRecord`）、`:725`（`snapshotEvents`）、`:834`（plugin record 提交）。
- [Core agent.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/core/agent-loop/src/agent.ts>)（历史候选 :645）（`request/header`）、`:690`（`request/context`）、`:520`（`agent/request-error`）。
- 原生 retry 事件由 [Core llm-retry/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/llm/llm-retry/src/index.ts>)（历史候选 :188）（`llm/retry`）、`:190`（`llm/retry-started`）写入。
- 旧 Provider 与协作插件的折叠差异记录由维护者保留；当前投影实现见 [agent-runtime.ts](<../../packages/agent-teams/src/agent-runtime.ts>) 与 [snapshot.ts](<../../packages/agent-teams/src/snapshot.ts>)。

**需要 Mentor 决定**：“创建授权”具体持久为哪种事件/字段；`pinRevision` 不一致时暂停派发的边界（首请求前还是每个 attempt 前）；旧日志无法证明自动来源时 `unknown` 如何显示；A03 的“已保存 exact 目录失效转纯继承”是否需要新的持久决定事件（契约说“记录决定”，未定义事件格式）。

## Q5 事务、首请求 flush 与 Core 兼容（A05、F01、S01、C01）

**契约要求**：首请求 identity/inherited-policy/receipt flush 失败即停，原生零请求；多命名空间写入失败读回/回滚，不一致时停止新委派；模式/用户问题持久格式由 Core 保留。

**缺口**：测试矩阵要求“事务不部分落地”，但步骤 1 不包含 CAS 事务实现（属于 3A/S01）。原型只验证纯函数在写入前拒绝非法输入（`validateRoutingEdit`）；实际回滚、`flush` 失败注入和旧 Teams 隔离仍是 todo。

**候选接点**：baseline `delegation.ts:455-518`（CAS 循环与回滚）可作 3A 起点；Core 侧 [session/index.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/core/session/src/index.ts>)（历史候选 :834） 是 flush 语义参考。

## Q6 最小真实纵切（I02）

步骤 2 才做“干净包安装 + 一个已授权官方 provider 的真实委派”。本轮没有 Loader/profile 运行时、没有调用模型、没有真实网络请求；I02 保持 todo。若需要进入步骤 2，需确认：可用官方 provider、干净 profile 路径、一次真实请求许可。

## Q7 Sidebar 两路径与 N 版别名（U01、U02）

**契约要求**：任务树直连路径改新 RPC；协作面板有 Host 服务时消费统一 snapshot，无 Host 时原生树 + 同一 runtime RPC；RPC 缺失显示 unavailable 并清旧值；N 版保留旧别名，N+1 删除。

**候选接点**：

- [Sidebar agent-runtime.ts](<../../packages/sidebar/src/client/agent-runtime.ts>)（历史候选 :63）（`readAgentRuntime`）、`:70`（`rpc.call('/api','vsp-providers.routeVisibility')`）。
- [Sidebar collab-source.ts](<../../packages/sidebar/src/client/collab/collab-source.ts>)（历史候选 :16）（`hypoCollaboration` 服务查找）、`:54`（`useHostCollab`）。
- 服务注册形态参考：旧协作插件的 `Service` 名注册、多 endpoint `connection.fetch.register` 循环与 Host 服务注入记录由维护者保留；当前公开入口见 [AgentTeams README](<../../packages/agent-teams/README.md>)。

**需要 Mentor 决定**：新 RPC 名（`agentTeams.runtime.read`？）与旧 `vsp-providers.routeVisibility` 别名的数据形状映射（旧客户端不认识嵌套 actual）；无 Host 时 Sidebar 是否直接创建 runtime RPC 客户端还是保留原生树 + RPC；`RuntimeRow.evidence.eventType='account-dispatch'` 是否只在 Provider-only 回执出现。

## Q8 契约本身的小缺口 / 矛盾（记录，不改契约）

1. **`metadata(physical: Route)` 无法识别账号**：`PhysicalRoute` 有 `accountId`，但 `metadata` 只收 `Route`，同模型多卡时无法返回账号 label。原型取第一个能服务该 route 的账号；建议改为 `metadata(physical: PhysicalRoute)`。
2. **`QuotaEvidence.source='quota-snapshot'` 与 `RuntimeRow.quota.source='provider'`** 之间的映射未定义。
3. **`RuntimeRow.evidence.eventType` 含 `'account-dispatch'`**，但 `RoutingRecord.phase='dispatched'` 也是派发证据；两者谁算 actual 未定义。
4. **`RoutingEditDraft.sourceRevision` 格式**未定义。原型接受非空 token；baseline 用 64 位 sha256。
5. **Effort 合法性只能在运行时按目录校验**；纯函数只能校验“显式 effort 是显式模型选择、必须满足 pool+enabled”。
6. **V1 缺角色语义**：baseline 要求 `explore/coder/frontend/plan/reviewer/consultant` 六个角色存在，`media/computer/writing` 可选。原型沿用该严格性；契约“缺失角色转 inherit-parent”按“缺失可选角色/缺失被选 tier”实现。若要求“任意缺失角色都转继承”，decoder 需放宽，需要确认。
7. **V1 已选 route 的 `fallback` 迁移未写**。原型将其转为单元素链（去 effort），与 V2 规则一致；与 primary 重复时置空并记 `fallback-needs-review` pending。
8. **`onUnavailable` 缺失的“按旧有效行为预览”**依赖 `fallbackPolicy`（3A 领域，且不能把个人默认链搬进本仓库）。原型存 `stop` 并记 pending，预览留 3A。
9. **`evidence-unavailable`、`all-excluded` 与 `no-eligible-account` 的精确边界**未定义。原型：全部候选在 excluded 中 → `all-excluded`；否则 `no-eligible-account`；不返回 `evidence-unavailable`。
10. **降级显示没有正式 API**。原型 `describeRuntimeRow/describeRuntimePage` 是 UI 投影，只复述契约第 4.1 节语句；中文标签未国际化，locale 不在契约内。
11. **`FilteredHop` 只用于自动链**；显式链整次拒绝时原型复用同一 `reason` 形状，未新造错误码。
12. **RuntimeQuery 的 own-tree 校验**在 Host 按真实父链完成，纯 decoder 无法验证 viewer 关系。

## 本轮已做的假设（供复审）

- Provider/model/effort/id 的边界：沿用 baseline `id()`（非空、≤256、无空白/控制符），provider ≤128、model ≤256、effort ≤64；`FailureEvidence.summary` 上限 280。这些数字来自 baseline `route-events-contract.ts:7-30` 与 `route-events-contract.ts:81-84`。
- `pinRevision` 仅在账号变化时递增；`keep-pin` 保持原 revision。
- 自动 pin 在 `failover='never'` 时等同固定卡：不可换卡、不可 rebalance。
- 重平衡同时要求 `boundary.step===1` 与 `boundary.reason==='new-turn'`（契约只写了 new-turn）。
- 新显式选卡不受 `never` 限制（是用户新选择，不是 failover）。
- 同一 `operationId` 重试返回原 decision；上次 receipt flush 失败时重试会重 flush，成功则返回 selected（对应“先读回核对”）。
- `selected` 前 Provider 不 sleep、不调用模型、不做通用 fallback；原型 fake 不实现 lease、热装卸和真实派发。

## 审计结果

见 [历史组件审核记录](<AUDIT.md>)；当前仓库从根目录运行 `python3 tools/audit/audit.py .`，本次整合版结果见 [维护验证摘要](<../maintainers/verification-notes.md#2026-11-16-release-verification>)。
