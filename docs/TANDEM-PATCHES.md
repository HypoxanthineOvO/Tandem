# Tandem v0.2 patch inventory

Tandem v0.2 rebases its Core on DeepSeek Harness `dsh-v0.2.3-alpha.3` and carries forward runtime and extension changes from the 0.2.13 integration at `87a0b9c1`. For the upstream revision and license notices, see [Upstream and licenses](../UPSTREAM.md).

![Tandem hero artwork](assets/tandem-hero.png)

## Core runtime

| Area | Tandem patches |
| --- | --- |
| Session data and recovery | The Core reads the retained V4 event vocabulary, supports durable step-retry tickets and bounded history windows, exposes `fs/text-mutation` idempotent commit acknowledgment (`acknowledgeCommitted`), and indexes recent and archived Sessions for paged listing. [Session controller](../packages/api/session-controller/README.md) |
| Delegation and continuity | Shared delegation admits native and external backends, invokes `agent/request-context` and `agent/request` recovery (`manageRecovery` / `before-dispatch`), retains route and settlement receipts, and delivers confirmed branch decisions to the main Session. [Subagents](../packages/subagent/subagent/README.md) |
| Models and input | Provider aliases resolve selectable routes without rewriting historical attribution. The Session controller exposes revisioned model selection and conversation locks. User questions support revisioned batch answers. [User questions](../packages/interaction/user-questions/README.md) |
| Plugins and Host state | Extensions can register Host state readers scoped to one profile or Session. Client observers use the authenticated Remote stream. Settings supports read projections and candidate validation. [Remotes](../packages/api/remotes/README.md) |
| Composition | The Web bundle mounts the session-mode service and indexed Session listing. ACP mounts the standalone Session list index. The CLI command remains `dsh`. [Web bundle](../packages/bundle/web-app/README.md) |

## Client extension points

- The Chat renderer asks `chatFileMentions` for a closing Turn’s file resolver first. If it returns no resolver, Chat asks `chatPathMentions` with the same viewed Session and file gesture handler.
- The React 19 browser module exports the compatibility controls and overlay helpers through `@deepseek-ai/dsh-client-ui-primitives/client`. Legacy browser imports and package-root types resolve to that same client module. The Node loader uses the package’s Host plugin entry.
- The right sidebar groups registered tab launchers in each pane’s add menu. An extension can override a native tab kind through the Alpha.3 tab registry.
- The composer exposes work and direct modes through the logged Session projection. Route policy controls read the Host’s effective constraints and submit changes with revision checks. Transcripts can show a retry action for the current durable checkpoint.

## Web branding

The Web title, icon links, app manifest, sidebar wordmark, empty-Session mark, welcome notice, and running status use Tandem presentation. The public Web assets belong to `apps/web/public/`. The light and dark SVG icons use the same colored mark, and the ICO link provides a fallback. The build-time `DSH_CLIENT_TITLE` override supplies the document title.

Package names, configuration keys, and the `dsh web` entry point retain their existing identifiers. External deployment profiles and plugin-specific credentials are managed by their respective owners.
