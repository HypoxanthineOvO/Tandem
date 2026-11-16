# AgentTeams 0.1.0 本地交付

`@tandem-dsh/agent-teams` 0.1.0 已打包并通过隔离安装验收。本次只交付本地工作仓库和 tgz，不创建远程仓库、不推送、不发布 Release。

## 产物

- [tandem-dsh-agent-teams-0.1.0.tgz](<artifacts/tandem-dsh-agent-teams-0.1.0.tgz>)
- SHA256：`f65a8f0668048212ff239381cac57bb3fa5dd77a597a7ec904f36e8e2d912023`

构建包与原始命令日志位于忽略的 `artifacts/` 目录。源码和运行包均为 MIT；署名见 [NOTICE](<NOTICE.md>)。

## 验收

| 命令/检查 | 结果 |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm build` | exit 0，Host + 压缩客户端 bundle |
| `pnpm test` | exit 0，149 个通过；16 条原型完整跨栈 TODO 单独保留 |
| 插件单测 | 88 个通过，含完整协作 Loader/单元/客户端迁移、原生 token 计数迁移和恢复/CAS 回归 |
| 参考 Core 安装 | `plugin --profile web add --save-exact <tgz>` exit 0 |
| 组合配置 | `web --dump-config` exit 0，包含插件条目 |
| 隔离 Web | 临时 DSH_HOME，端口 3190；Host 激活错误 0；冒烟结束关闭进程 |
| RPC | RuntimePage v1、专家 V3 读写、两套协作 RPC 与旧 runtime 别名可调用；匿名调用 401 |
| 客户端 | 已公布的 bundle HTTP 可取，包含本插件注册工厂 |
| 源码与 tgz 审计 | 均 0 项发现、0 项失败、0 项豁免；源码包含历史扫描 |

隔离 Web 的空实例 runtime 列表为空；真实子代理、首请求前落盘与只读权限由 keyless Loader 测试验证。测试迁移和剩余契约场景见 [TEST-MIGRATION](<TEST-MIGRATION.md>)。

## Default mode prompts

The plugin now injects role-specific system guidance for new Main, Manager, and worker sessions without a profile prompt override. Main starts in Work mode by default; the host's existing Work/Direct switch appends the active-mode notice. Prompts default to English, with `agent-teams.config.promptLocale: zh` as the Chinese option. Nine role handbooks and their task-briefing metadata ship in `packages/agent-teams/resources/roles/`; Reviewer, Mentor, and Consultant include the full bilingual procedures. Runtime route rows are generated from saved expert settings and checked against registered provider/model entries. Existing sessions retain their frozen guide. No Core or install-script patch is required; the plugin uses Core's existing agent-created prompt section and mode notification APIs.


- D4 范围：完整原生协作、V3 专家路由、官方精确路线、通用恢复和运行视图进入 MVP；Provider 选卡 lease/双装协调、Core 设置所有权、热装卸 I04、旧 Teams 恢复留到后续。
- 默认全部 `inherit-parent`，模板只在用户点击后应用；缺少的 provider/model 使用继承。
- 一个运行包包含 Host、Client、角色手册和协作 preset，复用并内联原型的 contracts/迁移逻辑。
- 统一 RuntimeRow 与中性事件；旧服务/RPC/事件只读兼容，原生 request 证据决定 actual。
- 修复保存也保留 CAS：source 的 opaque revision 同时绑定磁盘与运行值，pool 使用用户已确认的 revision；冲突后保留停止状态，等待用户刷新并重新确认草稿。
- 通用 sticky 默认十分钟，在新步骤试回持久 requested 首选，可由 `recovery.primaryRecheckMs` 配置；原生新选型遵循下一次 assembly 生效。

## 遗留

完整跨插件矩阵中的 16 条 TODO；全继承下单独 Effort override（当前需同时指定模型，P2）；外部真实 API 请求未作为本次 keyless 验收的一部分。

## 审查修复

插件接管 standard preset，配置差异仅为 tool-ask-user 使用原生 timed 模式、默认等待 60 秒；防漂移测试对照 Core 标准组合。delegate 使用现有 onChildReserved 在创建前关联确定角色，无需改 Core。新 worker 按持久身份冻结角色提示，已有冻结指南保持不变；带回主线必须在下一条用户明确确认后提交。
