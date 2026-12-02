# dsh-secret-vault

DSH 密码库插件（`dsh-secret-vault`）通过本机 Unix Domain Socket 连接 PassBridge 或 Hypo-Vault。它提供「设置 › 密钥」与右侧边栏「密钥」面板、聊天工具栏「保密输入」、对话内凭据索要卡片及模型工具。

## 运行模式与入口

[host 入口](src/index.ts) 按配置挂载两种模式之一（旧配置中的 `mode: 'legacy-worker'` 与 `vault` 键按 daemon 模式挂载）：

1. **`mode: 'daemon'`（默认）**：由 [daemon 运行时](src/daemon/runtime.ts) 连接本机密码库服务。用户管理与保密提交通过仅限所有者的 POST 路由（`no-store`）转发，并经 `hostState` 发布 `vault.status` 与会话级 `vault.prompt`。
2. **`mode: 'skeleton'`（显式开发骨架）**：仅在显式设置 `mode: 'skeleton'` 时挂载不可用占位实现，供离线开发调试。

`mode: 'daemon'` 默认使用 PassBridge，套接字依次取 `socketPath`、`PASSBRIDGE_SOCKET`、`$XDG_RUNTIME_DIR/passbridge/api.sock`，最后使用 PassBridge 的用户临时目录。显式设置 `protocol: 'passbridge'` 采用同样的规则。连接旧版 Hypo-Vault 时，请在 profile 中设置 `protocol: 'hypo-vault'`，包括原来只配置了 `socketPath` 或 `HYPO_VAULT_SOCKET` 的部署。

PassBridge 服务端的 `status` 提供 `database`、`keyFile`、`revision` 和 `lockEpoch`。DSH 在默认和自定义套接字上均使用服务端报告的数据库路径生成 `vaultId`。查询状态不会刷新空闲锁库计时。重新绑定主密码时，DSH 调用 `unlock({ saveToKeyring: true })`，由服务端校验主密码并写入系统键环。键环不可用时，服务端返回 `KEYRING_UNAVAILABLE` 并锁库。

PassBridge 提供 `atomicEntryUpdate: true`。编辑和删除时，服务端在 KDBX 写锁（`.kdbx.passbridge.lock`）内验证 `expectedRevision` 和 `expectedEntryId`，版本或条目身份冲突时返回 `REVISION_CONFLICT`。显式提供创建版本时，服务端也在写锁内校验该版本。

PassBridge 条目按 `self` 级别投影。KDBX 的公开备注可保存 DSH 别名、独立的网站、字段目标和 API 密钥槽设置。需要改写受保护标准字段的请求会被拒绝。PassBridge RPC 无法区分外部条目里的原生自定义字段和打包字段，适配器会拒绝无法确认存储位置的密钥改写或删除。

其他主要入口：
- [client 入口](src/client/index.tsx)：注册 Better Sidebar「密钥」页签、「设置 › 密钥」页面、聊天输入框左侧「保密输入」按钮、已发送消息中的 `{{vault-input:sec_…}}` 胶囊，以及接管输入区的 `vault_request_secret` 保密表单。
- [公开契约](src/contract/index.ts) 与 [私有契约](src/contract/private.ts)：区分非敏感元数据 DTO 与含秘密值的写入/暂存载荷。
- [模块签名](src/contract/modules.ts)：宿主服务、用户 RPC 与浏览器填表 `secretVault.getField` 接口。

## 默认模式（`daemon`）模型工具

默认模式在主会话提供四个工具。所有子代理（含 `subagent-readonly` 等只读子代理）都可使用 `vault_list` 和 `vault_get`；`vault_request_secret` 与 `vault_save_metadata` 仅限主会话。保密输入与元数据补全提示跟随 `vault_request_secret`。

- `vault_list`：查询已登记条目的非敏感元数据（`entryId`、`alias`、`name`、`category`、`site`、`baseUrl`、`username`、`fields`、`description`），支持按父域名与子域名双向过滤，不返回凭据值。
- `vault_get`：在获得当前任务明确授权后，按 `alias`、`name`、`entryId` 或当前根会话的临时 `sec_…` 引用读取凭据字段；结果直接进入工具返回文本，调用时应优先指定 `field`，严禁在回复、Git 或公开日志中回显明文。
- `vault_save_metadata`：为保密输入引用 `sec_…` 或已有条目补全/更新 `name`、`alias`、`category`、`site`、`username`、`baseUrl`、`description` 等公开元数据，返回条目信息与 `{{vault:<alias>}}` 宏；若目标为不存库的临时引用，返回 `savedToVault: false` 与临时宏。
- `vault_request_secret`：在当前根会话底部输入区弹出保密表单，填入已知的名称、类别、网站、用途等公开信息，请用户输入凭据并选择是否保存到密码库（默认勾选）。提交成功只向模型返回保存状态、公开元数据与引用宏；取消返回 `{ status: 'cancelled' }`。

在聊天工具栏点击「保密输入」并插入后，草稿只写入 `{{vault-input:sec_…}}` 占位符。默认勾选「保存到密码库」，取消勾选则将凭据仅绑定到当前根会话内存。PassBridge 在锁库或关闭审计时均支持临时暂存。凭据在暂存到期或适配器检测到 `lockEpoch` 变化时清零，变化包括主动锁库、空闲锁库和服务端重启。

## 私有编辑与域名范围

账号密码（`account`）和密钥 / Token（`api`）通过认证私有表单创建与编辑；CLI 等创建的未分型条目（含 `generic`）在「设置 › 密钥」的「其他」页签列出，并在同一编辑器中修改名称、别名、网站、用户名、Base URL、备注与凭据（一次不带 `kind` 的 `entries.update`）。任意条目均可删除。编辑校验条目 `revision`，创建校验集合 `revision`。保存成功后立即关闭弹窗并在后台并行刷新。查看已保存凭据每次实时从密码库读取，10 秒到期、手动隐藏或条目 `revision` 变化/删除时立即清空前端内存中的明文。编辑中的掩码输入框在少于 12 个字符时仅显示字符数，达到 12 个字符及以上时显示首尾各 3 字符摘要及汉字、首尾空白/换行提示。

网站字段可直接填写域名或粘贴完整 URL（自动规范化为主机名）。密钥 / Token 条目可仅填写名称与密钥，`Base URL` 与 `用户名 / 用户 ID` 均为选填，单密钥默认槽名为 `default`。

Hypo-Vault 表单根据 `Base URL` 的协议、主机和端口生成允许的网络范围。清空 `Base URL` 会移除该范围。私网访问开关通过同源浏览器专属路由 `vault.entries.update.private` 更新。若私网解析地址变动，可在设置中关闭该条目的私网访问开关后再重新开启，以确认当前解析到的地址。

## 本地检查与无后端调试

工作区的 Settings 和编辑器测试使用 React 19，并加载 Web 使用的 Core 基础组件实现。

在 Node >=24 下，可通过 [依赖链接脚本](scripts/link-deps.mjs) 链接宿主只读依赖（不修改发布版目录）：

```bash
DSH_SOURCE_ROOT=/path/to/Tandem npm run deps:link
npm run typecheck
npm run build
npm test
```

离线组件与契约测试可使用 `dsh-secret-vault/fake`（见 [fixtures](src/store/fixtures.ts)，仅含 `FAKE-…` 与 `.invalid` 合成数据，无加密或跨进程持久化）。
