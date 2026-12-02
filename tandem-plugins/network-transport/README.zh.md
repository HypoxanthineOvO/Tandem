# Provider 网络传输

预置 profile 的 `proxyUrl` 为空。请在设置或 profile 中填写代理 URL 以启用指定主机的代理。代理组使用自己的配置。

在用户 profile 的 `hypo-network-transport` 条目中设置 `network`。Provider 与精确实现的绑定区分 `inherit`、`direct` 和 `group`。Provider 端口留空即继承全局；全局未配置时沿用原网络默认。填写端口会创建该 Provider 的 `provider:<providerId>` 组，显式指定组则引用已有组。pi-ai 的实现键为 `<providerId>/<wireModelId>`。

`proxyGroups[groupId]` 保存允许的目标 origin、无凭据的 HTTP(S) 代理 origin、连接期限和可选轮换冷却。认证绑定键是凭据 owner 引用，不依据上游账户名称或额度标记。已绑定的引用不能改走另一组，也不能经未设置的 Provider 绕过。旧 `proxyUrl`、`hosts` 保留原固定出口；更旧的包装器将重叠主机的流量交由此插件处理。只迁移已确认的绑定；无法确认的遗留绑定停止出站。不得用 profile 之上的覆盖层改写此绑定。

HTTP 请求使用自己的 dispatcher，重定向不得离开授权 origin。HTTPS 的期限覆盖代理 TCP、CONNECT 和目标 TLS，不限制已开始的响应。组内轮换仅在调用方显式提供安全重放预算，且响应开始前发生连接故障时允许；失败不会改走直连。网关回执仅记录实测入站段，不能由此推断网关的上游出口或实际账号。

`settings.describe()` 中 `hypo-network-transport` 的命名空间 `value` 为 `{state,providerNetwork,proxyGroups}`。`providerNetwork[providerId]` 分列配置值和有效值；`proxyGroups` 只返回组和成员标识、超时与冷却，不返回代理 URI 或原始配置层。用 `settings.mutate` 与该命名空间的 revision 提交路径变更，在 CAS 内校验后才发布；已建立连接继续排空。pi-ai 的绑定路线须使用明确的静态凭据引用和支持 scoped fetch 的 HTTP 协议；浏览器 OAuth 或隐式刷新不能保证同组时拒绝。

在仓库完成构建后，在本目录运行 `node --test 'test/*.test.mjs'`。HTTPS 测试使用 `openssl req -addext` 与临时自签证书、私钥。

已登记的目录读取与推理使用同一有效网络和静态凭据绑定。只向已保存的模型列表端点发送 GET，不跟随重定向、不刷新 OAuth、不发推理请求。若模型覆盖改变有效代理组，则拒绝读取整个来源的目录。

按请求绑定的推理仅在交给底层 dispatcher 时记派发。租约拒绝、额度查询、目录、登录和凭据准备不计模型派发。无法绑定出口的浏览器登录在打开授权提示前返回 `NETWORK_AUTH_UNSUPPORTED`。

编辑已有 Provider 的草稿时，只在原 HTTP origin 下使用已保存凭据和部署请求头。origin 改变时返回 `DRAFT_ORIGIN_CHANGED`；新地址应另建 Provider。无法应用已配置绑定的官方额度和旧用量入口在读取账号或刷新 OAuth 之前拒绝。
