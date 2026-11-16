# Tandem AgentTeams

Tandem AgentTeams 是基于 DeepSeek Harness 的多模型 Agent 协作插件：按角色派活，在真实子线程中执行，保留可进入、可干预的协作树。

`@tandem-dsh/agent-teams` 0.1.0 把专家分工、原生协作、通用请求恢复和运行记录合并为一个可安装插件。主线程管理目标；Manager 协调子任务；九个专家角色负责执行与审查。

## 安装

需要 Node.js 22.19+ 或 24+，以及具备下述扩展接口的 Tandem Core。安装构建包：

```sh
dsh plugin --profile web add --save-exact /path/to/tandem-dsh-agent-teams-0.1.0.tgz
dsh --profile web web --no-open
```

先在宿主注册自己的官方 API provider，再在设置中打开「专家分工」。首次使用全部角色为 `inherit-parent`：派活时继承直接上级的原生路线；Main 直接派出时就是主模型。Main 当前路线不需要加入子模型池。

插件包自带 Host、客户端 bundle、九角色手册、Main/Manager/worker 提示词，以及原生 `subagent`、`subagent-readonly`、`manager` preset。请勿与旧的同名协作插件重复装载。插件接管 standard preset，界面显示为 Tandem，默认使用工作模式；日常派活使用 `delegate`，Main 与 Manager 保留显式 workflow 能力，原生 subagent 消费者保留 continuity、关闭 delegationTool，不装旧 subagent_fork 工具；worker presets 不提供 workflow。tool-ask-user 使用原生 timed 模式、默认等待 60 秒；其余标准工具组合与 Core 保持一致，由防漂移测试核对。创建会话时只对已经注册的全局工具施加 deny，不因宿主缺少旧工具而阻止新会话。真实 Loader 测试加载随包 Main/Manager/worker presets 与原生工具服务，不以合成工具补齐注册表。

## 配置路由

设置页从宿主模型目录读取精确 `provider/model`，支持 Effort、最多三跳的有序备用和原生子模型池。Reviewer、Consultant 固定只读；其余七个专家可写。Manager 继承调用者路线，只有 Main 可以创建 Manager。

「应用模板」提供 `deepseek-only`、`claude-deepseek`、`mixed`。模板按宿主实际目录匹配 provider 家族：DeepSeek 为 `deepseek-official` / `deepseek` / `deepseek-account`，Claude 为 `anthropic`，OpenAI 为 `openai` / `openai-codex`，Gemini 为 `google` / `gemini`；按上述顺序选择首个已注册且有模型的 provider。缺少模型的角色保存为 `inherit-parent`，界面和返回值提示「未匹配，保持继承」。模板没有跨模型备用默认值。设置菜单、专家控制台、失败卡、路由面板与模型选择器跟随 Core 界面语言显示中英文。

保存使用专家 source 与原生 pool 的 revision/CAS，并核对磁盘和运行值；失败时回滚，无法确认一致性时停止新委派。并发冲突会保留草稿与原 revision，锁住普通保存；「载入最新」丢弃草稿，「基于最新重新应用我的修改」把本地改动应用到最新配置，保留未在本地改过的字段，再由用户保存。持久化不一致时可「重新保存以修复」，逐面读回一致后恢复委派。独立加入原生池的模型保留在 `desiredPool` 草稿里；全继承时允许关闭选择，不写空的会话授权事件。已有子会话继续使用创建时持久化的允许池。

V1/V2 配置可作为 `expertRouting` 导入；读取时迁为 V3，首次保存固化为 V3。导入复用纯迁移包，未选 tier 保留为待确认额外模型，缺角色用继承；不扫描旧团队文件或账号配置。

```yaml
- id: agent-teams
  config:
    recovery:
      retry:
        mode: bounded
        maxRetries: 8
        maxElapsedMs: 1800000
        baseDelayMs: 1000
        maxDelayMs: 300000
        multiplier: 4
        fallbackOnTransient: false
      capacityPools:
        - id: official-shared
          providers: [deepseek-official]
          maxConcurrent: 2
```

