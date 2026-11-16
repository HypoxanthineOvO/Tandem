# dsh-better-sidebar 仓库规则（AGENTS）

> 本文只含**每次都要遵守的规则**。深度参考不放在这里：接入 API → [docs/external-plugin-guide.md](docs/external-plugin-guide.md)；宿主契约（原 §3.4 第 1–12 条）与历史线沿用至今的约束 → [docs/host-contracts.md](docs/host-contracts.md)；逐特性设计史与历次 DSH 适配记录 → [docs/plans/](docs/plans/)；用户可见变更 → [CHANGELOG.md](CHANGELOG.md)。

---

## 0. 分支模型

- 本仓库从上游 v0.28.0 起用全新历史，只保留一条主线（`main`）。改动直接提交到主线；需要长期分叉的实验另开分支。
- 上游的 `dev`/`main` 双分支模型、GitHub Release 触发 npm 发布和挂载冒烟 CI lane 都随上游仓库，不在本仓库里；本仓库没有配置 CI。
- 版本号规则见 [FORK.md](../../docs/sidebar/FORK.md)：Tandem 首版包版本统一为 0.1.0。

---

## 1. 仓库硬约束

- **禁止修改 DSH 源码**（官方 checkout `~/.dsh/source/current` 零写入）。
- **非文档改动走分支或 PR，合入前跑门禁**：外部贡献者走 `gh pr create` + review；维护者本地批量整合可以直接提交主线，但每批都要跑 `pnpm check`。
- **挂载只走 `cordis.patch.yml` + profile 机制**，插件作为独立包被 profile 引用，不反向侵入 DSH。
- **市场受管安装约束**：`dependencies` / `peerDependencies` / `optionalDependencies` 一律不得出现 `cordis`；`scripts` 不得含 `preinstall` / `install` / `postinstall` / `prepare`（`tests/market-manifest.spec.ts` 守护）。
- **缺能力时**用 DSH 现成只读/公开 API 或插件自有路由（后台任务已有宿主客户端 `ctx.jobs`，别再自建回放路由）；做不到先向用户说明取舍，不改 DSH。

---

## 2. 挂载冒烟（`pnpm test:mount`）

`pnpm build && pnpm pack` → `scripts/e2e-mount.sh` 把包装进一个全新 scratch profile、起真实 `dsh web`（keyless，`--port 0`）→ Playwright 断言。它钉住的几条：插件挂载且无 pageerror / console 错误；原生右侧栏 guide 里**宿主自己的终端条目必须恰好 1 条**（多于 1 条 = 插件又在遮蔽宿主）；`browser` 条目**显式断言缺席**（web profile 不该有）；文件树经 `files` 接管能打开 seed 文件并加载 editor chunk；`native-reload.e2e.ts` 触发**页面内条目替换**，断言替换前后都无 `native register … error`。

本地跑法：

```sh
pnpm build && pnpm pack && pnpm exec playwright install chromium && pnpm test:mount
```

- **钉版写精确版本号，绝不写 dist-tag**；默认与开发依赖同为 `@deepseek-ai/dsh@0.2.1-rc.1`。
- 该步骤需要 `NODE_OPTIONS=--max-old-space-size=4096`；**不要加 `--legacy-peer-deps`**（会跳掉 boot 必需的 peer，CLI 直接 `ERR_MODULE_NOT_FOUND`）。
- 本仓库没有 CI，这条 lane 只在本地跑；装了真实 DSH 的机器才可以跑它。

---

## 3. DSH 版本适配

