# Tandem

Tandem 是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的多模型 Agent 团队扩展，主仓库为 [HypoxanthineOvO/Tandem](https://github.com/HypoxanthineOvO/Tandem)。

[English](<README.en.md>) · **Work in tandem.**

![Tandem：多家模型，一个团队，与你并肩](<docs/assets/posters/tandem-x-6-hero.png>)

<!-- PROMO_COPY_START -->
**多家模型，一个团队，与你并肩干活。Work in tandem.**

Tandem 是基于 DeepSeek Harness 构建的开源多模型智能体团队扩展。在 Tandem 模式下，主智能体按工作模式主动拆解委派并验收结果；你可以直接和 Reviewer、Manager 等任一成员对话，补充上下文或随时调整方向。执行细节留在成员侧，经你确认的结论再同步回主线，让主线上下文始终保持干净。接入自备 API Key 即可按职能分配模型，并可结合配套 Hypo-Workflow 共享项目规范与进度交接。
<!-- PROMO_COPY_END -->

**早期预览版（v0.1.0）：能用，但接口和配置可能变化。**

![按角色搭配模型，组成协作团队](<docs/assets/posters/tandem-x-1-team.png>)

![直接和团队任一成员对话](<docs/assets/posters/tandem-x-3-talk.png>)

![结论同步回主线，执行细节留给团队](<docs/assets/posters/tandem-x-4-mainline.png>)

[60 秒宣传片](<docs/assets/tandem-launch-60s-1080p.mp4>) · [30 秒短片](<docs/assets/tandem-x-cut-30s-1080p.mp4>) · [全部素材](<docs/assets/README.md>)

## 快速开始

- **Windows**：双击 [Install.bat](<Install.bat>) → [Start.bat](<Start.bat>)；停止用 [Stop.bat](<Stop.bat>)。
- **Mac**：双击 [Install.command](<Install.command>) → [Start.command](<Start.command>)；停止用 [Stop.command](<Stop.command>)。首次打开见 [macOS 指南](<docs/INSTALL-MACOS.md>)。
- **Linux**：`./install.sh` → `./start.sh`；停止用 `./stop.sh`。

把这句话丢给你的 Codex/Claude Code：**读 [docs/SETUP-FOR-AGENTS.md](<docs/SETUP-FOR-AGENTS.md>) 帮我装好**。

安装脚本按 [锁定清单](<manifest.lock.json>) 从 GitHub Release `v0.1.0` 下载对应平台包（Pre-release 将在本次推送后创建）。`--local-artifacts` / `-LocalArtifacts` 仅用于离线或本地构建产物安装，步骤见 [安装指南](<docs/SETUP-FOR-AGENTS.md#2-install>)。Linux x64、Windows x64 与 macOS arm64 的实测平台包已锁定，具体状态见下方平台矩阵。

## 怎么协作

**主线负责目标、委派和验收。** 在 Tandem 模式下，主线默认按工作模式拆分任务、选择专家并核对结果，把确认后的结论带回主线。切到直接模式时，由当前 Agent 自己完成任务；两种工作方式共用同一个会话。

**你可以直接和团队任一成员对话。** 在协作树中选择成员，补充材料、讨论审查意见或调整方向。要同步的结论经你确认后带回主线，详细执行过程保留在成员会话里，主线上下文保持干净。

**九个角色各有分工。** 在设置里的「专家分工」为角色搭配已注册的 provider/model；模型使用你自己的 API key。

| 角色 | 负责什么 |
|---|---|
| Executor | 一般实现与调研 |
| Executor · Light | 搜索、整理和简单修改 |
| Mentor | 复杂工程分析与疑难问题 |
| Reviewer | 只读审查与交付复核 |
| Consultant | 只读咨询与跨领域判断 |
| Writer | 文稿 |
| Frontend | 前端与交互 |
| Media | 视频、动画与幻灯片 |
| Computer | 界面操作与核对 |

协作树展示团队关系和任务状态；定时问用户把需要你决定的问题集中呈现；巡检提示异常工作状态。主线据此协调进度和验收。

配套的 [Hypo-Workflow](https://github.com/HypoxanthineOvO/Hypo-Workflow) 作为外部模块维护项目规范、进度与交接记录，并提供 P0–P3 问题分级和审查流程。

![Hypo-Workflow：团队共用规范与进度](<docs/assets/posters/tandem-x-5-workflow.png>)

## 组件与仓库

| 组件 | 位置与用途 |
|---|---|
| [Tandem](https://github.com/HypoxanthineOvO/Tandem) | 本主仓库：单一 pnpm monorepo，包含协作插件、Sidebar、安装器与文档 |
| AgentTeams | [packages/agent-teams](<packages/agent-teams/README.md>)：角色分工、多模型委派、协作树与结论同步 |
| Sidebar 与音视频预览 | [packages/sidebar](<packages/sidebar/README.md>)、[sidebar-audio](<packages/sidebar-audio/README.md>)、[sidebar-video](<packages/sidebar-video/README.md>)：会话、文件导航与媒体预览 |
| [Tandem-Core](https://github.com/HypoxanthineOvO/Tandem-Core) | 单独维护的 DSH 核心 fork，仅保留扩展所需的接口补丁 |
| [Hypo-Workflow](https://github.com/HypoxanthineOvO/Hypo-Workflow) | 独立的规范与进度管理模块 |

安装、启停入口在仓库根目录，实现在 `scripts/`。`packages/providers/` 与 `packages/proxy/` 为后续可选扩展预留，目前没有对应包；本次公开内容通过 Core 已注册的 provider 使用自己的 API key。账号管理与中转模块不在本次发布范围内。

开发与维护：[仓库结构](<docs/ARCHITECTURE.md>) · [配置示例](<config.example/README.md>) · [清单说明](<docs/MANIFEST.md>) · [发布审查](<docs/REVIEW.md>) · [命名规范](<docs/NAMING.md>)。

## 许可与致谢

本仓库采用 [MIT 许可证](<LICENSE>)。上游 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 同样采用 MIT；Tandem Core 保留其版权与许可证，品牌使用遵循上游 [BRAND_GUIDELINES](https://github.com/deepseek-ai/deepseek-harness/blob/main/BRAND_GUIDELINES.md)。Tandem 是独立维护的扩展，使用自己的名称与视觉标识。

感谢 Better Sidebar 及音视频预览组件作者。组件的许可证、来源与署名见 [Sidebar fork 说明](<docs/sidebar/FORK.md>)、[AgentTeams NOTICE](<docs/agent-teams/NOTICE.md>)、[Audio UPSTREAM](<packages/sidebar-audio/UPSTREAM.md>) 和 [Video README](<packages/sidebar-video/README.md>)。

## 平台支持

| 平台 | 实际验证与当前安装状态 |
|---|---|
| Linux x64（glibc） | `4bd0071` 全新目录、PATH 无 Node/pnpm、中文空格及 `& % ! ( )` 路径：安装约 74–80 秒、启动约 3 秒；首页 200、后台启停、复用、身份保护通过；新会话默认 Tandem / Work mode、插件模型选择器、英文专家页九角色已验证；Core 包已锁定 |
| Windows x64 | Windows 11 / PowerShell 5.1，`4bd0071` 经 BAT 在 `测试 安装 & % ! (括号)` 安装 91.8 秒、全新首启 21.8 秒；SSH 断连与关闭 cmd 后保活、复用、停止通过，插件生命周期内 pnpm 命中安全 shim；Linux 交叉打包并经 Windows 两轮实测的 Core 包已锁定 |
| macOS arm64 | macOS 26.6.2、Mac 原生构建 Core；`4bd0071` 在中文空格及 `& % ! ( )` 路径安装 58 秒、启动 1 秒；SSH 断连保活、复用、停止、身份保护通过；Core 包已锁定，首次打开见 [macOS 指南](<docs/INSTALL-MACOS.md>) |
| macOS x64（Intel） | 全流程待实机验证，manifest 平台槽位为空 |
| Linux arm64 | 待验证，manifest 平台槽位为空 |

实机版本与验证范围见 [三平台验证记录](<docs/VERIFY-PLATFORMS.md>)。真实模型请求与真实 `delegate` 派发待用户配置 API key 后验证；真实鼠标双击、默认浏览器自动打开及 Gatekeeper 人工批准尚未验证。安装入口按平台选择 `v0.1.0` Pre-release 的对应 Core 包。
