---
description: "重放连续性事务，为会话压缩生成确定性的账本检查点。"
kind: "package-library"
---

# @deepseek-ai/dsh-continuity

[English](README.md) | 中文

## 摘要

从会话记录的决策和工作项恢复连续性账本。同一账本状态生成相同的检查点文本。压缩后端使用该文本，在替换历史时保留目标、约束和进行中的工作。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制和延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

压缩后端用 `foldLedgerEvent` 处理每条已提交事件，选定账本检查点时调用 `renderFixedArea`。[公共入口](src/index.ts) 也提供完整重放，供已经持有有序事件前缀的调用方使用。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节</summary>

[账本](src/ledger.ts) 应用决策修订、跟踪进行中的工作，并对已提交事务去重。[渲染器](src/render.ts) 将字段和决策排序，再生成检查点文本及其摘要。

</details>

-----

<a id="model-experience"></a>
## 模型体验

压缩后端将渲染后的账本作为后续模型请求的上下文。

#### KV 缓存影响

压缩后端决定账本在请求中的位置及其缓存行为。

## 已知限制和延后工作

<a id="known-limitations-and-deferred-work"></a>

- 渲染器可以缩减决策细节以满足 Token 预算。目标和约束保留原文。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文</summary>

无。

</details>