- **当前基线 DSH 0.2.1-rc.1（v0.28.0 正式版起）**。13 条 `@deepseek-ai/dsh-*` peer 下限均为 `^0.2.1-rc.1` 浮动 caret 范围、**绝不钉精确版本**（只有 devDependencies 精确钉）；本包不声明 `package.json#engines.dsh`，因此走 peer 兼容性检查；宿主对声明了该字段的包优先且仅按它判定，不读 peer。`dsh.plugin.json#engines.dsh` 不参与这一规则。`tests/market-manifest.spec.ts` 钉住这条形状。
- **0.x caret 不跨 minor，但可跨 patch**：`^0.1.7-rc.1` 对 `0.2.0-rc.1` 判定为 false → 整行 `disabled`、插件静默不加载。**抬基线必须同批抬 peer 下限。**
- 支持线（用户侧）：DSH **0.2.1-rc.1+** 使用本包的 **0.1.0**。上游 npm 包里 0.2.0-rc.2 及更早宿主对应的旧版本号见上游 README 的历史说明，本 fork 不提供那些版本。按上游先例**不写运行时兼容层**。
- **抬基线动作清单**：① `pnpm peers check`，把失配的传递 peer 提升进 devDependencies；② 扫宿主包产物的**裸 import 差集**（`pnpm peers check` 看不到这类失败，0.1.7 线是 `zustand` / `immer`）；③ 对消费的宿主包做类型面 diff（重点 `ui-primitives` / `dsh-session` / `sidebar-right`），确认导出只增不减；④ 复查会话格式版本、`SUBAGENT_DESCRIPTOR_VERSION`、web profile 的 inject 列表；⑤ 同批同步 `scripts/e2e-common.sh`、**`scripts/install.sh` / `scripts/install.ps1`（随包发布、会直接给用户 npx 命令）** 与 README / 指南的版本行。
- **用户 profile 自己的 `overrides: '@deepseek-ai/dsh-*'` 要同批抬**，否则旧包遮蔽 bundle → 预检禁用 `config-editor` → `settings` 行永久 `pending`；先看宿主日志的 `disabling profile plugin row` 与 `pending (waiting for service: …)`。
- **沿用 alpha.5 的删除契约**：不再依赖 `@deepseek-ai/dsh-invariants`、`ctx.invariants` 或上游 `/invariant` 子路径，也不发布本插件的 invariant companion；HTTP/WS 准入统一调用 `ctx.connection.requestRejection(req)`，仅 `undefined` 放行，不恢复 `webRuntime` / 自建信任例外。
- 动设置面 / sidechat / 原生 tab 之前，先读 [docs/host-contracts.md](docs/host-contracts.md)（原 §3.4 的 1–12 条按原编号都在那里）。

---

## 4. 发版

本仓库没有发布 workflow。`pnpm pack:all` 会打出三个 tgz，`dsh plugin --profile web add <tgz>` 可直接安装。要发布到 npm，需要先在自己的 npm 账号下建立 `@hypo-dsh` 作用域并配置 Trusted Publishing 或 token，然后按版本号规则（`FORK.md`）逐个 `pnpm publish --access public`。

---

## 5. 开发规则

