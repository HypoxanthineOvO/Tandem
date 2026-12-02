# Tandem 配置示例

[English](README.md) | 中文

大多数使用者可以直接在 Web 界面的 **设置 › 模型** 和 **设置 › 子代理** 中完成提供商、API 密钥、单来源代理与角色路由配置，无需手写 YAML。如果你希望通过文件预置配置、配合环境变量启动或使用 PassBridge 注入凭据，再选用下方的 Cordis patch。

新装 Tandem 后，将选中的示例复制到 `${TANDEM_HOME:-$HOME/.local/share/tandem}/profiles/web/cordis.patch.yml`；已有 profile patch 时请按 `id` 合并条目，以免覆盖你在 Web 界面保存的设置。保存后启动 Tandem 即可生效。

- [最简 API key 配置](minimal-api-key.yml) 使用内置目录注册 Anthropic 和 OpenAI，并将 DeepSeek 设为初始模型。修改 `agent-default-model` 可指定其他初始模型。
- [多供应商网关](multi-provider-gateway.yml) 配置 CPA 账户池、New API 推理和用量查询，以及分开选型的执行和审查角色。请把保留域名和示例模型 ID 换成网关实际提供的值。将 `billingMultiplier` 设为中转费率相对于基准费率的倍率。

配置通过 `apiKeyEnv` 和 `credentialRef` 等字段引用凭据。启动 Tandem 前导出对应环境变量，或通过 PassBridge 注入。在仓库根目录可以使用以下命令，将 `anthropic-example` 和 `api_key` 分别换为条目别名和字段名。

```sh
passbridge env anthropic-example --var ANTHROPIC_API_KEY=api_key -- ./start.sh
```

要在 Web 界面使用 **设置 › 密码库** 和 **保密输入**，请保持 PassBridge 运行，并在使用自定义套接字时设置 `PASSBRIDGE_SOCKET`。参见 [PassBridge 使用说明](../README.md#passbridge) 与 [模型配置指南](../docs/user/guide/providers.zh.md)。
