# Tandem Sidebar

Tandem 的侧边栏插件，fork 自 omdsh-dev Better Sidebar，附音频、视频预览插件。三个包在同一个仓库里，装在一起就是一套完整的右侧栏工作区：文件树、可编辑的代码与 Markdown 预览、Git、任务/子代理视图、侧边对话，音频和视频直接在侧栏里播放。

本仓库是 fork：Better Sidebar 来自 [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)，音频预览来自 [HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio](https://github.com/HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio)，视频预览来自 [zemul/dsh-video-preview](https://github.com/zemul/dsh-video-preview)。上游 commit、版本对应和本 fork 的改动都记在 [FORK.md](FORK.md)，三份 MIT 许可证的原始署名保留在各自的 `packages/*/LICENSE` 与原仓库版权声明里。

## 截图

![文件树，带 git 状态颜色](docs/screenshots/files-tree.png)

| | |
|---|---|
| ![Git 页：暂存/未暂存分组与提交信息](docs/screenshots/changes-tree.png) | ![文件右键菜单：在侧栏打开、用默认程序打开、打包下载](docs/screenshots/files-menu-openwith.png) |

## 三个包

| 包 | 作用 | 内容 |
|---|---|---|
| `@tandem-dsh/sidebar` | 右侧栏本体，同时向其他插件提供 `ctx.betterSidebar` 服务 | 文件树、编辑器（CodeMirror，可编辑）、Markdown/Mermaid/HTML 预览、Git（含只读提交图）、任务与子代理拓扑、侧边对话、底部工作台与终端 |
| `@tandem-dsh/sidebar-audio` | 音频预览器 | 波形播放器（点击/拖动定位、A-B 循环、倍速、声道切换）与实时频谱，自带 HTTP Range 媒体路由 |
| `@tandem-dsh/sidebar-video` | 视频预览器 | 侧栏内 `<video>` 播放，单条受控时间轴、拖动松手才定位、按文件版本复用缓存 |

音频和视频包都通过 `ctx.betterSidebar` 注册文件预览器，需要先装 `@tandem-dsh/sidebar`。

## 安装

DSH 的插件按 profile 安装，装完后**硬刷新浏览器**（Cmd/Ctrl+Shift+R）。

### 单独安装

```sh
# 从 npm（本仓库发布之后）
dsh plugin --profile web add @tandem-dsh/sidebar
dsh plugin --profile web add @tandem-dsh/sidebar-audio
dsh plugin --profile web add @tandem-dsh/sidebar-video

# 或从本仓库打出的 tgz（pack:all 把三个包打到 artifacts/）
pnpm install && pnpm build && pnpm pack:all
dsh plugin --profile web add ./artifacts/tandem-dsh-sidebar-0.1.0.tgz
```

包里声明了 `dsh.bundle.patch`（`cordis.patch.yml`），`dsh plugin add` 会把包登记进 profile 的 `dsh.profile.bundles`，下次启动自动挂载，不需要手写挂载行。

### 通过总仓库安装

总仓库 `Tandem` 是发行版：`install.sh`、版本清单（含下载地址与校验值）、配置模板和文档。朋友只需要用它，不必 clone 本仓库；`install.sh` 会按清单下载预构建包，逐条执行与上面相同的 `dsh plugin add`。

```sh
git clone https://github.com/HypoxanthineOvO/Tandem && cd Tandem
./install.sh
```

总仓库尚未发布时，先按上面的**单独安装**步骤使用。

## 与 DSH 版本的兼容关系

| 包 | 本仓库版本 | DSH 版本 | 说明 |
|---|---|---|---|
| `@tandem-dsh/sidebar` | 0.1.0 | 0.2.1-rc.1 及以上 | 13 条 DSH peer 都是 `^0.2.1-rc.1`；目前实测在 0.2.1-rc.2 |
| `@tandem-dsh/sidebar-audio` | 0.1.0 | >=0.2.1-rc.2 <0.3.0 | `dsh.engines.dsh` 为 `>=0.2.1-rc.2 <0.3.0`，含 prerelease |
| `@tandem-dsh/sidebar-video` | 0.1.0 | 与 Better Sidebar 同一条支持线 | 用到宿主的 `connection`、`workingDirectory`、`sessionQuery` 服务 |

DSH 0.2.0-rc.2 及更早版本装不了这组包：Better Sidebar 0.28 线把 DSH peer 下限前移到了 0.2.1-rc.1。

## 从源码构建

需要 Node 20+ 和 pnpm 11。

```sh
pnpm install
pnpm build          # sidebar 的 lib/ 与音频包的 lib/；视频包是手写产物，没有构建步骤
pnpm typecheck
pnpm test           # 三个包的单测；不含需要真实宿主/Chromium 的 e2e
pnpm pack:all       # 生成三个 tgz
```

仓库结构：

```
packages/sidebar/          Better Sidebar（host 半 + 浏览器半 + 懒加载 chunk）
packages/sidebar-audio/    音频预览（host 路由 + 浏览器播放器）
packages/sidebar-video/    视频预览（host 路由 + 单文件浏览器 bundle）
```

`packages/sidebar` 下面的 `docs/external-plugin-guide.md` 说明如何用 `ctx.betterSidebar` 注册自己的侧栏页面和文件预览器；`docs/plans/` 是上游逐特性的设计记录。

## 已知限制

- 视频预览的 `test/video-switch.py` 需要本机有 React UMD 构建、Chromium 与 ffmpeg，路径通过 `HYPO_VIDEO_E2E_REACT_DIR`、`HYPO_VIDEO_E2E_CHROMIUM` 指定，不随仓库提供。
- Better Sidebar 的挂载冒烟（`pnpm test:mount`）要装一份真实 DSH 并跑 Chromium，本仓库的 CI 没有配置这条 lane。
- 任务树与原生协作树优先读 `agentTeams.runtime.read`，首版回落 `vsp-providers.routeVisibility`。协作面板可选读 AgentTeams 的 `hypoCollaboration` 服务，无服务走原生树；RPC 都缺失时清旧实际值并显示“不可用”。分配/配置与实际模型分列；显示名取回执 metadata，缺失保留精确 id；不显示余额或“额度充足”。
- Git 2.43 下 checkout 守卫测试仍失败，旧 Git 不支持 `git checkout --end-of-options`；未改逻辑或压制断言。第三语言缺少的 23 个 runtime 键已补为现有英文 fallback，词典测试通过，但仍待翻译。详见 [KNOWN-ISSUES.md](KNOWN-ISSUES.md)。
