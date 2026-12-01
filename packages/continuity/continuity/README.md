---
description: "Replay continuity transactions and render a deterministic ledger checkpoint for conversation compaction."
kind: "package-library"
---

# @deepseek-ai/dsh-continuity

English | [中文](README.zh.md)

## Summary

Restore a continuity ledger from a Session's recorded decisions and work items. Render the same checkpoint text from the same ledger state. The compaction backend uses that text to retain goals, constraints, and active work across history replacement.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The compaction backend folds each committed event with `foldLedgerEvent` and calls `renderFixedArea` when a ledger checkpoint is selected. The [public entry](src/index.ts) also provides full-log replay for callers that already own an ordered event prefix.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

The [ledger](src/ledger.ts) applies decision revisions, tracks active work, and deduplicates committed transactions. The [renderer](src/render.ts) sorts fields and decisions before it creates the checkpoint text and its digest.

</details>

-----

<a id="model-experience"></a>
## Model Experience

The compaction backend supplies the rendered ledger as context on subsequent model requests.

#### KV Cache effect

The compaction backend owns the request position and the resulting cache behavior.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The renderer can shorten decision detail to meet a token budget. It preserves goals and constraints verbatim.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
