---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-historical-v4-runtime

English | [中文](2026-12-02-historical-v4-runtime.zh.md)

## Summary

Registers the historical V4 task, retry, maintenance, continuity, route-policy, session-mode, and question records. The format header remains V4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-historical-v4-runtime
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-todo-reminder-source"
    after: "560a088c50c8a53e5b76346098afda93ed19b5564d2cc7d97522cf25809488c7"
    decision: same-version
  - root: "event:continuity/ack"
    previous: null
    after: "5e575bcbc6dfc81a44a1fa06990e184d1ed97c9e3a001097dbdae3632cf46b10"
    decision: same-version
  - root: "event:continuity/branch-read"
    previous: null
    after: "d3cbc40e36b0da014339786df41b35f54cef08e781580e4e3099d18d364eb173"
    decision: same-version
  - root: "event:continuity/delivery"
    previous: null
    after: "e7a92fb3a187e718d31d882cd0446a3ca18dc1c6b870a3cbd5b8c18db6cba3bb"
    decision: same-version
  - root: "event:continuity/observe"
    previous: null
    after: "26c1896f19b8c2b96b1b65bb5455274bd9bd0e68a3ddee1e4c76075cf84caaff"
    decision: same-version
  - root: "event:continuity/preview"
    previous: null
    after: "d316b440caaca74bf8f6ea1ce95f8b50edea4353f7e908a682c7c049d55d3129"
    decision: same-version
  - root: "event:continuity/read"
    previous: null
    after: "0cd08990fff8b833ba92d48443029629945b18467382b61e47b8b55f95586056"
    decision: same-version
  - root: "event:continuity/transaction"
    previous: null
    after: "1857a550add62e097b2cd68ea9efe5ffacd71870912e30633d7a4bc711d05147"
    decision: same-version
  - root: "event:continuity/wake"
    previous: null
    after: "2d6d95a2fb54b2eb985d7ce3268eac01cf31019cb256f513f16770ab7bdf6dbd"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "95c49e96d84e162ebd511e9e0b4dcd1eb3cc24fc35f18472f1155e9def073438"
    decision: same-version
  - root: "event:lifecycle/checkpoint"
    previous: null
    after: "5d9abff5f6f29f82824ca5060ec8cce943fc168c90a1c8b8c383c18495e716a4"
    decision: same-version
  - root: "event:lifecycle/revoked"
    previous: null
    after: "8b38c7afa97cbb4fc4589746811beb45e22557130f812725c412f92fa9a97b33"
    decision: same-version
  - root: "event:model/conversation-constraints"
    previous: null
    after: "3210d9e2438270b1724cf80fcf24442105d95264d1dd33a06949bdefd4fc07dc"
    decision: same-version
  - root: "event:retry/checkpoint"
    previous: null
    after: "5578f2e0db436cbcb75fbc314548501118a95dd7144e3f7dd627df2d1c794f4d"
    decision: same-version
  - root: "event:retry/claimed"
    previous: null
    after: "18cf111284a1c1c478b1b8cc8199e1b29026c8c8c900c58c02ca5b601665f6f0"
    decision: same-version
  - root: "event:retry/revoked"
    previous: null
    after: "4e1a61b8c025cdab0e64958bfea161b7d881d52e3f9ea76a8aec085196ce6fa8"
    decision: same-version
  - root: "event:session-mode/selected"
    previous: null
    after: "06699d2586207a5eb1cd22203416a6f5f80e2e70fdbbc72d23d50fb4555e58ea"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-todo-reminder-source"
    after: "07cf44224de5940ead2a6ff05c81598f5f07ab78843d26ea4e677d6b8ca690ab"
    decision: same-version
  - root: "event:subagent/activation"
    previous: null
    after: "deade86bdaaf2028f7f8cbfc118cea0430e0d4781cbe8b4392180c1fd630e36f"
    decision: same-version
  - root: "event:subagent/activation-received"
    previous: null
    after: "7ab81941304c47c8c0c79ae2c1ba907f6705ccd685aa866b1b91e44cf0344adb"
    decision: same-version
  - root: "event:subagent/activation-settlement"
    previous: null
    after: "847653ec86f60fe417691f6f48c73a1d20b8b1ba555dbd9fec4448561a0fa5e2"
    decision: same-version
  - root: "event:subagent/batch-delivery"
    previous: null
    after: "b65a103d286cc0142d9765f0da933abb2124c6e7051835149052bfba5f506b0e"
    decision: same-version
  - root: "event:subagent/batch-member"
    previous: null
    after: "288c041308bdd0d773da65192199f2e4e2d38e5cc6d444ac2906af04a566802d"
    decision: same-version
  - root: "event:subagent/batch-open"
    previous: null
    after: "a50187f136dc2b43f437369e097294cc12a2c71c5f4e78f4714f3d8318c974b8"
    decision: same-version
  - root: "event:subagent/batch-result"
    previous: null
    after: "914608ccf5d6195c9d2f2b7ff0db597f0aeb16967f6180da04b86aecf290bc36"
    decision: same-version
  - root: "event:subagent/batch-sealed"
    previous: null
    after: "4b089045901f6ec744b2ef67708ed028a259890e7694d4e301ed1c6cba76aa5a"
    decision: same-version
  - root: "event:subagent/external-turn"
    previous: null
    after: "070a0fa0445b191d563c80c28df6f13723b296d6a7c19a646abeaaa8f47d6942"
    decision: same-version
  - root: "event:tool/call"
    previous: "2026-09-11-initial"
    after: "56497d972c0cfe7def80657c8a17291a5bbbeaba5f61b39ba76435ae5159ebda"
    decision: same-version
  - root: "event:tool/result"
    previous: "2026-09-16-session-format-v4"
    after: "5018674601acce5cd45ceafde95e001a7451fa4644b21552094e52c36c07bac8"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-09-16-session-format-v4"
    after: "b078156acae881db3d890f88ba1474f25b12b970f0aa0bae9db5d98841a12ff7"
    decision: same-version
  - root: "event:turn/start"
    previous: "2026-09-11-initial"
    after: "a69b336a1cb81bc1fa6cc3917feb58f3ffe08023e242fcdd4ea3023a69b8879f"
    decision: same-version
  - root: "event:user-question/batch"
    previous: null
    after: "d082684c2e03f07773dcee49f18f9246d970ecf5d635683096a958d1a3369530"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "86c8c282927f9ad7c04dd4e0e035aaf2800df3fbc7ff9df97593d213aadc2710"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

New readers retain earlier event and envelope variants and preserve required records through the current V4 JSONL reader. Released alpha.3 readers refuse unknown required event names before interpreting the log or appending. The historical V3 migration continues to select its own catalog edge and retains both immutable physical generations.

<a id="verification"></a>
## Verification

The historical-v4 and current-event-admission Vitest suites exercise both physical JSONL encodings, exact round trips, append after reopen, and refusal of unknown required events. The targeted catalog-migration suite exercises historical generations.

<a id="dev-note"></a>
## Dev Note

None.
