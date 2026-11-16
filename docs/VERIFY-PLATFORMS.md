# 三平台快速验证

本文件记录面向没有开发环境用户的安装、后台启动和停止验收。产品名统一来自 [brand.json](../brand.json)：`Tandem`。平台包须匹配实际系统与架构；启动形态固定为本项目 fork Core 的 `dsh web` + 本机浏览器，不提供官方 DSH Desktop 安装路径。

## 最终实机结果（2026-11-16）

Core c5b2991 品牌版三平台安装启动冒烟通过（Linux/Windows/Mac）。

固定安装器与插件输入为 Tandem `4bd00711ea28c9facf3b013915a8ed0ce10cb483`，Core 为 `796c801028b32747cf14505c9fe7a348a31ffdbc`。三平台均在全新目录、PATH 无 Node/pnpm 的环境使用本地产物；测试端口限定为 3190–3199。

| 平台 | 最终实测 | 清单状态 |
|---|---|---|
| Linux x64（glibc） | 中文、空格、`& % ! ( )` 路径安装约 74–80 秒，启动约 3 秒，首页 200；后台启停、复用与身份保护通过；新会话默认 Tandem / Work mode、插件 Model selection、英文 Expert routing 九角色已验证 | `linux-x64` 已锁定 |
| Windows x64 | Windows 11 / PS5.1 / GBK，经 BAT 在 `测试 安装 & % ! (括号)` 安装 91.8 秒、全新首启 21.8 秒；SSH 断连及关闭 cmd 后保活、首页 200、复用、停止通过；生命周期脚本内裸 pnpm 命中安全 shim（11.28.5） | `win32-x64` 已锁定；Linux 交叉打包，Windows 两轮实测，候选标记保留 |
| macOS arm64 | macOS 26.6.2，Mac 原生构建 Core；中文、空格、`& % ! ( )` 路径安装 58 秒、启动 1 秒；SSH 断连后首页 200、复用、停止与身份保护通过 | `darwin-arm64` 已锁定 |
| macOS x64（Intel） | 待实机验证 | `darwin-x64: null` |
| Linux arm64 | 待实机验证 | `linux-arm64: null` |

