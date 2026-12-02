# Hypo DSH 音频预览

Better Sidebar 右侧音频播放器，保留上游的波形、频谱、倍速、声道及 A-B 循环。

工作区版本 `dsh-hypo-audio-preview@0.1.1-hypo.5` 对接 Tandem Core 0.2.3-alpha.3。构建本包前先构建 Better Sidebar，以便解析它的声明文件。来源和 MIT 版权见 [UPSTREAM.md](UPSTREAM.md)、[LICENSE](LICENSE)。完整原功能说明见 README.upstream.md。

## 使用

安装本地打包 tgz，并加载包内 cordis.patch.yml；点击侧栏或聊天中的音频文件链接即可打开。支持 MP3、WAV、OGG、FLAC、M4A 等；实际播放取决于浏览器编码支持，失败会提示，始终提供下载入口。

播放通过 HTML audio 流式加载，支持 Range、HEAD、If-Range。波形分析仅自动处理不超过 5 分钟且压缩文件不超过 32 MiB 的音频；超出后仍可流式播放，避免长音频解码阻塞页面。浏览器修正时长时保留进行中的波形下载，换文件或关闭播放器时取消。频道数或特殊编码仍可能占用较多浏览器内存。

## 当前安全范围

每个 HTTP 请求先通过原生 connection.requestRejection 登录校验。必须提供存在的会话，使用原生 workingDirectory 的实时 cwd，冷会话使用与持久日志修订号匹配的投影检查点，或通过 sessionQuery 观察当前目录并释放租约。客户端请求只提供会话 ID 与文件路径。经过 ctx.fs.resolve/stat/contains 后，真实文件和已打开文件描述符仍须在会话真实工作区内。拒绝越界路径、符号链接逃逸及非音频文件。

为保守适配，音频范围比原生图片预览更严格：只提供当前会话工作区内文件，工作区外音频请移入当前工作区。需本地文件系统，其他 fs 后端不保证支持。媒体响应 private/no-store，无路径错误回显。大文件不整包读入服务器内存；断开响应或请求中止会销毁文件流。

## 验证

`pnpm test`、`pnpm run typecheck`、`pnpm run build`。HTTP 专项覆盖匿名认证、失效会话、客户端 cwd 绕过、绝对路径/符号链接越界、Range、HEAD、If-Range、下载和错误脱敏。上游播放器算法、组件和注册测试一并运行。
