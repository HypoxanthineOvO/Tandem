# DSH 工作区文件链接

让聊天回复中独立的反引号文件路径可点击，打开当前会话的右侧预览。保留 DSH 原生 Markdown 链接、交付文件、外部网页和媒体插件行为。

## 支持形式

- 原生标准链接：`[成片](outputs/final.mp4)`、`[音频](audio/voice.wav)`，不需要 `./`。
- 独立行内代码：`outputs/final.mp4`、`images/中文 图片.png`、`reports/100%.md`、`README.md`、`Makefile` 等常见无后缀文件名。
- 独立行内代码行号：`src/main.py:42`、`src/main.py:42:5`、`src/main.py#L42-L46`。列号暂只定位到行。
- 行内代码按字面路径读取：直接写中文和空格，`%` 原样保留（`%20` 不代表空格），生成资源地址时只编码一次。需要写 URI 编码路径（例如文件名本身包含 `#` 或 `?`）时，请使用标准 Markdown 链接。
- 相对路径只使用该条消息所属会话的工作区。绝对路径仍携带同一个会话范围，复用原生文件授权。

点击调用 DSH 的 `sidebarRight.openResourceIn(sessionId, ...)`，音视频由已安装的预览插件处理，代码和图片由原生面板处理。本插件没有新增文件读取路由，不执行命令。

## 边界

- 不扫描普通文字或代码块；不把 shell 命令中的局部路径变成按钮。
- 不猜测任意无后缀文件名，不展开通配符、环境变量或 `~/`。
- HTTP(S)、mailto、页内锚点交给原生处理。
- 这里识别的是明确的文件路径拼写；文件存在性由点击后的原生预览检查，找不到时显示原生错误，不跨项目寻找同名文件。
- 原生已登记的交付/产出文件具有优先级，其解析错误不会被本插件吞掉。
- 对标准 Markdown 链接，行号采用原生 `#L42` 语法；`:42` 是新增行内代码识别支持的形式。

## 安装和升级

暂存版本面向 Tandem `0.2.3-alpha.3`。聊天端需要在原生产出链接之后调用 `chatPathMentions` 回退服务，行内代码路径才会可点击。`patches/ui-chat-path-mentions.patch` 记录了 DSH 0.2.1-rc.2 的接入方式。Tandem 已调整关闭回合的 Markdown 渲染，接入时需要保留原生 `chatFileMentions` 的优先级。

开发：`npm test`、`npm run typecheck`、`npm run build`、`npm pack`。本目录 node_modules 当前复用相邻开发环境；分发 tarball 不包含此链接。
