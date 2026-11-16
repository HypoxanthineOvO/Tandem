# 发布审核流程（docs/REVIEW.md）

任何仓库（含本总仓库）发布前，必须按顺序通过以下门禁。任何一道失败即停止发布，修复后从第一道重新开始。审核分两个阶段：**源码审核**（git 发布内容）与**最终包审核**（打包产物），先审后传，不做"先上传再 dry-run"。

## 门禁顺序

1. **源码审核通过** — `python3 tools/audit/audit.py <仓库目录>`（含 git 历史扫描，不要用 `--no-history`）。git 模式只扫 git 跟踪的文件及其全部历史（含 merge 提交 diff、仅存于分支/tag 的提交、历史中出现过的路径与大 blob）；被 .gitignore 忽略的构建产物不算"入库"。浅克隆、损坏的 .git、git 命令失败都会作为高严重度问题判失败，不会静默显示"审核通过"。
2. **构建通过** — 按该仓库 README 的构建命令执行，产出发布 tgz（不入 git）。
3. **最终包审核通过** — `python3 tools/audit/audit.py --package <组件>.tgz`：解开压缩包逐文件扫描（嵌套包递归），打印并记录包的 sha256。这一步发现的密钥/个人信息问题必须回到第 1 步修源码。
4. **单测通过** — 至少覆盖本次改动；发布批次涉及的全部包跑完整单测。
5. **干净 DSH 安装冒烟** — 在全新初始化的 `DSH_HOME`/profile 上用总仓库 `install.sh`（`--prefix` 指向新 Core 目录，`--local-artifacts` 指向最终包目录）安装；安装器本身会做真实加载验收（`dsh --profile <p> --dump-config` 组合结果必须包含每个包），冒烟再启动一次目标 profile 确认核心入口可用。
6. **Reviewer 审查** — 按下方清单审查通过后，才打 tag、上传 GitHub Releases，并用记录的 sha256 生成/更新 `manifest.lock.json`，最后用锁定清单和本地产物在全新临时目录执行 `bash scripts/smoke-local.sh` 验证真实安装与启停；当前根入口没有 dry-run。

## 审核工具用法

```bash
# 源码审核（git 仓库：跟踪文件 + 全部历史；非 git 目录：全部文件、不审历史）
python3 tools/audit/audit.py .

# 最终包审核（输出 sha256，供 manifest.lock.json 使用）
python3 tools/audit/audit.py --package artifacts/tandem-dsh-agent-teams-0.1.0.tgz

# 带白名单与安静模式
python3 tools/audit/audit.py . --allowlist audit.allowlist.json --quiet
```

输出中的命中内容是脱敏的（首尾少量字符 + sha256 指纹前 8 位），不会在审核日志里再次泄露完整密钥。

### 白名单

仓库根的 `audit.allowlist.json` 随仓库提交。每条必须写 `reason` 和具体 `rule`（禁止 `*`、省略、目录前缀、通配符）；可用 `line` 限定单行、`scope` 限定 tree/history。不合规的白名单会让工具直接报错退出。

### 敏感词清单与邮箱边界

- 个人域名、账号别名、节点名、本人邮箱等上下文敏感词从本地 `~/.config/hypo-dsh-oss/sensitive-terms.txt` 读取（默认整词匹配，格式见 `tools/audit/sensitive-terms.example.txt`）；**清单缺失或为空时审核默认判失败**，`--no-sensitive-terms` 可显式降级为警告（需在发布说明中记录理由）。
- 上游作者的合法署名邮箱（LICENSE/NOTICE/package.json author）不删除，用白名单按文件+行号精确豁免并注明"上游署名"。
- git 历史的作者/提交者邮箱是提交元数据，工具不扫；需要真正清除时用干净新历史发布。
- 审核工具从子目录调用时会自动发现所属 git 仓库，只扫该子目录相关的历史。

## Reviewer 审查清单

- [ ] 源码审核（含历史）与最终包审核均为通过；未使用 `--no-history`；无浅克隆/损坏仓库告警。
- [ ] 新增白名单条目理由成立、范围最小（精确文件+规则，最好带行号）；测试夹具使用明显虚构值。
- [ ] LICENSE 存在且非空（MIT，或与上游一致）；fork 仓库有非空 UPSTREAM.md / NOTICE.md，署名满足上游许可证要求。
- [ ] 无密钥、账号、个人路径、内部域名/IP/端口、本人邮箱进入工作区或历史；发布清单中的 SHA256 占位值已全部回填。
- [ ] 无 node_modules、dist、构建产物、日志、快照、超大文件入库；`.gitignore` 覆盖这些类别。
- [ ] 最终包的 sha256 已记录，与上传产物一致；`manifest.lock.json` 字段完整、URL 为 GitHub Releases 地址。
- [ ] 干净环境冒烟记录（profile、DSH 版本、通过项）附在发布说明中。
- [ ] README 与实际行为一致；install.sh 的版本检查、覆盖备份行为与文档描述一致。
- [ ] 包含上游代码改动的，已注明改动范围，并评估是否回馈上游。

## 发布产物顺序

源码审核 → 构建 → 最终包审核并记录 sha256 → 单测 → 冒烟 → Reviewer → tag → 上传 GitHub Releases → 生成/更新 `manifest.lock.json`（用记录的 sha256）→ 全新临时目录真实安装/启停冒烟验证 → 总仓库提交并打 tag。
