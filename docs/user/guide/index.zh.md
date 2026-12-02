# 使用 Web UI

[English](index.md) | 中文

请先按照[根目录 README](../../../README.md#run) 中的说明运行 `./install.sh` 与 `./start.sh`，并用状态文件 `web-login.url` 中的完整地址打开浏览器登录页。本指南从 Web 界面已经打开的状态开始。

## 添加模型

打开左侧设置中的 **设置 › 模型**，点击 **添加模型提供商**。你可以从 **第三方模型提供商** 的常用列表选择 OpenAI、Anthropic、Google、OpenCode Go、DeepSeek、智谱 GLM、MiniMax、Kimi 等厂商并填入 API 密钥，也可以切换到 **自定义模型 API** 接入支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 或 Gemini API 的中转站与自部署端点。保存后无需重启即可使用。

配好第一个模型后，所有 subagent 默认自动继承当前主对话所使用的模型。如果之后需要按角色分流模型、设置单来源代理或绑定 New API / CPA 余额查询，参见[模型配置指南](./providers.zh.md)。

## 选择工作区

全新的 Web UI 尚未选中任何项目目录。在左侧边栏的 **工作区** 下点击 **添加工作区**，加入并选中你要让模型协助处理的目录；选中工作区后，主输入框即可发送消息。

## 运行任务与使用工作台

开启会话并选择已配置的模型后，即可发送你的第一个请求：

> Summarize this repository and identify its main packages.

Agent（智能体）可以读写工作区文件、执行终端命令、拆分子任务与维护计划；需要授权的操作会在界面上等待你的确认。除了对话区，右侧工作台和底部面板还提供文件目录、可编辑代码编辑器、Git 变更与提交图以及终端，左侧 **状态** 页可随时查看剩余额度、请求成功率与可用模型目录。

## 继续使用

- [配置模型、代理与子代理](./providers.zh.md)
- [在网络代理之后运行](./network-proxy.zh.md)
- [自动化任务与定时提醒](./schedule.zh.md)
- [在 Session 之间发送消息](../session-control.zh.md)
- [使用 Python SDK](./python-sdk.zh.md)
- [在反向代理之后发布 Web UI](./public-deployments.zh.md)
- [卸载 DSH 桌面端](./desktop-uninstall-cleanup.zh.md)
- [使用其他 CLI 模式](../../../apps/cli/README.zh.md)
- [开发插件](../develop/basic/index.zh.md)
