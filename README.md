![Tandem](docs/assets/tandem-hero.png)

# Tandem v0.2

[English](README.en.md) | 中文

Tandem 是基于 DeepSeek Harness `dsh-v0.2.3-alpha.3` 的 agent harness（智能体框架）。在 Web 界面中，你可以管理工作区和会话、为不同角色配置模型，以及浏览工作区文件。构建与安装均在同一份源码检出中完成。见 [上游与许可证](UPSTREAM.md)。

<a id="run"></a>
<a id="run-from-source"></a>

## Linux 快速开始

准备带开发头文件的 Node.js（24.22.3 或更新的 24.x，或者 26.13.1 及以上）、pnpm 11.28.5、C/C++ 编译工具链和 `flock`。在仓库根目录执行以下命令。开始前请阅读[安全说明](SAFETY.zh.md)。

```sh
./install.sh
./start.sh
```

启动后，用浏览器打开终端所示文件中的登录地址。服务默认在 `127.0.0.1:3080` 监听，可用 `TANDEM_PORT` 改端口。安装、启动和停止默认共用 `~/.local/share/tandem`，可通过 `TANDEM_HOME` 指定绝对路径。保留源码检出及构建产物供后续启动使用。

在 Web 界面的模型设置中配置 API key，或使用 [配置示例](config.example/README.zh.md) 接入环境变量、PassBridge 或模型网关。要停止 Web 服务，请执行以下命令。

```sh
./stop.sh
```

## 内置插件

| 插件 | 功能 |
| --- | --- |
| `tandem-providers` | 管理模型来源、账户池、用量和故障转移 |
| `dsh-hypo-collaboration` | 在会话中管理子智能体任务和协作 |
| `dsh-better-sidebar` | 在侧边栏浏览文件、编辑内容和打开工具 |
| `dsh-secret-vault` | 连接外部凭据库并提供保密输入 |
| `dsh-hypo-network-transport` | 为指定上游服务配置代理 |
| `dsh-hypo-audio-preview` | 在工作区预览音频 |
| `dsh-video-preview` | 在工作区预览视频 |
| `dsh-workspace-file-links` | 从对话打开工作区文件链接 |

## PassBridge

PassBridge 是可选的外部凭据管理器。Tandem 通过 Unix 套接字连接已运行的 PassBridge。启动时会检查标准套接字位置，可用 `PASSBRIDGE_SOCKET` 指定绝对路径。连接成功后，可在「设置 › 密钥」管理条目，并在对话中使用保密输入。见 [凭据库插件](tandem-plugins/secret-vault/README.md)。

## 从 v0.1.0 迁移

v0.2 更换了 Core、插件组合和 profile 布局，属于不兼容重写。保留旧目录，用新的 `TANDEM_HOME` 安装 v0.2，再按需要重新配置模型和插件。v0.1.0 的配置和 Session 数据应继续由原安装读取。