`until-cancelled` 对可恢复临时失败持续等待，退避至少一秒且可取消；确定授权或额度失败按已授权的备用链处理。已输出正文、推理、工具参数或完整内容块的请求停止自动重放。备用路线默认保持十分钟，再在新步骤试回持久化的 requested 首选；原生新选型或空闲时的 `reset_sticky` 会清除旧状态。`configure_provider_policy` 的修改在下次请求/重试边界生效。模型只能在用户明确授权后修改备用/重试。

角色手册默认随包分发。覆盖文件放在 `$DSH_HOME/roles/<role>.md`，或用 `roleManualDir` 指定目录；frontmatter 包含 `id` 与固定 `access: read|write`。正文与派活元数据使用同一覆盖文件解析，手册不能提升角色权限。delegate 在原生预留 childId 时记录确定角色，创建时先持久化身份再冻结指南；恢复继续使用该指南，不从任务文本推断。worker 不注入派活指南。每个会话保存并冻结自己的专家指南。

## 无 Provider 增强时

全部原生协作能力可用：`delegate`、`collab_status`、`agent_runtime`、`configure_provider_policy`、`provider_capacity`、任务卡、提问、巡检与消息。路由使用宿主目录；账号元数据缺省，actual 来自本会话原生 `request/header` / `request/context`，配置值不当作 actual。

`provider_capacity` 返回配置的本地 FIFO 池和 `enhancementsAvailable:false`；它反映当前 DSH 进程的并发门，不代表上游剩余额度。插件不注册额度查询工具，也不提供账号/旧团队参数。自动备用逐跳检查创建时子池，越池跳被过滤并记录原因；显式非法链整次拒绝。

## RPC 与 Sidebar

- `agentTeams.runtime.read({viewerSessionId?,sessionIds?,offset?,limit?})` → `{version:1,sessions,offset,nextOffset?,truncated,revision}`。批量最多 64，limit 为 1–64、默认 16。
- `sessions[]` 是统一 RuntimeRow：`sessionId`、`assigned?`、`configured?`、`actual?:{logical,dispatch}`、`actualState`、`evidence?`、`history`、`historyCount`、`historyTruncated` 等。actualState 为 `observed` / `not-requested` / `unavailable`；route 用 `provider/model/effort?`。
- 浏览器 RPC 由 Core Connection 认证。无 viewer 的人类请求可读实例会话；有 viewer 时只允许自身及真实后代。模型工具的 viewer 始终取执行 Agent。未指定 sessionIds 的人类请求列当前驻留会话。
- 专家设置：`agentTeams.experts.read`、`agentTeams.experts.save`、`agentTeams.experts.applyTemplate`。
- 协作：`agentTeams.collaboration.{snapshot,poll,config,sendMessage,interrupt,answerQuestion,stageAnswer}`。0.1.0 保留同实现的 `collab.*` 与浏览器服务 `hypoCollaboration`；快照 `node.runtime` 使用同一嵌套 actual。
- 没有独立 VSP 注册时保留只读 `vsp-providers.routeVisibility`，把实际路线转为旧的平面 `actual:{provider,model,reasoningEffort?}`。

新写事件全部使用 `plugin:agent-teams/*`；旧专家/协作事件仅兼容读取。

## Core 要求

最低功能基线是 Tandem Core 0.1.0（保留原集成版的原生协作接口补丁）。CLI 分发版本为 `0.1.0`，内部 app-boot/框架包兼容版本仍为 `0.2.1-rc.2`，仅比较版本字符串不足以判断支持情况。需要：

1. `subagentDelegation.register/resolve/start`、`onChildReserved` 与 `beforeChildStart`；原生创建池快照与真实父链；受控 preset、Activation、消息及 continuation。
2. `SubagentAdmissionPolicy`、`HumanInteractionPolicy`、`SubagentHumanTurnObserver`；用户问题批次、revision、query/queryTree/subscribe/stageAnswer/submitBatch。
3. `sessions`、`sessionQuery.observeSession`、`appendPluginRecord`、`sessions.flush`、`agent/request`、`agent/request-error`、`llm/stream`。
4. `ConfigEditor.entries/edit`、原生 Settings 的 `describe/mutate`、volatile 配置；`subagent-model-selection-settings`。
5. 认证 Connection fetch/RPC、客户端模块加载器和 settings/tool-view slots。

