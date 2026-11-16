# 来源与本 fork 的改动

本仓库把三个上游 MIT 项目整理成一个 pnpm workspace。每个上游的 LICENSE 原文和版权署名分别保留在 `packages/*/LICENSE`；本仓库根目录的 `LICENSE` 汇总了三份署名。`package.json` 的 `repository` 指向本仓库，原作者信息保留在各自包的 `author`、`homepage` 字段和下面的表格里。

## 上游

| 本仓库包 | 上游项目 | 基线 commit | 上游版本 | 上游许可证 |
|---|---|---|---|---|
| `@tandem-dsh/sidebar` | [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) | `83faf70940160e5cd4c5332f5400aa8f4dbbb6d6`（release: merge dev for v0.28.0） | v0.28.0 | MIT, © 2026 dsh-external |
| `@tandem-dsh/sidebar-audio` | [HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio](https://github.com/HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio) | `9e59a980a6da85b92697412b8c239bdf5d6bbf66` | 0.1.1 | MIT, © 2026 huanlinoto |
| `@tandem-dsh/sidebar-video` | [zemul/dsh-video-preview](https://github.com/zemul/dsh-video-preview) | `3e51dc73fe4de33e65475fd457bc2608f5dce3bd` | 0.1.4 | MIT, © 2026 zemul |

Tandem 首版三个包统一为 0.1.0；上游基线与原版权不变。音视频固定 commit 的原 LICENSE 已经通过 GitHub API 对照：音频为 MIT © 2026 huanlinoto；视频原文为 MIT © 2026（无姓名），作者 zemul 由原 package author 与仓库署名保留。

## Better Sidebar 的改动

相对上游 v0.28.0，本 fork 在以下方面有改动：

- **任务与子代理视图**：任务页以协作树为默认视图，保留关系图切换；节点卡展示真实模型与来源、进展、用量和回退记录，父节点区分“本轮结束”和“下游仍在执行”。
- **协作快照**：新增 `src/client/collab/collab-snapshot.ts` 契约；装了协作插件（`dsh-hypo-collaboration`）时自动切换为插件数据源，没装则读宿主原生状态。
- **提问与决策**：顶部巡检行与“等你决定 N”决策队列，支持一次调用多题、多选与自定义答案，逐题暂存后一次提交。
- **子代理对话落点**：协作面板的“进入对话”把子代理对话开在右栏的子代理对话标签里，同一子代理去重；右栏承载不了时回退到主区域。
- **文件操作**：文件标签页工具栏和右键菜单提供下载；文件面板的路径栏接受任意路径（含 `~`），提供上一级、回到项目和最近五个目录；标签页右键可在文件树中定位项目外文件。
- **文案与布局细节**：协作节点摘要按一行纯文本显示；关系图在 720px 断点改为纵向分支卡；移动端改用全宽抽屉。
- **显示名映射**：任务卡采用回执安全 metadata 的显示名和账号标签，没有 metadata 时显示精确 id；不推断版本或账号。

上游 v0.28.0 之前的历史与每个特性的设计记录都原样保留（`CHANGELOG.md`、`docs/plans/`）。`docs/plans/` 是上游按日期记录的设计史，里面的包名与安装命令保持当时的写法（`dsh-better-sidebar`），不按现在的包名改写；其中的本机路径和第三方邮箱已替换为占位符。

## 音频预览的改动

- 播放改为按会话权限流式转发：每个 HTTP 请求先过宿主 `connection.requestRejection`，路径经 `fs.resolve/stat/contains` 校验，只提供当前会话工作区内的本地音频文件。
- 支持 Range / HEAD / If-Range、断点续播与媒体响应 `private/no-store`。
- 跟随原生会话的当前工作目录（live 读 `workingDirectory`，cold 走 `sessionQuery` 并释放租约）。
- 下载入口移到文件标题栏；异步定位期间关闭已断开的文件句柄；声明原生目录服务以通过真实宿主校验。

## 视频预览的改动

- 以原生认证和会话目录隔离流式播放：`connection.requestRejection` 准入，会话工作目录作为路径基准，符号链接逃逸拒绝。
- 版本化媒体缓存：客户端先取元数据并把媒体 URL 钉到强 ETag，只有匹配版本的 GET 使用 `private max-age=3600` 并带 `Vary: Cookie, Origin, Sec-Fetch-Site` 与 `Cross-Origin-Resource-Policy: same-origin`。
- 单条受控时间轴：拖动只预览目标时间、松手提交一次 seek；按住方向键在松键时提交。切换文件时恢复播放源并修正 HEAD 行为。
- 本地回归脚本 `test/video-switch.py` 的机器相关路径改为环境变量。

## 包名与内部标识符

包名统一为 `@tandem-dsh/*`，插件注册名（`cordis.patch.yml` 的 `name`、`export const name`、客户端 bundle id）与包名一致。插件注册名和客户端 bundle id 由 DSH 的 client-modules 按包名索引，必须等于 `package.json` 的 `name`。

内部标识符沿用上游前缀，没有跟着改：tab id、偏好命名空间与 localStorage 键、会话事件来源 `plugin:dsh-better-sidebar`、`data-dsh-better-sidebar` DOM 属性、CSS 选择器和日志前缀。这些是用户数据键与样式钩子，改名会让已有偏好在升级后失效，也会动到大量测试断言。第三方插件通过 `ctx.betterSidebar` 服务（而不是包名）接入，不受影响。

第三方插件目录（侧栏设置里的“添加插件”弹窗）里，原先推荐安装上游 `dsh-better-sidebar`、`dsh-video-preview` 和 `@huanlin/...-audio` 的条目改为本仓库的三个包；其余条目是上游收录的第三方插件，保持原样。

## 测试改动

为了适配新的包名与工作区布局，测试里有以下改动，均不改变被测行为：

- `tests/plugin-shape.spec.ts`：插件注册名改为与 `package.json` 的 `name` 比较，不再硬编码字符串。
- `tests/smoke.spec.ts`、`tests/git-suggest-route.spec.ts`：假 Loader 行的 `options.name` 改为新包名——设置表单按包名找自己的行，沿用旧名会让设置路由全部落空。
- `tests/market-manifest.spec.ts`、`tests/plugin-meta.spec.ts`：`pnpm pack` 给带作用域的包产出 `scope-name-<version>.tgz`，用例按这个规则推导文件名。
- `tests/plugin-list.spec.ts`：推荐的音频预览包 id 改为 `@tandem-dsh/sidebar-audio`。
- `tests/dsh-baseline.spec.ts`：上游把 CI 的钉版也写进契约，本仓库没有 CI，删掉这部分断言，installer / e2e 的基线断言保留。
- `tests/smoke.spec.ts` 的两条 `session.cwd` 回退用例：插件把会话目录交给 active-worktree 解析，包在仓库子目录时答案是该仓库的 worktree 根，用例按这个口径断言；另一条 repo-relative 读取用例的路径改为按仓库根推导，不再假设包目录就是仓库根。

`pnpm test` 里仍有两条依赖环境的用例失败，见根目录 README 的「已知限制」。

## 清理内容

- 删除本机路径、内部部署版本号、个人工作截图与内部工具目录（`.agents/`、`artifacts/`、`test-results/`、`playwright-report/`、`*.tgz`、`node_modules/`、构建产物 `lib/`）。
- `CHANGELOG.md` / `CHANGELOG_EN.md` 只保留上游发布历史，本 fork 的改动集中记在本文件。
- 上游 GitHub Actions 工作流产自上游发版流程（npm Trusted Publishing、`omdsh-dev` 组织、真实 DSH 挂载 lane），本 fork 未配套这些凭据与机器，因此未随仓库保留；视频包保留了上游那份与组织无关的 `publish.yml`。
- 视频回归脚本里的本机绝对路径改为 `HYPO_VIDEO_E2E_REACT_DIR`、`HYPO_VIDEO_E2E_CHROMIUM` 两个环境变量。

## Tandem 0.1.0

集成工作树版本 `0.28.1-hypo.14`（以未提交内容为准），逐文件 SHA-256 冻结在 `artifacts/integrated-source-sha256.json`。当前 src 功能已承接；保留已有脱敏、包名、构建虚拟路径与测试适配。两条 runtime 路径在 Sidebar 边界统一归一，优先 AgentTeams RPC 并保留首版旧 RPC；协作 client service 继续用 `hypoCollaboration`。不消费 quota 字段。
