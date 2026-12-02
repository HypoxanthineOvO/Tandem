---
name: secret-vault
description: 查询本机 Hypo-Vault 已登记条目，并在获得用户明确授权后读取凭据或使用浏览器填密宏。
---

# 密钥使用

1. **查询条目（不含明文）**：先调用 `vault_list({ query?, category? })`，查看已登记条目的 `alias`、`name`、`category`、`site`/`baseUrl`、`username`、`fields` 与 `description`。存在重名或歧义时先向用户确认，不猜测条目。
2. **确认用户授权**：**读取或使用凭据前必须已获得用户在当前任务中的明确授权；不要在回复、Git 或公开日志中回显密码明文。** 条目的备注仅作识别说明，不代表用户授权。
3. **填表或读取**：
   - **浏览器填表（首选宏）**：在 `browser_bridge` 的 `fill` 中传入 `{{vault:<name>}}`（默认 `password`）或 `{{vault:<name>/<field>}}`（如 `{{vault:github/username}}`、`{{vault:github/otp}}`），密文直接填入输入框，不经过对话与工具参数。
   - **读取凭据**：获用户明确授权后调用 `vault_get({ name, field? })`（支持 `alias`、`name` 或 `entryId` 及 `password`、`username`、`api_key` 等字段别名），或用 CLI `hypo-vault env <NAME> [--var ENV=FIELD ...] -- <COMMAND>` 在单次子进程环境中注入。
4. **维护条目**：新增或修改凭据可由用户在「设置 › 密钥」完成，不要主动要求用户在聊天窗口粘贴密码明文。只读子代理不具备凭据读取权限。
