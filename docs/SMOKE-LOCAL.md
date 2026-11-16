# 五组件本地安装与 Web 冒烟

2026-11-15，五个最终产物在全新临时 Core、DSH_HOME 上完成真实安装，Web、会话 API、AgentTeams RPC 和 Sidebar 客户端资源检查通过。当前交付为本地候选，清单及 README 的 GitHub 地址保留为预期下载地址占位；本轮未创建远程仓库、推送或发布 Release。

## 环境与输入

- Linux x64、glibc；Node.js `v24.16.0`、Core 工作区使用的 pnpm `11.28.5`、Python `3.12.3`。
- 从本地构建目录复制 Core tar.gz、AgentTeams tgz、Sidebar/Audio/Video 三个 tgz 至 `mktemp` 目录，再用 [update-manifest](../scripts/update-manifest) 重算全部 SHA256。
- Core 最终 SHA256：`8c008bd18c74bd5b9b04642aaa3d8a3b978c5d5a8d06857bd64362619d1b2372`。
- AgentTeams 最终 SHA256：`f65a8f0668048212ff239381cac57bb3fa5dd77a597a7ec904f36e8e2d912023`。
- Sidebar 三包的校验值保持不变；完整五包版本和 SHA256 见 [manifest.lock.json](../manifest.lock.json)。
- 未选装可选的 Hypo-Workflow；本轮覆盖默认五组件，不配置 provider、不发送模型请求。

## 安装与装载

实际执行步骤如下，临时路径统一以变量表示：

```bash
WORK=$(mktemp -d /tmp/tandem-umbrella-smoke-XXXXXXXX)
ARTIFACTS="$WORK/artifacts"
PREFIX="$WORK/core"
DSH_HOME="$WORK/dsh-home"
# 将五个本地产物复制到 ARTIFACTS，保留清单中的 artifact 文件名。
python3 scripts/update-manifest "$ARTIFACTS"
./install.sh --local-artifacts "$ARTIFACTS" \
  --prefix "$PREFIX" --dsh-home "$DSH_HOME" --profile web
DSH_HOME="$DSH_HOME" "$PREFIX/bin/dsh" --profile web --dump-config
```

| 检查 | 结果 | 耗时 |
|---|---|---|
| 安装命令 | 退出码 0；Core 依赖安装、四插件安装、内置加载验收完成 | 30.37 秒 |
| 独立 `--dump-config` | 退出码 0；Core 入口存在，四个 `@tandem-dsh/*` 插件均在配置组合中 | 0.13 秒 |
| Core 工作区 pnpm 版本 | `11.28.5` | — |

插件来自 `DSH_HOME/cache/tandem/artifacts/<sha256>/<artifact>` 的持久路径。装载结果未出现 `skipping profile bundle`、`did not activate` 或 `failed to import`。

## Web、鉴权与资源

从分配的三个临时端口中选用空闲的 `3194`，仅启动这次安装的 Core：

```bash
PORT=3194
BASE="http://localhost:$PORT"
DSH_HOME="$DSH_HOME" "$PREFIX/bin/dsh" web --port "$PORT" --no-open
```

启动链接中的一次性 token 由 Python HTTP CookieJar 在内存中换成临时浏览器 cookie；随后 curl 使用临时 cookie jar 和同源 Origin 请求接口。token、cookie 和带 token 的链接均未写入本文或 git。

```bash
curl --cookie "$COOKIE_JAR" -H "Origin: $BASE" "$BASE/"
curl --cookie "$COOKIE_JAR" -H "Origin: $BASE" \
  -H 'Content-Type: application/json' --data-binary @session-request.json \
  "$BASE/api/session/list"
curl --cookie "$COOKIE_JAR" -H "Origin: $BASE" \
  -H 'Content-Type: application/json' --data-binary @runtime-request.json \
  "$BASE/api/agentTeams.runtime.read"
curl --cookie "$COOKIE_JAR" -H "Origin: $BASE" "$BASE/sidebar/bundle/editor.js"
```

会话请求使用当前 Core 的具名参数描述：

```json
{"type":"client-request","rpcId":"local-smoke-session/list","method":"session/list","payload":{"args":{"_request":{}}}}
```

AgentTeams 请求：

```json
{"type":"client-request","rpcId":"local-smoke-agentTeams.runtime.read","method":"agentTeams.runtime.read","payload":{"limit":64}}
```

| 检查 | 结果 |
|---|---|
| 首页 | HTTP 200，39,411 字节 |
| `/api/session/list` | HTTP 200，`result.ok: true` |
| AgentTeams runtime，无 cookie | HTTP 401 |
| AgentTeams runtime，有 cookie | HTTP 200，`result.ok: true`，version 1，sessions 0 |
| Sidebar editor chunk | HTTP 200，2,389,151 字节 |
| Sidebar mermaid chunk | HTTP 200，7,035,858 字节 |
| Sidebar locale chunk | HTTP 200，1,036,900 字节 |
| Sidebar terminal chunk | HTTP 200，770,010 字节 |
| Host 插件激活错误 | 0 |
| 最后一次 Web 启动并取得 cookie | 1.81 秒 |
| 最后一次完整 Web 冒烟，含停止进程 | 2.12 秒 |

冒烟发现并修正启动提示中的重复 profile：`web` 已选择 Web profile，启动用 `dsh web`，自定义 profile 用 `dsh --profile NAME`。安装器提示、中英文 README 和 Core 安装说明已同步，单测检查输出中不再出现 `web --profile`。`session/list` 的探测请求按 Core 描述补齐 `_request` 参数后通过。

## 清理与范围

Web 进程已收到 SIGTERM 并退出，临时端口 `3194` 连接检查确认无监听。删除前再次解析并核对路径为本次 `mktemp` 返回值、父目录为临时目录且名称前缀匹配；Core、DSH_HOME、复制的包、cookie jar 和临时日志均随该目录清理。生产入口未参与本轮测试。

## 回归与审核

- `bash -n install.sh dev-setup.sh`。
- `python3 scripts/test_install.py -v`：15 项通过，覆盖同盘/跨盘回滚、持久缓存和启动提示。
- `python3 tools/audit/run_tests.py --skip-load`：88 项通过。
- `python3 tools/audit/audit.py . --quiet`：源码与完整历史审核通过，0 项失败。
- `git diff --cached --check`：通过。
