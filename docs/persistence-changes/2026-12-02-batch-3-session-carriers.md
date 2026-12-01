---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-batch-3-session-carriers

English | [中文](2026-12-02-batch-3-session-carriers.zh.md)

## Summary

Moves route-lock, Session mode and question-batch declarations to their writers. User inputs can carry sender attribution. Model selections can record route intent and request identity.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-batch-3-session-carriers
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "b9832ff02c43d94fa769c9d92db63755ffaf2c9b2d60805c6f75fccdff0a07ad"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "345295b94af005772ba026c556df60bdbd529e7cd6b99506eac1a852de58f3af"
    decision: same-version
  - root: "event:model/selection"
    previous: "2026-09-11-initial"
    after: "a2ae7e5eed1c7f46b4990cb91e3fdc17de339dda9f89e0ffbcecdf4391977309"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "a0d2253b053a40c9cfde6fefbabbbe2ad5fe72b271f5787a785b608fb82f4314"
    decision: same-version
  - root: "event:subagent/activation-settlement"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "296295b3ff5acb06efefcbfc67d677a594850349f78d1ad29ac37f53a77da2f5"
    decision: same-version
  - root: "event:subagent/batch-delivery"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "87a08046852fb347c0367272be3f4faf2c43e92a2b9cf2716300c3e2ed4f3811"
    decision: same-version
  - root: "event:subagent/external-turn"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "1073e33a9541a3da9db91bfca75ee419dbc212bd4438417d883d7b766f5493ce"
    decision: same-version
  - root: "event:subagent/task-handoff-ready"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "c3269c1198dd9a2eca73c0c4f975d9c43d57cd8fa436dd996e77114ecdd70324"
    decision: same-version
  - root: "event:user-question/batch"
    previous: "2026-12-02-historical-v4-runtime"
    after: "2657b0e03ab3f73b33ec3d868aaccd6c1345207e388b703a682c405eeb9a56fc"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-02-batch-2-subagent-runtime"
    after: "e1afb1be13352ee366bd0e8f818dc3b61eedc8e11561ff38d0c0ad7d631cd838"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The V4 event names and required-on-read policy stay stable. The current reader accepts historical question batches and maps the historical standard mode to direct. Older V4 readers can consume the stored user text and routing fields directly. They may ignore optional attribution and selection-intent fields. A Session-mode notification is still complete user-role text when its source tag is unfamiliar.

<a id="verification"></a>
## Verification

Ran the live-acquisition and mode-continuity Host specs through the Cordis Loader. Both specs passed, covering question batches, cold restoration, continued delivery and mode policy.

<a id="dev-note"></a>
## Dev Note

None.