## 开发

先按 [开发指南](<../../docs/ARCHITECTURE.md>) 并排检出 [Tandem-Core 796c8010](<https://github.com/HypoxanthineOvO/Tandem-Core/tree/796c801028b32747cf14505c9fe7a348a31ffdbc>) 并完成构建。在 Tandem 根目录设置 `TANDEM_CORE_CHECKOUT` 为该 Core checkout 的绝对路径后执行：

```sh
pnpm install
node scripts/agent-teams/link-core.mjs "${TANDEM_CORE_CHECKOUT:?请先指定Core源码目录}"
pnpm typecheck
pnpm build
pnpm test
(cd packages/agent-teams && npm pack --pack-destination ../../artifacts)
```

测试使用本地 Core 的原生类型和实现；`link-core` 只建立本仓库内的开发依赖链接，Core 目录保持只读。迁入的协作 Loader 测试使用合成模型，不请求外部 API。contracts、迁移/授权、fake-provider 与原有契约测试继续保留。

## 已知差异 / Known Limitations and Deferred Work

模型选择器按相同模型 id 合并多个 provider，可在同一行切换来源；重复点击当前路线保留 Effort。模型目录的 provider 局部失败会独立显示并可重试。路由面板使用原生模态对话框，打开时及可见期间每三秒读取运行记录，读取失败会标记旧快照。恢复 stop receipt 与原生 turn-error 合并显示终止错误，诊断保留 Host 的 summary/category/status。

收藏暂存于当前浏览器的 localStorage。来源与 Effort 记忆、以及收藏/偏好迁入 Host 偏好存储仍待实现；当前来源选择只在打开的选择器内保留，Effort 取会话当前选型或模型默认值。Favorites remain browser-local; persistent source/Effort memory and Host-owned model preferences are deferred.

## DECISIONS

- D4：今晚 MVP 实现完整原生协作和直接官方路线；Provider 账号选卡 lease/双装协调、Core 设置所有权 seam、热装卸 I04、旧 Teams 恢复留到后续。
- 运行包放 `packages/agent-teams`，纯迁移和 contracts 保持独立；构建时把纯逻辑合入 Host，tgz 不依赖额外领域包。
- 首次全部继承，模板只在用户点击后应用；避免为未注册 provider 保存不可执行默认值。
- 新 RPC 统一 RuntimeRow；旧 Sidebar 服务名和 RPC 别名保留一个版本。
- 公开测试采用合成路由 fixture；部署路径和内部证据不放进运行包。

## English

Tandem AgentTeams is a role-based multi-model agent collaboration plugin for DeepSeek Harness. It combines native delegation, fixed read/write role permissions, V3 expert routing, retry/backoff, local FIFO capacity gates, task cards, questions, inspection and native request evidence. Install the tgz with `dsh plugin --profile web add --save-exact <file>` and configure registered providers in Expert settings. Every role inherits its direct parent by default. Templates resolve registered provider families (DeepSeek, Anthropic, OpenAI/Codex and Google/Gemini); unmatched roles keep parent inheritance with a visible notice and an RPC status. Expert settings, failure cards, routing records and the model picker follow the Core UI language. Provider account integrations are optional; actual routes come from native session request records. Requires the Tandem Core 0.1.0 capability baseline described above. The owned standard preset is displayed as Tandem and starts in Work mode. It uses delegate for everyday delegation and retains scoped workflow for Main and Manager, while workers cannot delegate. Native continuity remains available without the legacy subagent/fork tools, and uses timed ask-user with a 60-second default. A drift test checks the remaining Core composition; a real Loader regression mounts the shipped presets and native tool services without synthetic tool registrations. Missing legacy global tools no longer prevent session creation.

## License

MIT. See [LICENSE](<LICENSE>) and [NOTICE](<NOTICE.md>).
