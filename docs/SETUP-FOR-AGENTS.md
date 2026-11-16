# Install Tandem for a user

Use the root installer for the detected OS, start its local Web service, then guide the user to enter their own API key in the browser. The installer downloads a portable Node runtime; a global Node, pnpm, Python or WSL installation is not required. Tandem runs the forked Core's `dsh web` with a browser.

## 1. Detect platform and choose an entry

Inspect the OS and process architecture before running an installer. On POSIX use `uname -s; uname -m`; on Windows use PowerShell's `[Environment]::Is64BitOperatingSystem` and `$env:PROCESSOR_ARCHITECTURE`. On Apple Silicon use a native arm64 terminal rather than selecting an Intel package because the terminal is under Rosetta.

| Platform | Install | Start | Stop | Manifest key |
|---|---|---|---|---|
| Windows x64 | `Install.bat` | `Start.bat` | `Stop.bat` | `win32-x64` |
| macOS arm64 | `Install.command` | `Start.command` | `Stop.command` | `darwin-arm64` |
| macOS Intel | `Install.command` | `Start.command` | `Stop.command` | `darwin-x64` |
| Linux x64 | `./install.sh` | `./start.sh` | `./stop.sh` | `linux-x64` |
| Linux arm64 | `./install.sh` | `./start.sh` | `./stop.sh` | `linux-arm64` |

Read the current [manifest](<../manifest.lock.json>) and [platform support record](<VERIFY-PLATFORMS.md>). Tandem `4bd0071` passed fresh-directory installation with no Node/pnpm on PATH and Chinese/space/`& % ! ( )` paths on Linux x64, Windows x64 and macOS arm64. Linux installation took about 74–80 seconds and start about 3 seconds. On Windows 11 / PowerShell 5.1, BAT installation in `测试 安装 & % ! (括号)` took 91.8 seconds and fresh first start 21.8 seconds; SSH disconnection, closing cmd, reuse, Stop and lifecycle-script pnpm via the safe shim passed. On macOS 26.6.2 arm64, installation with the Mac-native Core took 58 seconds and start 1 second; SSH survival, reuse, Stop and identity protection passed. Those three Core artifacts are locked. Intel Mac and Linux arm64 await hardware verification and retain null slots. A null entry means the package is unavailable, even when its launcher exists: stop and report the missing artifact; use the actual OS/architecture.

The installer downloads matching platform artifacts from the GitHub `v0.1.0` Pre-release, which will be created after this push. Use `--local-artifacts` / `-LocalArtifacts` only for offline or locally built artifacts matching the manifest; see the [architecture guide](<ARCHITECTURE.md>) for local builds. A source ZIP alone has no prebuilt Core.

## 2. Install

Run from the extracted repository root. First installation needs access to nodejs.org, the npm registry, and GitHub when downloading release artifacts. The launcher downloads Node 24.16.0, verifies its archive against the official `SHASUMS256.txt`, installs pnpm 11.28.5, checks artifact SHA256 and plugin identity, then installs Core and four plugins.

Plan for approximately **1–2 minutes on Linux**, **about 2 minutes on Mac**, and **up to around 10 minutes for a first Windows installation**, depending on the network and caches. Keep the command running while downloads and dependency installation progress. Use a command-tool time budget that covers this first installation; the startup timeout below is a separate setting.

```bash
# Linux; on Mac the terminal equivalent is: bash Install.command
./install.sh

# Offline/local-build artifacts: a directory containing the five matching artifacts
./install.sh --local-artifacts "/absolute/path/to/artifacts"
```

```powershell
# Windows, from a PowerShell terminal at the repository root
.\Install.bat
# Offline/local-build artifacts; PowerShell parameter names, not POSIX flags
.\Install.bat -LocalArtifacts "C:\Tandem artifacts"
```

The five artifacts are one platform-specific Core tar.gz plus AgentTeams, Sidebar, Sidebar Audio and Sidebar Video tgz files. Their exact filenames and hashes must match the manifest. The installer also searches the checkout's local `artifacts/` directories. Do not edit a hash merely to accept an unexpected download.

Default independent installation roots:

| OS | Root |
|---|---|
| Linux | `~/.local/share/tandem` |
| macOS | `~/Library/Application Support/Tandem` |
| Windows | `%LOCALAPPDATA%\Tandem` |

