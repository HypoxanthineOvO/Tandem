# Maintenance verification notes

## 2026-11-16 release verification

实测输入：Tandem `4bd00711ea28c9facf3b013915a8ed0ce10cb483`，Core `796c801028b32747cf14505c9fe7a348a31ffdbc`。2026-11-15 至 2026-11-16 的原始实机报告保留在维护者工作区，不随仓库发布；本节记录日期、提交和关键结果，不依赖仓库外链接。

| 平台 | 最终实测摘要 |
|---|---|
| Linux x64 | 全新目录、PATH 无 Node/pnpm、中文空格及 `& % ! ( )` 路径安装约 74–80 秒、启动约 3 秒；首页 200；新会话默认 Tandem / Work mode、插件 Model selection、英文 Expert routing 九角色通过，英文专家页中文字符数为 0 |
| Windows 11 x64 / PS5.1 / GBK | `4bd0071` 经 BAT 在 `测试 安装 & % ! (括号)` 安装 91.7816 秒、全新首启 21.7876 秒；SSH 断连及关闭独立 cmd 后仍存活、HTTP 200、重复 Start 复用、Stop 清 PID/端口通过；生命周期 fixture 内裸 pnpm=11.28.5、首项为安装器安全 shim |
| macOS 26.6.2 arm64 | Mac 原生 Core，`4bd0071` 在 `测试 安装 & % ! (括号)` 安装 58 秒、启动 1 秒；SSH 断连保活、HTTP 200、重复 Start 复用、停止通过；坏身份 Stop 返回 1 且保留记录，恢复记录后正常停止。首次下载 TLS35 原样重试成功，未放宽 TLS/SHA 校验 |
| macOS x64、Linux arm64 | 待实机验证，清单平台槽位保持 null |

四插件实测 SHA256 以 [manifest](<../../manifest.lock.json>) 为准：AgentTeams `b672090d…cb22`、Sidebar `17cd1998…8599`、Audio `f40f3eab…580b`、Video `de2d36c4…65b9`。Core 为 Linux `c4bc8a10…e39a`、Windows `86137f06…5410`、Mac arm64 `90e9d0f4…a1e6`。Windows 来自 Linux 交叉打包、已有 Windows 两轮实测；包内 `candidateValidation.windowsTested=false` 和旧候选 notice 原样保留，表示组包时状态，未因后续验收重写归档。

2026-11-16 在本仓库 `4bd0071` 执行 `pnpm typecheck`、`pnpm build` 和 `pnpm run pack:all` 均退出 0。AgentTeams、Audio、Video 重打包与实测包逐字节一致；Sidebar 的 package.json 和归档内源码一致，差异仅为五个 client bundle 的 CSS Modules 哈希/导出顺序与 install.ps1 的 CRLF/LF。CSS 构建器以绝对路径作为哈希输入；对 CSS 类名和导出顺序、换行归一化后，六个差异文件内容一致。清单与 ignored artifacts 使用实测包；原有不同包及本次不同的 Sidebar 重打包均移入 superseded 目录保存。

### 本仓库最终门禁

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `pnpm typecheck` | 0 | 工作区类型检查通过 |
| `pnpm build` | 0 | 工作区构建通过 |
| `pnpm --filter '@tandem-dsh/agent-teams*' test` | 0 | 189 pass，16 TODO（共 205）；TODO 为现有运行时集成占位 |
| `pnpm --filter '@tandem-dsh/sidebar' test` | 1 | 2734 pass、63 skipped、1 已知失败：Git 2.43.0 的 checkout 不支持该用例中的 `--end-of-options`，报 pathspec；用户接受此唯一已知例外 |
| `pnpm --filter '@tandem-dsh/sidebar-audio' test` | 0 | 166 pass |
| `pnpm --filter '@tandem-dsh/sidebar-video' test` | 0 | 24 pass |
| `node --test scripts/*.test.mjs` | 0 | 44 pass |
| `python3 -m unittest discover -s scripts -p 'test_*.py'` | 0 | 15 pass |

更新后的清单与本地 artifacts 通过 `bash scripts/smoke-local.sh`（退出 0）：全新 `/tmp` 根，PATH 剥离 Node/pnpm，`TANDEM_HOME` 含中文、空格和 `& % ! ( )`，端口 3190；Core 与四插件 SHA256 均通过，安装→启动→认证首页 200→停止完成。探针显示 expertRoles=9、advertisedClientPlugins=4、activationErrors=0；嵌套 pnpm prepare/install 通过；PID 1443553 消失、3190 关闭，脚本核对绝对路径后清理了本次临时安装。

本节实测使用匹配的本地产物（`--local-artifacts` / `-LocalArtifacts`）。`v0.1.0` Pre-release 将在本次推送后创建，发布后清单 URL 生效；本地产物参数仅用于离线或本地构建。未验证：真实模型请求、真实 `delegate` 派发（需用户 API key）、真实鼠标双击、默认浏览器自动打开、Gatekeeper 人工批准。macOS 首次打开见 [INSTALL-MACOS](<../INSTALL-MACOS.md>)。

## Media source

The README uses the v3 **Work in tandem.** set in [docs/assets](<../assets/README.md>). Repository copies preserve the supplied final bytes. Render sources, audio stems, checks and intermediate frames are retained privately by the maintainer.

## Binary audit notes

PNG chunk inspection shows the v3 hero contains only IHDR, IDAT and IEND chunks, with no text/EXIF metadata. Its two six-character email-shaped scanner matches are inside compressed IDAT payloads at offsets 1,071,391 and 1,224,339 (fingerprints `2d57ac6b`, `8dffd511`). The short video's match is inside `mdat` at offset 2,209,590 (`6b940bcd`). Both MP4s contain only standard container, encoder, language and handler tags. The hero's visible text contains no email address. Exact-file audit exceptions cover these compressed-byte matches and retain the final media unchanged.

## Promotional copy execution

The AGY CLI call completed on its first attempt (exit 0, 59.81 seconds). The [raw response](<../promo-drafts/attempt-1.stdout.md>) remains unchanged and contains three versions each of Chinese/English README openings and Chinese/English X posts.

- [Prompt](<../promo-drafts/prompt.md>): product facts, role names, collaboration benefits, v3 slogan and expression rules.
- [Exact command](<../promo-drafts/command.sh>): `agy --model gemini-4-argon-medium --sandbox -p "<prompt>"`.
- [Attempt record](<../promo-drafts/attempts.json>): return code and elapsed time.
- [Raw stderr](<../promo-drafts/attempt-1.stderr.txt>): empty.

The command ran in a new temporary working directory with a text-only instruction. It did not overwrite a README. The CLI argument records the requested model; the output has no separate actual-model receipt.

The v3 positioning source is retained by the maintainer; repository-facing copy candidates are in [docs/promo-drafts](<../promo-drafts/README.md>). A naming search also found unrelated projects [frumu-ai/tandem](https://github.com/frumu-ai/tandem) and [hydro13/tandem-browser](https://github.com/hydro13/tandem-browser); README introductions identify this project as the DeepSeek Harness agent-team extension and link to its repository.

## Configuration example updates

配置示例的模型依据见[目录说明](<../../config.example/README.md#模型目录依据>)。示例将旧的 `deepseek-chat` / `deepseek-reasoner` 换为官方默认目录 ID，将 `gpt-5`、`claude-sonnet-4-5`、`gemini-2.5-pro` 换为较新目录条目；后三者仍在依赖目录中。当前 Google 内置目录没有 `gemini-4-argon-medium`，示例使用实际存在的 `gemini-3.1-pro-preview`；宣传草稿使用的 AGY CLI 属于独立路线。
