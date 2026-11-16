# 发行版版本清单

[manifest.lock.json](../manifest.lock.json) 锁定 Tandem Core 和插件的版本、下载地址与 SHA256。安装器先验证全部包，再安装 Core、AgentTeams、Sidebar 及其音视频包，最后检查配置装载。

## v0.1.0 锁定产物来源

当前 Release 锁定 Core `c5b2991` 品牌版三平台包；下表保留品牌更新前的构建与完整实机验收来源。品牌版 Linux/Windows/Mac 安装启动冒烟均已通过，SHA256 以 `manifest.lock.json` 为准。

2026-11-16 锁定 Tandem `4bd0071` 实测的四插件与三平台 Core，版本均为 `0.1.0`。安装器从 `HypoxanthineOvO/Tandem`（四插件）与 `HypoxanthineOvO/Tandem-Core`（Core）的 `v0.1.0` Pre-release 下载（将在本次推送后创建）。`--local-artifacts` / `-LocalArtifacts` 仅用于离线或本地构建产物，仍校验清单 SHA256。

| 产物 | 构建来源与验证 |
|---|---|
| AgentTeams、Sidebar、Sidebar Audio、Sidebar Video | 从 Tandem `4bd0071` 快照构建，四包已用于 Linux/Windows/macOS arm64 安装实测 |
| Core linux-x64 | Core `796c8010` Linux 构建；Linux x64 全新无 Node/pnpm 环境实测 |
| Core win32-x64 | Core `796c8010` 在 Linux 交叉打包；Windows 11 / PowerShell 5.1 两轮实机验证，含特殊路径安装、后台生命周期与安全 pnpm shim |
| Core darwin-arm64 | Core `796c8010` 在 Mac 原生构建；macOS 26.6.2 arm64 实测安装、SSH 保活、复用、停止和身份保护 |
| Core darwin-x64、linux-arm64 | 待实机验证，平台槽位保持 `null` |

Windows 归档保留生成时的 `candidateValidation.windowsTested=false` 及候选 notice，未重写已实测包。该标记是交叉打包时的状态；后续 Windows 实测结论记录在 [维护验证摘要](<maintainers/verification-notes.md#2026-11-16-release-verification>)，归档字节保持不变。

在本仓库 `4bd0071` 上执行 `pnpm build`、`pnpm run pack:all` 后，AgentTeams、Audio、Video 与实测包逐字节一致。Sidebar 的 `package.json`、版本及归档内源码一致；五个 client bundle 的 CSS Modules 哈希/导出顺序和安装脚本的 CRLF/LF 不同。CSS 哈希输入包含构建目录绝对路径；因此清单采用在三平台实测过的 Sidebar 包，而非本次重打包文件。旧包和不同的重打包产物保留在 ignored `artifacts/superseded-*`，未删除。

## 字段

顶层必填：`schema`（`tandem-manifest/v1`）、`dshVersion`（最低 Core 版本）、`updatedAt`（生成时间）、非空 `components` 数组。旧的 `hypo-dsh-manifest/v1` 插件清单接口继续兼容。

| 组件字段 | 说明 |
|---|---|
| name | 唯一安全 slug，如 `tandem-agent-teams` |
| package | 唯一 npm 包名，如 `@tandem-dsh/agent-teams` |
| version | 组件版本，本批为 `0.1.0` |
| artifact | 构建包文件名，`.tgz` 或 `.tar.gz`；本地模式按此名称读取 |
| url | `https://github.com/HypoxanthineOvO/<repo>/releases/download/v0.1.0/<artifact>` |
| sha256 | 64 位十六进制；全零为候选占位，正式安装拒绝 |
| dshVersion | 可选，覆盖顶层最低 Core 版本 |
| upstream | fork 来源与署名入口 |

Core 组件另含 `kind: "core"`、`root`（顶层目录名）、`platformArtifacts`（平台映射）、`entrypoint`、`install` 和 `postInstall`。当前 manager 优先读取包内 `tandem-install.json` 的 `installArgs`、`postInstall`、`entrypoint` 和 `startArgs`，缺失时使用清单/内置默认值。旧 Python 安装器使用的 `cli`（argv 数组，支持 `{prefix}`）属于历史接口。Core 具体安装步骤见 [INSTALL-CORE.md](<INSTALL-CORE.md>)。

## 当前根入口：真实安装

根入口 `install.sh`、`Install.command`、`Install.bat` 调用 [manager.mjs](<../scripts/manager.mjs>)，执行真实安装。POSIX 入口会先下载/写入便携 Node 与 pnpm，再进入 manager；根入口没有无副作用的预演模式。不要向根入口传 `--dry-run`，它不会阻止安装。

- `--manifest` 指定本地 JSON 清单路径；当前 manager 不直接读取远程清单 URL。平台映射决定 Core 包，缺失的平台按 [平台记录](<VERIFY-PLATFORMS.md>) 处理。
- `--local-artifacts DIR` 按 `artifact` 文件名查找本地产物，仍执行 SHA256 与插件 package.json 的 `name/version` 校验。本地模式避免下载发行包，便携运行时和 npm 依赖仍可能需要网络。
- 全部发行包校验完成后才解包/安装 Core 与插件；归档路径检查拒绝绝对路径、`..` 和不符合声明的 Core 顶层目录。清单与包内安装声明决定将运行的代码，应使用可信发布者的产物。
- 覆盖已有 Core 或同名插件需 `--replace`。manager 在 Core 父目录建立 `.transaction-*` 与 `.staging-core-*`，备份 Core 和完整 web profile；安装失败时恢复两者并保留事务备份。
- 插件校验后保留在 `DSH_HOME/cache/tandem/artifacts/<sha256>/<artifact>`，再经 Core CLI carrier 调用 `plugin --profile web add --save-exact`。缓存供 profile 的 `file:` 依赖继续使用；清理前须核对引用。
- 安装门禁要求 `--profile web --dump-config` 成功且包含四插件包名；Web 启动与首页 HTTP 检查由单独冒烟完成。
- 根入口不提供 `--audit` 或 `--with-hypo-workflow` 功能。发布审核单独执行；Hypo-Workflow 按其仓库指引安装。

## 历史 Python 安装器（scripts/install.py）

[install.py](<../scripts/install.py>) 是保留的旧安装接口，直接以 `python3 scripts/install.py ...` 调用；它与当前根入口的 manager 分开，不由根入口转发。

- `--dry-run` 在该 Python 入口中检查本地清单和本地产物是否存在，输出步骤，不下载、不执行安装、不写盘，也不校验包内容；远程清单须先下载到本地再预演。
- `--audit` 在安装前调用包审核工具；`--with-hypo-workflow` 通过网络选装外部技能。这些开关只属于旧 Python 接口。
- 旧接口使用 `.tandem-transaction-*` 备份，并按选装情况备份/恢复技能目录；选装拒绝 `DSH_HOME/skills` 根目录符号链接。这些事务规则不描述当前 manager。

## 回填校验值

先完成 [发布审核](REVIEW.md) 的源码与最终包审核，再执行：

```bash
python3 scripts/update-manifest ./artifacts
# 下面执行真实安装，会下载依赖并写入 TANDEM_HOME：
./install.sh --manifest manifest.lock.json --local-artifacts ./artifacts
```

脚本按清单文件名读取本地产物，以 SHA256 回填全部组件并更新时间；任何包缺失时不改写清单。最终清单应与 Release 上的包逐字节对应。候选格式模板见 [manifest.example.json](../manifest.example.json)。
