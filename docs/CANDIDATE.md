# v0.1.0 历史 Python 候选记录

本页保留旧 Python 安装器阶段的实现与测试记录，描述的入口/产物不代表当前根入口。当前根入口使用 manager 执行真实安装，不提供 dry-run 或可选 Workflow 安装；用法见 [清单说明](<MANIFEST.md#当前根入口真实安装>)，当前实测与锁定包见 [维护验证摘要](<maintainers/verification-notes.md#2026-11-16-release-verification>)。

总仓库候选使用 Tandem 命名，安装器支持 Core、插件和外部工作流技能的统一安装。五个最终本地产物的校验值已回填，整套真实安装和 Web 冒烟通过，详见 [本地冒烟记录](SMOKE-LOCAL.md)。当前交付为本地候选，GitHub 仓库、下载和视频地址保留为预期地址占位。

## 实现选择

- 主入口采用 clone 后 `./install.sh` 的一行命令，确保 Python 实现与清单来自同一仓库版本。
- 清单使用 `tandem-manifest/v1`，保留旧插件清单接口供现有回归测试使用。
- Core 安装参数采用发布说明中的 `pnpm install --frozen-lockfile` 和 `bin/dsh`，前置环境为 Node.js 24、pnpm 11.28.5、Linux x64 glibc。
- 下载使用 curl 或 wget；本地产物按文件名读取。dry-run 完全不写盘、不执行子进程，远程清单需先保存到本地。
- 发行版事务将 Core、profile 和本次选装涉及的 skills 备份保存在各目标同盘目录；失败时逐个恢复并聚合错误，保留诊断副本。
- 通过校验的插件 tgz 保留在 DSH_HOME 的 SHA256 内容寻址缓存，安装及锁文件使用持久路径。
- Hypo-Workflow 作为外部模块 clone，复制 `skills/*` 到 Core 用户技能目录；不修改它的仓库。
- 本批默认安装 AgentTeams、Sidebar、Sidebar Audio、Sidebar Video；清单共五个组件。
- README 中英文版嵌入头图、进入子线程和带回主线三张 PNG，视频使用 v0.1.0 Release 下载链接，视频文件不入 git。

## 自测

| 命令 | 结果 |
|---|---|
| `bash -n install.sh dev-setup.sh` | 通过 |
| `python3 scripts/test_install.py` | 15 项通过；包含真实双文件系统的回滚用例 |
| `python3 tools/audit/run_tests.py --skip-load` | 88 项通过 |
| `python3 scripts/install.py --local-artifacts <假包目录> --dry-run` | 旧 Python 接口的五组件预演通过；无安装写入 |
| `python3 tools/audit/audit.py .` | 源码和完整历史审核通过，0 项失败 |
| `git diff --check` | 通过 |

安装器测试涵盖合成 Core 与插件的安装和配置装载、安装失败回滚、加载失败回滚、SHA256、插件身份、Core 路径越界、重复 artifact、符号链接目标和清单校验值回填。旧审核工具与其测试均未改动。

## 本地交付

五组件本地产物、锁定清单及 [真实安装和 Web 冒烟](SMOKE-LOCAL.md) 记录共同构成候选。后续重打包时同步重算 SHA256，并重新检查对应安装路径。当前计划保留全部产物在本地，不创建远程仓库、不推送、不发布 Release。

## Round 1 修复

UMB-R1-P1-01、02、03 已补回归测试：prefix 与 DSH_HOME 跨盘的插件失败、验收失败、Workflow 技能恢复；一个目标恢复失败后继续处理其他目标；缓存中的 tgz 在安装器退出后重新安装；技能根符号链接和断链拒绝；未选装时不触碰技能目录。P2-03 随中英文 README 宣传素材嵌入解决；P2-01、02、04 留待后续审查轮。
