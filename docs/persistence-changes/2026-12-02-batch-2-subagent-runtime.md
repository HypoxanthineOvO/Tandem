---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-batch-2-subagent-runtime

English | [中文](2026-12-02-batch-2-subagent-runtime.zh.md)

## Summary

Moves native activation, batch settlement, external turns, and branch previews to their producing packages. Adds durable attribution for delegation, system notices, and task handoffs.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The V4 required event names and their existing payload discriminants remain readable. Native receipts and batch acknowledgements keep their existing identities. Task handoff reads the historical ignorable records and writes required ready and receipt events. Older readers refuse those new event names before mutation. The JSONL reader validates the event names and retains recorded message blocks and source fields, so the earlier V4 vocabulary admits these events. An earlier runtime lacks Batch 2's owners and cannot execute its continuation or settlement logic. Existing external attribution and structured result values stay lossless JSON at admission.

<a id="verification"></a>
## Verification

The historical V4 JSONL, batch queue, and external continuation suites passed 51 tests across three files.

<a id="dev-note"></a>
## Dev Note

None.