安装器按清单从 GitHub `v0.1.0` Pre-release 下载对应平台包（将在本次推送后创建）；`--local-artifacts` / `-LocalArtifacts` 仅用于离线或本地构建产物。首次打开 macOS 入口及 Gatekeeper 处理见 [INSTALL-MACOS](<INSTALL-MACOS.md>)。真实模型请求与真实 `delegate` 派发需用户 API key，仍待验证；真实鼠标双击、默认浏览器自动打开、Gatekeeper 人工批准亦未验证。日期、提交与关键数字保存在仓库内的 [维护验证摘要](<maintainers/verification-notes.md#2026-11-16-release-verification>)；原始实机报告不随仓库发布。

## 入口与数据目录

- Windows：双击 `Install.bat` 安装；`Start.bat`、`Stop.bat` 独立启停。入口委托给 Windows 自带 PowerShell 5.1，不需要 WSL、Python 或预装 Node。PS1 使用纯 ASCII、CRLF；读取 JSON 显式指定 UTF-8，避免 PS5.1 的 ANSI 默认编码。`.gitattributes` 固定 BAT/CMD/PS1 为 CRLF。
- macOS：双击 `Install.command`、`Start.command`、`Stop.command`。首次打开和 quarantine 的处理见 [macOS 首次打开](INSTALL-MACOS.md)，不要全局禁用 Gatekeeper。Git checkout 通常保留可执行位；归档下载后可用 `chmod +x *.command`。Shell 入口兼容系统 Bash 3.2，不使用 `${var,,}`。
- Linux：运行 `./install.sh`，之后单独运行 `./start.sh`、`./stop.sh`。
- 默认目录：Windows `%LOCALAPPDATA%\Tandem`，macOS `~/Library/Application Support/Tandem`，Linux `~/.local/share/tandem`。Core 位于安装目录 `core`，独立的 DSH_HOME 位于 `home`；不复用已有 `~/.dsh` 或 hypo-dsh home。可用 `TANDEM_HOME` 覆盖整个产品目录；安装参数 `--prefix`、`--dsh-home` 可分别覆盖 Core 与数据目录。删除了从未读取的 `brand.json.installDirectory`；默认目录由 `productName` 和各平台标准数据目录推导，不维护第二套无效配置。
- Node 24.16.0 来自 nodejs.org，校验官方 `SHASUMS256.txt`；pnpm 固定为 11.28.5。版本读自 `brand.json`。安装器以便携 `node npm-cli.js` 安装 pnpm；所有安装、插件与服务子进程继承系统 PATH，前置 POSIX `runtime/bin` 或 Windows `runtime`。Core 包内 `tandem-install.json` 声明安装步骤；当前接口为 `pnpm install --filter @deepseek-ai/dsh... --frozen-lockfile --ignore-scripts`，随后执行 `node packages/subprocess/subprocess-local/scripts/ensure-spawn-helper.mjs`，不使用 `--prod`。
- 默认端口 3080，忙时顺延到 3179；服务只绑定 `127.0.0.1`。测试必须设置 `TANDEM_PORT=3190 TANDEM_PORT_MAX=3199` 限制范围。状态记录在 `state/web.json`，日志在 `state/web.log`。启动脚本交换 Core 一次性 token，使用临时 cookie 检查首页 HTTP 200，再打开带 token 的默认浏览器 URL。无图形环境设置 `TANDEM_NO_BROWSER=1`；首启与复用均在本机终端打印带认证的 URL，也可私下读取 `<TANDEM_HOME>/state/web.json` 的 `url` 打开。不要分享链接或贴到共享日志。
- `TANDEM_ARTIFACTS` 可指定本地产物目录，也可使用 `--local-artifacts`。`TANDEM_START_TIMEOUT` 是就绪等待预算，单位秒，默认 120；接受正数（如 `TANDEM_START_TIMEOUT=180`），非正数或非数值在启动前报错。就绪 URL 与首页检查共用预算，不固定等待满额；等待期间发现 Core 已退出立即失败并打印本次日志最后 20 行。
- Linux/macOS 用 Node `--title=tandem-core-<随机UUID>` 与 `LC_ALL=C` 的 `ps lstart` 共同校验实例，不比较中文路径；`Z` 状态视为退出。Windows 用 CIM 的 UTF-8 CommandLine 匹配相同 ASCII title 参数。查询失败、活进程身份不符、旧记录缺标记/启动时间时 Start/Stop 报错并保留记录，不会另开实例或丢失管理信息。旧实例须按错误提示人工核对 PID，再用 `kill -TERM`（Windows 为 `Stop-Process`）退出；不存在的 PID 可自动清理。Core staging 与事务备份放在目标 Core 父目录，不依赖 TMPDIR 与安装盘同卷；失败时恢复 Core/profile 并保留事务备份。
- 首次使用在 Web 页面打开 **Settings → Models**，选择或添加 provider，填写并保存 API key。Core 将凭据写入安装目录 `home/.credentials.yaml`，验证时不读取该文件。

## Linux 端到端

在仓库根目录准备 Core 与插件最终包，包名需与 manifest 的 `artifact` 完全一致。仅使用 3190–3199，不占用 3080/3081；本机 `/usr/bin/node` 存在时，仅设置 `PATH=/usr/bin:/bin` 不算无 Node 验收。以下专用工具目录保留系统命令，但剔除 Node/npm/pnpm 入口，且每次操作使用 `env -i`：

```bash
WORK=$(mktemp -d /tmp/tandem-verify-XXXXXXXX)
ARTIFACTS="$WORK/artifacts"
mkdir -p "$ARTIFACTS" "$WORK/system-bin" "$WORK/home"
cp artifacts/tandem-core-0.1.0-linux-x64.tar.gz "$ARTIFACTS/"
cp artifacts/tandem-dsh-*-0.1.0.tgz "$ARTIFACTS/"
python3 - "$WORK/system-bin" <<'PY'
from pathlib import Path
import sys
for command in Path('/usr/bin').iterdir():
    if command.name not in ['node', 'nodejs', 'npm', 'npx', 'pnpm', 'pnpx', 'corepack']:
        (Path(sys.argv[1]) / command.name).symlink_to(command)
PY
env -i HOME="$WORK/home" PATH="$WORK/system-bin" TMPDIR=/dev/shm \
  TANDEM_HOME="$WORK/app 中文 space & % ! ( )" TANDEM_PORT=3190 TANDEM_PORT_MAX=3199 TANDEM_NO_BROWSER=1 \
  /bin/bash -c '
    set -e
    test -z "$(command -v node)"
    test -z "$(command -v pnpm)"
    ./install.sh --local-artifacts "$1/artifacts"
    mkdir -p "$TANDEM_HOME/state"
    python3 -c '\''import os,pathlib; (pathlib.Path(os.environ["TANDEM_HOME"])/"state/web.log").write_text("预先写入中文日志："*10000+"\n")'\''
    for attempt in 1 2; do
      ./start.sh
      URL=$("$TANDEM_HOME/runtime/bin/node" -e "process.stdout.write(require(process.argv[1]).url)" "$TANDEM_HOME/state/web.json")
      code=$(curl -sS -L -c "$1/cookies" -b "$1/cookies" -o /dev/null -w "%{http_code}" "$URL")
      test "$code" = 200
      echo "run=$attempt HTTP=$code"
      ./stop.sh
      test ! -f "$TANDEM_HOME/state/web.json"
      if curl -sS --max-time 2 http://127.0.0.1:3190/ -o /dev/null 2>/dev/null; then exit 1; fi
      echo "run=$attempt STOP=closed"
    done
  ' bash "$WORK"
```

`TMPDIR=/dev/shm` 与 `/tmp` 安装目录位于不同文件系统时，同时覆盖跨卷回归；用 `df -T /tmp /dev/shm` 或 `stat -c %d` 确认，不要只按目录名推断。关掉启动 shell 后也应能访问。完成后先确认 PID/端口退出，再核对 `WORK` 的绝对路径，最后仅清理本次临时目录。

早先旧仓库的 2026-11-15 Linux 基线记录（以下包哈希和测试数不代表本仓库当前整合版）：全新 HOME 和安装目录（含中文、空格），Node/pnpm 在受限 PATH 均不存在；真实下载 Node 与 SHASUMS256，完整安装 Core 和四个插件，退出码 0。`TMPDIR=/dev/shm` 为 tmpfs，安装目录为 btrfs；预置 270001 字节中文日志后两次 start→首页 HTTP 200→stop 均通过，3190 停止后不再监听。`node --test scripts/manager.test.mjs` 的 PATH、Windows UTF-8 查询、查询失败保留 PID、进程不存在、中文日志字节偏移五条回归通过；CI 产物准备和 PID 快照的三条回归也通过，共八条。原样执行 workflow 的 Linux 安装/启停步骤也退出 0，两轮停止及 finally 均确认 PID 不存在、3190 关闭，并清理成功 fixture。冻结 Linux 包 SHA256 仍为 `3b55ab3cb12b7c64f976273c55b901a4d280d6708a5aef1f21e82948fb282517`。

## Windows/macOS 快速验证与 CI 草稿

Windows 10/11 x64 全新本地账户：双击安装，确认 nodejs.org 下载校验、pnpm 与五个 artifact 安装；关闭安装命令窗后，运行 Start.bat，检查浏览器首页与 `state/web.json`、`state/web.log`。再运行 Start.bat 确认复用同一 PID/端口只开页面，最后 Stop.bat 并确认 PID/端口退出。使用 Windows 自带 `powershell.exe`（不是只用 PowerShell 7 的 `pwsh`）在仓库根运行：

```powershell
$files = 'scripts/Install.ps1','scripts/Run.ps1'
foreach ($file in $files) { $tokens=$null; $errors=$null; [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $file),[ref]$tokens,[ref]$errors) | Out-Null; if ($errors.Count) { throw ($errors | Out-String) } }
```

macOS Intel 与 Apple Silicon 各用新账户：在 Finder 右键逐个打开 `.command`，完成 Node SHA256 校验与安装；关闭终端窗后用 Start.command/Stop.command 验证后台存活、重复启动和 PID 身份保护。检查首次 Gatekeeper/quarantine 流程和默认浏览器打开。

`.github/workflows/installer-static-draft.yml` 增加 Ubuntu、macos-15（ARM64）、macos-15-intel（x64）和 windows-latest 实际安装/启动/HTTP 200/停止/重启任务；Windows 全程 `shell: powershell`，先做 PS5.1 ParseFile，再经 `cmd.exe /c` 执行三个 BAT；macOS 用 `/bin/bash` 执行三个 `.command`。按 [GitHub runner-images 支持列表](https://github.com/actions/runner-images#available-images) 将原要求的 macos-14 调整为 macos-15（macos-14 已于 2026-11-02 退役），Core ARM64 job 同步迁移。CI 产物准备使用独立 `.cjs` 文件，不通过 PS5.1 原生参数传递内嵌 JavaScript 双引号。临时安装目录含空格和中文，去掉 Node/pnpm PATH，并限制 3190–3199。每次启动保存不含 token 的 PID/端口快照，停止后及 finally 清理阶段均轮询断言 PID 不存在、端口关闭；失败保留目录并上传 Web 日志及快照，不上传凭据文件。任务按固定 Core 提交 `d6e2fdfc05a24d6bfacdf3181a72e418dbfee444` 构建（手动触发可用 `core_ref` 覆盖），仅在临时 manifest 中记录该原生产物的 SHA256，再下载 manifest 的插件 release 包。草稿仍需有效的远端 Core 源码和插件 release URLs；未推送、未触发 GitHub CI；CI 草稿本身不是 Windows/macOS 通过证据，独立实机结果见下一节。

## Linux 生成 Windows Core 候选

Core 仓库可运行 `python3 scripts/package-core.py win32-x64 --allow-cross-windows-candidate --stage-dir /tmp/tandem-stage --output-dir /tmp/tandem-candidates`：仅允许 Linux→win32-x64。输出优先级为显式 `--output-dir`、`TANDEM_ARTIFACT_DIR`、默认 `artifacts/candidates/`；`--stage-dir` 控制自动清理的 staging 子目录的父目录，默认 `.release-stage/`。自定义位置不改变包内 `tandem-install.json.candidateValidation.windowsTested=false`，不修改安装器 manifest。目录参数详情见 Tandem-Core 仓库的 `docs/PACKAGE-CORE.md`。候选排除所有 `.node`；JS `lib/`、Web dist 可复用，Windows 的 node-pty/sharp 等平台依赖由目标机 pnpm 安装选择。Windows 包须经 Windows 实机验收后才能锁定；当前锁定包已完成两轮实测，保留交叉打包时的候选标记，来源见 [清单说明](<MANIFEST.md#v010-锁定产物来源>)。

2026-11-15 已生成候选 `tandem-core-0.1.0-win32-x64.tar.gz`（43289336 字节，SHA256 `c770d10131d1b132686865fa421f363ef9cdd4755a51a117fc9707fe680d1889`），检查包内 CLI/Web dist 存在且没有 `.node` 文件。这是早期候选的组包记录；当前清单使用后续 SHA256 为 `356c4e5f…98d`、已在 Windows 实测的归档，不使用此旧包。Darwin 仍必须在 macOS runner 原生构建，CI 检查运行 Node 的 `process.arch`，并用 `file` 核对包内 `system.node` 的 Mach-O 架构；不在 Linux 伪造 Darwin 包。


## 2026-11-15 实机发现与修复范围

早期输入为 Tandem `ccd4fbf`、Core `796c8010`。以下记录问题原因；最终状态以上方 `4bd0071` 矩阵为准。

| 平台 | 早期发现 | 修复与最终实测 |
|---|---|---|
| macOS 26.6.2 arm64 | 空 locale 时中文路径被 `ps` 转义，重复 Start 创建第二实例，Stop 删记录但留下服务 | ASCII UUID title + C locale lstart；`4bd0071` SSH 保活、重复 Start 同 PID、坏身份 Stop 退出 1 且留记录、恢复后 Stop 清 PID/端口通过 |
| Windows 11 x64 / PS5.1 / GBK | SSH 退出后 Core 被 Job 回收；原 15 秒首启预算不足；npm 生成的 pnpm.cmd 在 `&` 路径失败 | WMI 独立启动、默认 120 秒预算、Core CLI carrier + 安全 shim；`4bd0071` 指定特殊路径 BAT 安装、首启 21.8 秒、SSH/关 cmd 保活、复用、停止与生命周期 pnpm 通过 |

macOS quarantine 历史实测：带标记的 `bash Install.command` 可执行；带标记 `open` 阻塞，清除标记后 Terminal 实际执行；tar.gz 与 git archive ZIP 解包入口均为 0755。安全弹窗的目视确认、人工批准以及浏览器下载→Archive Utility 的完整标记传播尚未验证。默认浏览器分支只做 mock/dry-run；本轮实机通过终端入口与 HTTP 检查，Linux 另有上述 UI 实测。`v0.1.0` Pre-release 的在线下载仍待发布后验证。

### Windows WMI 启动与特殊路径

本节的 WMI/转义说明仅适用于服务启动参数；插件安装使用「插件安装路径」一节所述的独立 CLI carrier。

`Win32_Process.Create` 在调用者 Job 之外创建隐藏 `cmd.exe`，由 cmd 重定向日志。manager 先关闭自己预开的日志句柄，避免 Windows 文件共享冲突；然后轮询该 cmd 的直接 Node 子进程，以 ASCII title 找到真实 Core PID 写入原 `state/web.json`，不是把 wrapper PID 当作 Core。WMI/CIM 不可用会明确报错，不退回已知会被 Job 回收的 detached spawn。

环境通过 PowerShell stdin JSON 写入 `Win32_ProcessStartup.EnvironmentVariables`，不进入进程命令行。路径/业务参数只使用整体加双引号的 `"%TANDEM_LAUNCH_ARG_N%"` 和 `"%TANDEM_LAUNCH_LOG%"` 引用，真实值在环境中；只有纯 ASCII title 直接写入命令，供失败清理时识别 wrapper；`cmd /d /v:off /s /c` 关闭 AutoRun/延迟展开，且不使用 CALL，因此值里的 `%NAME%` 不会二次展开，`!` 保持字面值，`& | < > ^ ( )` 在引号内。参数结尾反斜杠按 Windows argv 规则成倍转义；日志重定向目标不按 argv 规则转义。普通含 `%` 的路径不再拒绝。引号、CR/LF 和 NUL 仍不接受；安装前检查安装/Core/home 目录，安装声明的启动参数也检查；错误会明确要求更换路径/参数。PS5.1/真实 cmd 已在 `测试 安装 & % ! (括号)` 的准确组合路径实测通过；未遍历所有元字符排列。

根 BAT 薄入口直接调用 `scripts/*.ps1`，不再用 CALL 转发到另一 BAT；根与 scripts 两层都关闭继承的延迟展开，避免入口目录、安装参数中的 `%NAME%` 或 `!` 在进入 manager 前就被改写。BAT 通过 `%*` 转发参数，带空格的值需用双引号包住，如 `Install.bat -LocalArtifacts "C:\Tandem artifacts"`；避免尾反斜杠紧贴闭引号（如 `"C:\a b\"`），可写为 `"C:\a b\."`。此约束属于 BAT/PowerShell 入口参数解析，与 manager 内部对启动参数的转义分开。

Create 返回 wrapper PID 后，发现真实 Core PID 之前的查询异常、wrapper 提前退出、10 秒超时都进入统一失败清理。清理先匹配 wrapper 完整 CommandLine 和实例 title，或匹配直接 Node 子进程 title，才执行限定 PID 的 `taskkill /T /F`，检查退出码并确认进程消失。不匹配或清理查询/命令失败不盲杀其他 PID，而是报出本次 wrapper PID、已知 Core PID 与 title，要求人工核对残留，不伪报清理成功。包内启动声明在读取后立即校验，早于 pnpm/postInstall。

### 插件安装路径

安装器通过 [`scripts/core-cli.mjs`](<../scripts/core-cli.mjs>) 导入 Core 已构建 CLI 的 `runCli`，向正式安装入口（manager）发起的 Core CLI 调用注入便携 Node + `pnpm.mjs`（兼容 `pnpm.cjs`）及原环境。三平台正式安装入口共用此 carrier，Core 的直接包管理调用不执行 `pnpm.cmd`；修复该 shim 未加引号的 `SET dp0=%~dp0` 遇 `&` 被 cmd 拆开的安装失败。Windows 还在 PATH 最前放置安装器自有的 `shims/pnpm.cmd` 与 `pnpx.cmd`，以双引号引用 Node/JS 路径、关闭延迟展开且不设置 `dp0` 变量，供插件生命周期脚本内的裸 `pnpm` 调用使用。Core 无需改动或重打包。Linux 在全新 `TANDEM_HOME` 含 `& % ! ( )`、中文和空格、PATH 无 Node/pnpm 的环境完成安装、首启、首页 200 和停止；**Windows 11 / PS5.1 已实机通过**：准确路径 `测试 安装 & % ! (括号)` 内安装、启停及生命周期裸 pnpm=11.28.5，首项为自有安全 shim。开发者专用 `scripts/agent-teams/smoke.mjs` 使用调用者的 Node/pnpm；该入口不属于正式安装器特殊路径保证范围。

### 本机回归入口

运行 `node --test scripts/*.test.mjs` 验证 ASCII 身份、旧/坏记录保留、Z 状态、CIM UTF-8、WMI stdin 环境/命令构造、秒数预算和实际子进程提前退出/超时日志。运行 `node scripts/verify-posix-lifecycle.mjs` 使用仓库 `artifacts/` 做两轮真实安装：locale 全空和 `LC_ALL=C`，每轮全新显式 `TANDEM_HOME` 含中文、空格及 `% & (!)`，PATH 剥离 Node/pnpm，仅占 3190–3199。每轮断言首页 200、重复 Start 复用、故意改坏启动时间后 Start/Stop 报错且记录逐字保留、恢复记录后 Stop 的 PID 消失与端口关闭、再 Start→200→Stop；最后仅清理本次临时目录。验证器不会读取已有用户凭据。

2026-11-16 本仓库整合版 Linux 回归：`node --test scripts/*.test.mjs` 32/32 通过（manager 28 条），含 WMI Create 后查询抛错、找不到 Node 超时、清理失败三种 mock，以及包内坏声明在 pnpm 前拒绝。`node scripts/verify-posix-lifecycle.mjs` 退出 0：

| locale | 全新安装耗时 | 首启→再启 PID | 首页/复用/身份负测 | 最终状态 |
|---|---:|---|---|---|
| LANG/LC_ALL/LC_CTYPE 全空 | 102.636 秒 | 2220339→2221511 | HTTP 200；重复 Start 同 PID；坏时间 Start/Stop 均 1 且记录保留 | 两 PID 消失，3190 关闭 |
| LC_ALL=C，LANG/LC_CTYPE 空 | 61.221 秒 | 2233979→2235674 | HTTP 200；重复 Start 同 PID；坏时间 Start/Stop 均 1 且记录保留 | 两 PID 消失，3190 关闭 |

两轮均真实下载和校验便携 Node，完整安装 Core 与四插件；本轮 npm 下载缓存位于测试临时根并在两轮间复用，不代表全网冷缓存耗时。测试根 `/tmp/tandem-posix-nGJ0zF` 已核对绝对路径后清理。首轮开发验证曾在 TERM 后遇到一次不匹配 ps 快照；现对不匹配快照复查一次，只有精确身份或确认退出/Z 才继续，持续不匹配仍保留记录报错，最后两次完整双轮回归均通过。actionlint 1.7.12、ShellCheck 0.10.0（所有根/scripts 的 sh/command）、所有 scripts mjs 的 `node --check` 与 Core Python compile 均通过；actionlint 1.7.7 的旧 runner 标签表曾误报 `macos-15-intel`，未为此改 CI 标签。

Core 目录回归：真实运行 `python3 scripts/package-core.py win32-x64 --allow-cross-windows-candidate --stage-dir <临时stage> --output-dir <临时output>`，显式输出覆盖环境输出，包内 CLI 存在、无 `.node`、candidateValidation.windowsTested=false。隔离小仓库确认省略 `--output-dir` 时遵循 `TANDEM_ARTIFACT_DIR`，不写仓库 stage/artifacts；预置 archive+sha 和仅预置 sha 两种冲突均失败且旧字节完全不变。归档完成后通过目标目录内临时文件和排他原子 hardlink 发布，不隐式覆盖旧产物；无 hardlink 支持的文件系统会报错而不是降级覆盖。所有本轮打包临时目录已清理。

`verify-lifecycle-pnpm.mjs <绝对临时目录>` 在本地 fixture 插件的 `prepare` 与 `install` 中执行 `pnpm --version`。Linux 特殊路径安装已通过；Windows shim 的构造回归与指定特殊路径内的真实 cmd 生命周期执行均已通过。CI 的首启输出与失败日志副本经过 token 脱敏，只上传脱敏副本；本机可用 `TANDEM_REDACT_URL=1` 启用相同终端脱敏。
