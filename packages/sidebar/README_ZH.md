# @tandem-dsh/sidebar

Tandem 的侧边栏插件，fork 自 omdsh-dev Better Sidebar：文件树、编辑器、文件变动、任务和侧边对话都在这一栏里，每个会话互不干扰。它同时向其他插件提供 `ctx.betterSidebar` 服务，用来注册侧栏页面和文件预览器。

本包是 [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)（MIT）的 fork。上游 commit、版本对应和本 fork 的改动见 [FORK.md](https://github.com/HypoxanthineOvO/Tandem/blob/main/FORK.md)；上游 LICENSE 原文保留在本包内。

## 安装

```sh
dsh plugin --profile web add @tandem-dsh/sidebar
```

装完硬刷新浏览器。包内声明了 `dsh.bundle.patch`，profile 下次启动自动挂载，不需要手写挂载行。

## 版本要求

DSH **0.2.1-rc.1** 及以上；13 条 DSH peer 都是 `^0.2.1-rc.1`，目前在 0.2.1-rc.2 上实测。

可选：装了 `@tandem-dsh/sidebar-audio` 或 `@tandem-dsh/sidebar-video` 之后，音频和视频文件在侧栏播放器里打开。

## 功能

- **文件**：懒加载文件树、git 状态染色、目录实时刷新、搜索、上传、批量操作、按标签页下载。
- **编辑器**：可编辑的 CodeMirror，Markdown/Mermaid/沙箱 HTML 预览；重库按需懒加载。
- **Git**：Source Control 结构（Merge / Staged / Changes）加只读提交图。
- **任务**：子代理拓扑（树与关系图），带后台任务、退出码和实时输出。
- **侧边对话**：继承父会话上下文的侧线程，队列可见，可按线程选模型。
- **底部工作台**：可拖拽分栏的终端标签页，按会话持久化。

## 给自己的插件接入

源码树里的 `docs/external-plugin-guide.md` 说明 `ctx.betterSidebar` 的接入方式（注册 tab 类型或文件预览器）以及背后的宿主契约。

## 许可证

MIT。上游 © 2026 dsh-external；本 fork © 2026 Hypo-DSH Sidebar contributors。见 [LICENSE](LICENSE)。