- **构建纯度门**：client bundle 禁止 value-import `@dsh-external/*` 或非白名单 `@deepseek-ai/*`（`tsdown.config.ts` 拦截）；`import type {}` 被擦除不触发；跨插件交互走 `ctx.betterSidebar`。
- **懒加载 chunk**：重依赖在 `lib/client-<name>.js`（`editor` / `mermaid` / `locale` / `terminal`），经 `/sidebar/bundle` 按需下发；**核心 bundle 禁止静态 import `src/client/chunks/*`**。真源是 `CHUNK_NAMES`（`src/bundle-route.ts`），另有 5 处镜像必须同步：`tsdown.config.ts`、`src/client/chunk-loader.ts`、`package.json.files`、`scripts/package-registry.mjs`、`tests/{bundle-route,chunk-artifact}.spec.ts`。
- **i18n**：词典在 `betterSidebar` 命名空间；**新增 zh key 必须同步 `src/client/locales-ja.ts`**（否则 ja 下回退 en）。渲染 `MarkdownText` 必须经 `markdownTextProps()`。
- **保存语义**：`fs.write` 在写盘**前**按磁盘现状还原文件格式（`fileFormatOf` 一趟 64 KiB sniff 给出 `{encoding, eol}`，落盘 `encodeText(restoreEol(...))`）；**客户端只发送 LF**，行尾由服务端还原；新文件 UTF-8 + LF，不推断项目级约定。改这条路径 `tests/{text-encoding,fs-write-route}.spec.ts` 必须跟着红。
- **皮肤契约**：视觉值只用 `--dsw-alias-*` / `--dsw-font-*` / `--ds-*` 令牌，零硬编码颜色，**插件没有任何豁免面**（含每个 tab glyph）。改样式同步[指南 §12](docs/external-plugin-guide.md) 与 `tests/theme.spec.ts`。
- **宿主 icon 默认 16px**：`Icon<Name>Regular` / `Medium` 默认 `size = 16`，想要 14px 必须显式传 `size={14}`（漏传是静默变大 2px，`typecheck` 拦不住）；导入面由 `tests/primitives-exports.spec.ts` 守护。
- **接入 API 即文档**：`src/client/service.ts` 与 `src/client/builtins/` 的行为变更必须同步 [docs/external-plugin-guide.md](docs/external-plugin-guide.md)。
- **文件/文件夹图标**：回退链是「具体 `names`/`exts` → catch-all（`exts: []`）→ 宿主 `FileTypeIcon`」；`exts: []` 会接管所有未命中行，只想补几个类型就用 `exts`/`names`。
- **git 状态轮询只有一条**（`src/client/ui/git-status.ts`，一次抓取 4 个进程）：基线 30 s、慢往返依次退档到停表；**空闲不 `notify`**；`poll: false` 的消费者永不持有定时器。**不要自建第二个轮询器**（细节见该文件头注释）。
- **稳态开销**：原生 tab 一律 `keepMounted`，挂载过的 body 永久存在（宿主无 LRU）。因此：轮询器 / socket / 观察者按可见性门控（隐藏即停表，重新可见立刻补刷一次，但**不停**事件驱动刷新）；「每会话 / 每资源」的东西全插件单例（引用计数或 leader），绝不按 body 复制；模块级 Map 一律有上限与淘汰（在用项与有在飞请求的键不淘汰）；新增周期调用 `cwdOf()` 前先估最坏成本。`tests/steady-state.spec.tsx` 与 perf lane 守护。

---

## 6. 去哪找什么

- **接入 API 全参考**：[docs/external-plugin-guide.md](docs/external-plugin-guide.md)（§0 承载面 / §4 Tab / §5 FileViewer / §7 服务 / §10 平台陷阱 / §12 皮肤契约 / §15 案例）。
- **宿主契约与沿用至今的适配约束**：[docs/host-contracts.md](docs/host-contracts.md)（编号与旧 §3.4 第 1–12 条一致）。
- **设计史 / 历次版本适配**：[docs/plans/](docs/plans/)；**用户可见变更**：[CHANGELOG.md](CHANGELOG.md)。
- **测试**：契约写在每个 spec 的**头注释**里——改哪个子系统就跑对应 spec（注册表 `service` / `builtins` / `market-manifest`；原生承载面 `native-surface` / `native-registration`；文件树 `fs-tree-*` / `file-tree-*` / `fs-watch`；编辑器与文件路由 `file-stream-route` / `fs-read-page` / `text-encoding` / `fs-write-route`；Git `git-status-poll` / `git-scm` / `git-graph*`）。
- **跨平台（ubuntu + windows 双 runner）三条硬规则**：测试不得依赖 `rg` / `fd` / `jq` 这类非普适二进制（缺了是收集阶段整文件失败）；fixture 文件名两平台都要合法（`* ? : " < > |` 在 Windows 非法，要验证元字符就用 `a[b]` 这种良构的，**不要**用未闭合的 `a[b`）；按「入参平台」推导路径的函数必须用同方言的 `node:path`（`posix` / `win32`），否则本地永远绿、runner 上永远红。
