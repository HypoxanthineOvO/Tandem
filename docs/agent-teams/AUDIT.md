# 0.1.0 历史组件审核记录

以下是 AgentTeams 独立组件阶段的历史记录，非当前整合仓库的最终包/审计结论。当前版本见 [维护验证摘要](<../maintainers/verification-notes.md#2026-11-16-release-verification>)。当时源码（含 git 历史）与 tgz 均通过审核，结果为 **0 项发现、0 项失败、0 项豁免**，白名单为空。下列等价命令从 Tandem 仓库根目录运行：

```sh
python3 tools/audit/audit.py .
python3 tools/audit/audit.py --package artifacts/tandem-dsh-agent-teams-0.1.0.tgz
```

两条命令退出码均为 0。未使用 `--no-history` 或敏感词降级选项。

```text
共 0 项发现：0 项失败，0 项已豁免（白名单）。
审核通过。
```

最终包 SHA256：`f65a8f0668048212ff239381cac57bb3fa5dd77a597a7ec904f36e8e2d912023`。

完整运行结果见 [RELEASE](<RELEASE.md>)；第三方来源及许可证见 [NOTICE](<NOTICE.md>)。本地原始日志保存在忽略的 `artifacts/` 目录，运行包不包含这些日志、依赖目录或测试夹具。
