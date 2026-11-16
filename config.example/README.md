# 配置与角色模板

Tandem 使用 Core 已注册的 provider/model，由 AgentTeams 管理角色分工。先在 **更多 → 设置 → 模型** 填写自己的 API key，再到 **设置 → 专家分工** 选择路由模板、配置角色和可用模型池。模板只从用户已注册且有模型的 provider 中按家族匹配：DeepSeek 优先 `deepseek-official`，兼容 `deepseek` / `deepseek-account`；Claude 使用 `anthropic`；OpenAI 使用 `openai` / `openai-codex`；Gemini 使用 `google` / `gemini`。找不到对应模型的角色保持继承，并显示「未匹配，保持继承」。具体按钮和中英文截图见 [安装指南](<../docs/SETUP-FOR-AGENTS.md#4-ask-the-user-to-enter-their-api-key>)。

| 路由模板 | 用途 |
|---|---|
| deepseek-only | 全部角色使用自己的 DeepSeek provider |
| claude-deepseek | Claude 与 DeepSeek 按角色搭配 |
| mixed | 将执行、审查、咨询等角色映射到不同已注册 provider |

[agent-teams.example.json](<agent-teams.example.json>) 展示手工路由的 `{provider, model}` 对象写法；其中 `presets` 是说明性分组，列出部分角色作示例，与界面模板的选择结果分开。实际九角色配置由设置界面保存；在界面选择已注册模型，不把这个说明性 JSON 当作 Cordis patch 或完整设置文件。

## 模型目录依据

以下 ID 对照 Tandem-Core `796c8010` 的源码及已安装的 `@earendil-works/pi-ai` 1.1.0 内置目录更新（2026-11-16）：

| 示例路由 | 依据 |
|---|---|
| `deepseek-official / deepseek-flash`、`deepseek-official / deepseek-v4-pro` | [官方 API-key 插件](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c8010/packages/llm/llm-deepseek-api-key/src/index.ts#L15>) 定义 provider `deepseek-official`；[DeepSeek 默认目录](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c8010/packages/llm/llm-deepseek/src/models.ts#L6>) 定义两个模型 ID |
| `anthropic / claude-sonnet-5-5` | pi-ai 的 `getBuiltinModels('anthropic')` 返回该模型 |
| `openai / gpt-6.1-sol` | pi-ai 的 `getBuiltinModels('openai')` 返回该模型 |
| `google / gemini-3.1-pro-preview` | pi-ai 的 `getBuiltinModels('google')` 返回该模型 |

Core 的 [catalog.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c8010/packages/llm/llm-pi-ai/src/catalog.ts#L15>) 从 `@earendil-works/pi-ai/providers/all` 导入内置 provider/model 目录；[models.ts](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c8010/packages/llm/llm-pi-ai/src/models.ts#L3>) 使用同一公开入口。[依赖声明](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c8010/packages/llm/llm-pi-ai/package.json#L42>) 记录版本范围，解析后的列表在该依赖的 `dist/providers/{openai,anthropic,google}.models.js`。Core 的 [基础组合](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c8010/packages/bundle/base/cordis.patch.yml#L128>) 挂载适配器，用户通过模型设置添加 provider 后注册相应路线。

本地检出固定版本的 [Tandem-Core](<https://github.com/HypoxanthineOvO/Tandem-Core/tree/796c801028b32747cf14505c9fe7a348a31ffdbc/packages/llm/llm-pi-ai/>) 并安装其依赖后，在该包目录可复查纯目录数据，无需凭据，也不会发 API 请求：

```bash
node --input-type=module -e "import {getBuiltinModels} from '@earendil-works/pi-ai/providers/all'; for (const p of ['openai','anthropic','google']) console.log(p, getBuiltinModels(p).map(m => m.id))"
```

## 安装目录与 Hypo-Workflow

[dsh.example.json](<dsh.example.json>) 是 Linux 安装参数示例，Core 目录为 `~/.local/share/tandem/core`，数据目录为 `~/.local/share/tandem/home`。它不是 Core 的 Cordis patch。通过 `TANDEM_HOME` 改根目录时，按 [安装指南](<../docs/SETUP-FOR-AGENTS.md>) 为安装、启动和停止保留同一个值。

[Hypo-Workflow](https://github.com/HypoxanthineOvO/Hypo-Workflow) 是独立外部模块，按其仓库指引安装规范与技能。当前根入口的 manager 安装 Core 和四个插件；旧 Python 安装器的可选开关不适用于这里的根入口。
