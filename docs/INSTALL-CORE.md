# 安装 Tandem Core 0.1.0

预构建包面向 Linux x64（glibc），包含已构建的 `lib/`、Web 资源、工作区清单和锁文件。需要 **Node.js 24、pnpm 11.28.5**；首次安装依赖需要网络，原生依赖可能需要 C/C++ 工具链。其他平台从 [Core 仓库](https://github.com/HypoxanthineOvO/Tandem-Core) 源码构建。

## 安装器参数

| 字段 | 值 |
|---|---|
| artifact | `tandem-core-0.1.0.tar.gz` |
| root | `tandem-core-0.1.0` |
| install | `[["pnpm", "install", "--frozen-lockfile"]]` |
| cli | `["{prefix}/bin/dsh"]` |

安装器校验包后解压到 `--prefix`，在该目录执行 `pnpm install --frozen-lockfile`。保留的上游工作区通过开发依赖链接解析 Cordis 等运行时共享 peer；`--prod` 安装缺少这些链接，无法启动，因此使用完整锁定安装。预构建包无需重新构建，也不在包内运行构建脚本。

`bin/dsh` 调用 `node apps/cli/lib/bin.js`。安装器使用这个入口安装插件并运行 `--dump-config`。要在终端直接使用 `dsh`，把安装目录的 `bin` 加入 PATH：

```bash
export PATH="$HOME/.local/share/tandem/bin:$PATH"
DSH_HOME="$HOME/.dsh" dsh web --no-open
```

默认监听保持在 loopback；配置远程访问的鉴权后再调整监听地址。配置自己的 provider 与 API key 可在应用中完成，仅启动 Web 界面不需要模型请求。

## 校验与发布

[manifest.lock.json](../manifest.lock.json) 与 [manifest.example.json](../manifest.example.json) 已回填 Core 布局、安装命令和当前包 SHA256。AgentTeams、Sidebar 及音视频包默认安装，五个本地产物的校验值均已回填。当前为本地候选，清单下载地址保留预期 GitHub 地址作为占位。

最终包重新打包后，先跑包审核，再执行 `python3 scripts/update-manifest ./artifacts` 回填实际校验值。完整产物集齐后，在新 `DSH_HOME`、新 prefix 上安装，检查插件装载并启动 Web。

## 数据与技能

默认 Core 安装目录为 `~/.local/share/tandem`，默认数据目录为 `~/.dsh`；两者必须互不包含。插件安装到 `DSH_HOME/profiles/<profile>`，插件包持久缓存到 `DSH_HOME/cache/tandem/artifacts/<sha256>/<artifact>`。

`--with-hypo-workflow` clone 外部 Hypo-Workflow 仓库，将其 `skills/*/SKILL.md` 所在目录复制到 `DSH_HOME/skills`，已有同名技能时停止并回滚。Core 的 `packages/skill/skill-filesystem/src/index.ts` 中 `roots()` 将 `join(this.dshHome, 'skills')` 注册为用户技能根目录。
