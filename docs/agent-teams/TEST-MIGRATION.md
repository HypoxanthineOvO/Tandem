# 测试迁移与 MVP 覆盖

运行插件的测试位于 [packages/agent-teams/test](<packages/agent-teams/test>)；原纯函数和契约测试继续保留。

## 直接迁入

- 协作插件：完整迁入 `loader.test.ts`、`unit.test.ts`、`client.test.ts`、合成 MockAdapter 和 human-summary 文本快照。仅调整中性事件名、统一 RuntimeRow 的嵌套 actual、新 RPC 数量，以及真实 delegate 替代假工具后的输入断言。
- VSP：完整迁入 [route-visibility-usage.test.ts](<packages/agent-teams/test/route-visibility-usage.test.ts>) 及被测计数器。包含与宿主原生 token-meter projection 的逐项对照。
- 原型：V1/V2→V3 迁移、创建池授权、显式/自动链、保存期池校验、fake-provider、严格 decoder 和降级显示测试继续执行。部署路由 fixture 已改为合成数据。

## 重建为新运行时测试

[运行策略测试](<packages/agent-teams/test/runtime-policy.test.ts>) 覆盖 FIFO/取消/单次释放、重试预算与 until-cancelled、模板缺模型继承、自动越池过滤/显式链拒绝、同一 runtime reader、source/pool CAS/第二面失败回滚、写盘成功但 reconcile 失败时停止委派、旧策略 payload 转换、旧创建池补快照、A→B→reset 回 A、sticky 到期试回、真实 Core STREAM_CLOSED/TRANSPORT/RATE_LIMIT 码与已输出内容保护。

[Loader 测试](<packages/agent-teams/test/loader.test.ts>) 额外验证真实 `delegate` 经原生 `subagentDelegation` 创建 Reviewer：继承路线、首请求前身份落盘、只读工具限制。该测试只模拟 LLM，不替换原生委派、会话、权限、问题批次或持久化服务。

## 原文件未整套搬入的原因

- VSP 的 `provider-policy`、`fallback-policy`、`long-recovery`、`task-policy`、`policy-*`：同时导入账号选卡、渠道排序、旧 Teams 和个人默认链。通用场景在新策略模块重新建立；账号/物理派发 lease 场景保留在 Provider 里程碑。
- `delegation*`、`roles-v2`、`delegate-tool`：旧测试固定 V2、第三个 Teams 写入面和旧工具。迁移映射在原型单测中保留；V3/CAS、真实原生派发和权限在新测试中覆盖。
- `agent-runtime*`、`route-visibility*`、`route-events*`：旧单一 flat actual 与账号识别不能直接用于统一 RuntimeRow；保留原生请求、目标 sessionId、继承后缀与 token 证据测试，重新建立嵌套 actual/旧只读别名测试。
- `session-expert-guide`、`prompt-*`、`fallback-notice`：原测试包含个人渠道、Provider 策略文案和旧 journal。新指南冻结通过 Loader 的持久会话验证；角色手册权限固定，恢复事实交给中性事件和 runtime 卡。
- 客户端 `page-components`、`technical-result-data` 等混合测试依赖 Provider 的模型选择、额度和非本插件工具。新专家页使用宿主目录；只注册本插件五个工具的结果卡。

## 历史契约矩阵

原型契约包仍保留 16 条完整跨栈场景的 TODO。插件测试已经覆盖其中的通用协作/授权/恢复/保存子场景；完整 Provider lease、设置 owner seam、热装卸、跨插件联合 UI 和真实外部模型调用仍需后续验收。TODO 不计作已执行通过。
