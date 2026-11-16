# macOS 首次打开

下载并解压后，先核对发布来源和 SHA256，再双击 `Install.command`；安装完成后使用 `Start.command`，停止服务使用 `Stop.command`。入口会下载并校验便携 Node，不需要预装 Node、pnpm 或开发工具。

如果 macOS 提示无法验证开发者或阻止打开，可先尝试按住 Control 点按入口（或右键）→「打开」。如果当前系统没有此选项，先尝试打开一次，再到「系统设置 → 隐私与安全性」查找该入口对应的「仍要打开」，按系统提示确认。不同 macOS 版本的选项可能不同。

确认来源可信、校验无误后，也可以仅移除本次解压目录的隔离标记，再打开入口：

```bash
xattr -dr com.apple.quarantine "/完整路径/Tandem"
open "/完整路径/Tandem/Install.command"
```

路径包含空格或中文时保留引号。不要对下载目录、主目录或系统目录执行上述递归命令，也不要全局关闭 Gatekeeper。

若希望从终端安装，可在解压目录执行 `bash Install.command`；macOS 26.6.2 arm64 的实机测试中，终端调用不受入口 quarantine 标记阻止，双击路径在清除标记后可执行。此结论只涉及入口执行，不代表源码签名或公证。Intel Mac 待真机验证；安全弹窗的目视检查和交互批准尚未验证。平台结论和复测范围见 [VERIFY-PLATFORMS.md](VERIFY-PLATFORMS.md)。