Each root contains `runtime/`, `core/`, `home/`, `downloads/`, `state/` and an installation record. Core's `DSH_HOME` is `<root>/home`; existing DSH data is separate. Set `TANDEM_HOME` to an **absolute path** before installation to select a different root, and keep that value for every Start, Stop and upgrade. Advanced install-only overrides are `--prefix` / `--dsh-home` on POSIX or `-Prefix` / `-DshHome` on Windows; they must be separate, non-nested directories. Start reads those choices from the installation record. The Node-based Core CLI carrier and safe Windows pnpm shim passed hardware testing in `测试 安装 & % ! (括号)`. Linux and macOS arm64 fresh installations with Chinese characters, spaces and `& % ! ( )` also passed. For macOS first-launch Gatekeeper instructions, see [INSTALL-MACOS](<INSTALL-MACOS.md>).

Hypo-Workflow is a separately maintained companion module. Follow its [installation instructions](https://github.com/HypoxanthineOvO/Hypo-Workflow) to add its project rules and skills; the current root manager installs Core and the four plugins.

## 3. Start the background service

```bash
./start.sh                  # Linux
bash Start.command          # Mac terminal alternative to Finder double-click
```

```powershell
.\Start.bat                 # Windows, including an AI command tool
```

Start returns after readiness. The Web service continues after the command tool or terminal exits. Windows uses WMI/CIM to launch outside the calling process's Job; launching from an AI's command tool also keeps it running. If WMI/CIM is unavailable, inspect the reported error rather than substituting a terminal-bound launch. Windows `4bd0071` passed survival after SSH disconnection and closing cmd, reuse and Stop in the tested special-character path; installation took 91.8 seconds and fresh first start 21.8 seconds. macOS arm64 passed SSH survival, reuse, Stop and identity protection. See [VERIFY-PLATFORMS](<VERIFY-PLATFORMS.md#最终实机结果2026-11-16>).

The service binds only to `127.0.0.1`. Default port: 3080, advancing through 3179 when occupied. Repeating Start opens the existing instance rather than starting another one. First Start and repeated Start print the authenticated URL in the local terminal, including with `TANDEM_NO_BROWSER=1`; CI or `TANDEM_REDACT_URL=1` redacts the token. Open that URL privately; a bare localhost URL in a fresh browser can return `authentication required`. Treat the launch URL as temporary access information and keep it out of shared logs and screenshots.

| Environment variable | Meaning |
|---|---|
| `TANDEM_HOME` | Absolute installation root; use the same value for install/start/stop |
| `TANDEM_NO_BROWSER=1` | Do not open a browser automatically; print the authenticated URL in the local terminal |
| `TANDEM_REDACT_URL=1` | Redact authentication tokens in terminal output; also automatic with `CI=true` or `GITHUB_ACTIONS=true` |
| `TANDEM_PORT` | First port to try |
| `TANDEM_PORT_MAX` | Last allowed port; default is first port + 99, capped at 65535 |
| `TANDEM_START_TIMEOUT` | Positive readiness budget in **seconds**, default 120; URL discovery and homepage check share it |
| `TANDEM_ARTIFACTS` | Local installation artifact directory; alternative to `--local-artifacts` |

Example for a separate Linux/Mac test instance:

```bash
export TANDEM_HOME="/absolute/path/to/new-tandem-test"
export TANDEM_PORT=3195 TANDEM_PORT_MAX=3199 TANDEM_NO_BROWSER=1
export TANDEM_START_TIMEOUT=180
./install.sh --local-artifacts "/absolute/path/to/artifacts"
./start.sh
# Open the printed authenticated URL privately; do not paste it into shared logs.
# Keep the same environment until ./stop.sh has completed.
```

For Windows set `$env:TANDEM_HOME`, `$env:TANDEM_PORT`, `$env:TANDEM_PORT_MAX`, `$env:TANDEM_NO_BROWSER` and `$env:TANDEM_START_TIMEOUT` before invoking the BAT entries. Read the manager's port/PID from `<TANDEM_HOME>/state/web.json` and diagnostics from `<TANDEM_HOME>/state/web.log`. The `url` field in `web.json` is an alternate authenticated entry: open it privately and never paste it into shared logs.

## 4. Ask the user to enter their API key

**The user enters the key directly in the browser.** Do not request it in chat, read credential files, put it in commands, or include it in screenshots. Core saves credentials under the selected installation's data home.

The following labels were checked in an isolated Linux x64 installation on port 3195 with empty credentials, in both UI languages. No key was entered and no provider request was made.

| Task | English UI | 中文界面 |
|---|---|---|
| Open model settings | Bottom-left **More** (accessible name **Account menu**) → **Settings** → **Models** | 左下 **更多**（无障碍名称「账号菜单」）→ **设置** → **模型** |
| Configure existing DeepSeek card | **DeepSeek** (`deepseek-official`) → **API key** → **Apply** | **DeepSeek**（`deepseek-official`）→ **API 密钥** → **保存** |
| Add a catalog provider | **Add model provider** → **Third-party model provider** → **Provider** dropdown → choose e.g. `openai` → **API key** → **Apply** | **添加模型提供商** → **第三方模型提供商** → **提供商**下拉框 → 选择如 `openai` → **API 密钥** → **保存** |
| Add another API endpoint | **Add model provider** → **Custom model API** | **添加模型提供商** → **自定义模型 API** |
| Change UI language | **Settings** → **General** → **Language** | **设置** → **通用设置** → **语言** |

On first launch, dismiss **Preview Notice → Continue** if shown. The **Get started → Add API Key** shortcut opens the official DeepSeek key form: **API key → Save and continue**. Choose **Configure later** to reach Settings and add another provider.

- [English model settings](<assets/setup/en-models-api-key.png>) · [English add-provider form](<assets/setup/en-add-provider.png>) · [English onboarding shortcut](<assets/setup/en-onboarding-api-key.png>)
- [中文模型设置](<assets/setup/zh-models-api-key.png>) · [中文添加提供商](<assets/setup/zh-add-provider.png>)

![Add a provider and enter a key — English UI](<assets/setup/en-add-provider.png>)

![添加提供商与填写密钥 — 中文界面](<assets/setup/zh-add-provider.png>)

After the user saves a key, choose a registered model for the main session, then open **Settings → Expert routing** / **设置 → 专家分工**. Configure role routes or inherit the main model, ensure required models are in the allowed pool, and save with **Save routing / 保存分工**. Templates select registered providers by family; unmatched roles remain inherited and show **Unmatched; keeping parent inheritance / 未匹配，保持继承**. See [configuration examples](<../config.example/README.md>) for current model IDs.

## 5. Verify the installation

1. **Homepage:** follow the launch URL and confirm the application renders, with HTTP 200 after authentication. HTTP 200 alone does not establish plugin loading.
2. **Fresh session:** create a new session in a workspace. Its agent preset should be **Tandem mode / Tandem 模式** and its work style should start in **Work mode / 工作模式**. Direct mode is the alternate work style within that preset.
3. **Experts:** open **Settings → Expert routing / 设置 → 专家分工** and check all nine roles: Executor · Light, Executor, Mentor, Reviewer, Consultant, Writer, Frontend, Media, Computer. Assign a registered model before testing delegation.
4. **Delegation:** after the user configures a working provider, ask the main agent to use `delegate` for a small read-only task, and confirm a child appears in the collaboration tree and returns a result. This makes an API request; use the user's configured provider and report authentication/quota failures separately from plugin failures.
5. **Lifecycle:** run Stop, check the recorded PID is gone and its actual port is closed, then Start again and confirm the homepage. Close the launch terminal once to check background survival on the target platform.

The locked `4bd0071` plugin artifacts passed Linux fresh-session **Tandem mode / Work mode**, plugin **Model selection**, and the English **Expert routing** page with all nine roles. **TODO(verify):** after the user configures an API key, verify a real model request and real provider delegation with `delegate`. Physical mouse double-clicks, automatic default-browser opening and manual Gatekeeper approval remain unverified.

For maintainers, [probe-installed.mjs](<../scripts/probe-installed.mjs>) checks the isolated 3190–3199 installation's homepage, plugin routes, nine role records and startup errors without calling a model. A real delegation is a separate check requiring a configured provider.

## 6. Stop, upgrade and uninstall

**Stop:** run `./stop.sh`, `Stop.command` or `Stop.bat` with the same `TANDEM_HOME`. Confirm the saved PID and port are no longer active before replacing files or removing directories.

**Upgrade:** stop first, back up the installation root to a private location (it includes credentials and conversations), obtain the new matching manifest/artifacts, then rerun the installer with `--replace` on POSIX or `-Replace` on Windows. For example, `./install.sh --replace --local-artifacts "/absolute/path/to/new-artifacts"`. Keep the same root and any explicit Core/data paths. Start and repeat the verification checklist. The installer retains transaction backups on failure and reports their location; inspect the error before retrying.

**Uninstall:** stop first; resolve and show the exact installation root to the user. After confirming that it is the intended Tandem root, delete only that root and the extracted launcher folder if no longer needed. If custom Core or data directories live outside it, handle those paths separately. Deleting `home/` removes saved keys and conversations; offer a private backup first. Global Node/pnpm and other DSH installations are separate.

## 7. Troubleshooting

| Symptom | Action |
|---|---|
| Port occupied | Start searches the allowed range. Set `TANDEM_PORT` and `TANDEM_PORT_MAX` to a free range; read the actual selected port from the state record. Keep unrelated services running. |
| macOS blocks `.command` | Follow [macOS first launch](<INSTALL-MACOS.md>): Control-click → Open or System Settings → Privacy & Security. After checking source and checksum, remove quarantine only from the extracted Tandem folder if needed. For a missing executable bit use `chmod +x *.command`. |
| Windows path/argument error | BAT installation, background lifecycle and the safe pnpm shim passed on Windows 11 / PS5.1 in `测试 安装 & % ! (括号)`. A literal double quote, CR/LF or NUL in installation paths or launch arguments is rejected. For BAT `%*` forwarding, quote values containing spaces: `-LocalArtifacts "C:\Tandem artifacts"`. Avoid a trailing backslash immediately before the closing quote (`"C:\a b\"`); use `"C:\a b\."` instead. See [Windows path handling](<VERIFY-PLATFORMS.md#windows-wmi-启动与特殊路径>). |
| First Start is slow or times out | Read `state/web.log`; the tested fresh-directory Windows first start took 21.8 seconds, within the default 120-second budget. Set `TANDEM_START_TIMEOUT=180` or a longer positive number of seconds and retry after checking cleanup. A Core process that exits early fails immediately and prints the log tail. |
| Download fails / proxy network | Check access to nodejs.org, npm and GitHub with the user's configured network/proxy. Preserve existing proxy environment; configure npm's proxy/registry through its supported settings when necessary. Do not disable TLS/checksums, switch artifact hashes, or print proxy URLs containing credentials. |
| Missing platform Core | A null manifest slot needs a matching platform build and validation. A Linux archive cannot be used as a Windows/macOS package. |
| API key saved but no model works | Check the provider/model IDs, key permissions and provider error. A saved form is not a successful model request. Let the user correct the key in Settings. |
| Plugin or expert page missing | Inspect `state/web.log` for `skipping profile bundle`, `did not activate`, `failed to import`, `disabling profile plugin row` or `ValidationError`. Check that all four plugin packages were installed. A maintainer can run the installed CLI's `plugin --profile web list` and `--profile web --dump-config` with that installation's portable Node on PATH and `DSH_HOME=<root>/home`; a config dump alone does not establish activation. |
| PID identity mismatch or old record | Start/Stop preserves `state/web.json` and stops with an error. Inspect only its PID, entry, instance marker and start time; compare to the OS process. On POSIX use `LC_ALL=C ps -ww -p <PID> -o lstart= -o command=`; on Windows inspect that PID with `Get-CimInstance Win32_Process`. Only after confirming this is the intended instance, terminate that exact PID (`kill -TERM <PID>` or `Stop-Process -Id <PID>`), check its port closed, back up the stale record and remove that record. Never delete it while an unidentified live process remains or kill by a broad name match. |

## 中文要点

- 先判断系统与架构，再检查 manifest 是否有该平台包；安装器从 GitHub `v0.1.0` Pre-release 下载（将在本次推送后创建），仅离线或本地构建时使用匹配的本地产物。
- 安装器自动下载便携 Node。Linux 约 1–2 分钟，Mac 约 2 分钟，Windows 首次可能约 10 分钟，具体取决于网络。
- `4bd0071`：Linux x64 全新特殊路径安装约 74–80 秒、启动约 3 秒；Windows 11 / PS5.1 经 BAT 在 `测试 安装 & % ! (括号)` 安装 91.8 秒、全新首启 21.8 秒，SSH 断连与关 cmd 保活、复用、停止、生命周期 pnpm 安全 shim 均通过；macOS 26.6.2 arm64 使用 Mac 原生 Core，特殊路径安装 58 秒、启动 1 秒，SSH 保活、复用、停止、身份保护通过。三平台包已锁定，Intel Mac 与 Linux arm64 待实机验证。自定义 `TANDEM_HOME` 后，安装、启停、升级始终使用同一值。
- 用户自己在「更多 → 设置 → 模型」输入密钥。添加其他提供商用「添加模型提供商 → 第三方模型提供商 → 提供商 → API 密钥 → 保存」。
- `TANDEM_NO_BROWSER=1` 首启和复用均在本机终端打印带认证的 URL，也可取 `<TANDEM_HOME>/state/web.json` 的 `url`。私下打开，不要分享或贴到共享日志。
- 最终锁定包已验证新会话 Tandem/工作模式、插件模型选择器、英文专家页九角色；真实模型请求与真实 provider 委派待用户配置 API key 后验证。真实鼠标双击、默认浏览器自动打开、Gatekeeper 人工批准尚未验证。
- 停止并确认 PID/端口退出后再升级或卸载；凭据文件不进入聊天、共享日志或截图。
