# Tandem 配置示例

[English](README.md) | 中文

从下方选一份 Cordis patch 应用到 Web profile。新装 Tandem 后，将示例复制到 `${TANDEM_HOME:-$HOME/.local/share/tandem}/profiles/web/cordis.patch.yml`。已有 profile patch 时按 `id` 合并条目。保存后启动 Tandem。

- [最简 API key 配置](minimal-api-key.yml) 使用内置目录注册 Anthropic 和 OpenAI，并将 DeepSeek 设为初始模型。修改 `agent-default-model` 可指定其他初始模型。
- [多供应商网关](multi-provider-gateway.yml) 配置 CPA 账户池、New API 推理和用量查询，以及分开选型的执行和审查角色。请把保留域名和示例模型 ID 换成网关实际提供的值。将 `billingMultiplier` 设为中转费率相对于基准费率的倍率。

配置通过 `apiKeyEnv` 和 `credentialRef` 等字段引用凭据。启动 Tandem 前导出对应环境变量，或通过 PassBridge 注入。在仓库根目录可以使用以下命令。请将 `anthropic-example` 和 `api_key` 分别换为条目别名和字段名。

```sh
passbridge env anthropic-example --var ANTHROPIC_API_KEY=api_key -- ./start.sh
```

要在 Web 界面使用凭据库工具和保密输入，请保持 PassBridge 运行。如果使用自定义套接字，请设置 `PASSBRIDGE_SOCKET`。见 [凭据库插件](../tandem-plugins/secret-vault/README.md)和[模型供应商部署说明](../tandem-plugins/providers/README.md)。
