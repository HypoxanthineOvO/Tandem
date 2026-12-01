---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-02-batch-2-subagent-runtime

[English](2026-12-02-batch-2-subagent-runtime.md) | 中文

## 概述

将原生活动、批次结算、外部轮次和分支预览的事件声明移至各自的写入包，并记录委派、系统通知和任务交接的来源。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-batch-2-subagent-runtime
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-02-historical-v4-runtime"
    after: "1a30e4c93a265e34b605c425d12648f146f1ae1fc628d38edb88914f3b5c0d8b"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-02-historical-v4-runtime"
    after: "61071d61a78139ec7f5a95d05d72c08b320d6c709c89a1456a673575a65cdac1"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-02-historical-v4-runtime"
    after: "b6fb600e09312a9da6cd305d847c4462c91dd312ea20b8f76d7bb997368fc45c"
    decision: same-version
  - root: "event:subagent/activation"
    previous: "2026-12-02-historical-v4-runtime"
    after: "b3483faafaeaa7e3b2d971fd825c63c8702e649b4112d67404187a66db936e36"
    decision: same-version
  - root: "event:subagent/activation-settlement"
    previous: "2026-12-02-historical-v4-runtime"
    after: "91b84e4a2e647af4d79270525c665f67ac59419508c737c593f318d1585c269a"
    decision: same-version
  - root: "event:subagent/batch-delivery"
    previous: "2026-12-02-historical-v4-runtime"
    after: "3cb7d59f66bc41df2b0ea08c6c70e428ebfc593c8153a34134a32521ff774dad"
    decision: same-version
  - root: "event:subagent/external-turn"
    previous: "2026-12-02-historical-v4-runtime"
    after: "b2d647b879131308f2bcac706273a3f261339803945c908a918743170917d607"
    decision: same-version
  - root: "event:subagent/task-handoff-ready"
    previous: null
    after: "72b0f9873e449290f8b19c2b68df6762d2f57e8be2a7624e39c0eca0c5197775"
    decision: same-version
  - root: "event:subagent/task-handoff-received"
    previous: null
    after: "138bd9456fa077975321c152333531334c4f97b5e567b7c5cb97f6e32369b0a4"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-02-historical-v4-runtime"
    after: "ea07014bd89424c6a4ccf64db1a154205330787db6d614df51856e7ea582bd60"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

保留 V4 必需事件名称和既有负载判别字段，以及原生回执和批次确认使用的标识。任务交接读取历史可忽略记录，并写入必需的准备和回执事件。旧读取器会在写入前拒绝无法识别的新事件名称。JSONL 读取器验证事件名称，并保留已记录的消息块和来源字段，因此旧 V4 词表可以接纳这些事件。旧运行时缺少 Batch 2 的执行组件，无法执行这些续接和结算逻辑。已有的外部来源和结构化结果仍受无损 JSON 接纳规则约束。

<a id="verification"></a>
## 验证

历史 V4 JSONL、批次队列和外部续接套件共 3 个测试文件，51 项通过。

<a id="dev-note"></a>
## 开发备注

无。
