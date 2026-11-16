# Tandem

Tandem is a multi-model agent-team extension built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), maintained at [HypoxanthineOvO/Tandem](https://github.com/HypoxanthineOvO/Tandem).

[中文](<README.md>) · **Work in tandem.**

![Tandem: many models, one team, working with you](<docs/assets/posters/tandem-x-6-hero.png>)

<!-- PROMO_COPY_START -->
**Many models. One team. Working with you. Work in tandem.**

Tandem is an open-source, multi-model agent-team extension built on DeepSeek Harness. In Work mode within Tandem mode, the main agent proactively breaks down and delegates tasks and checks the results. You can talk directly with any member, including a Reviewer or Manager, to add context or change direction at any time. Working details stay with the members; conclusions you confirm sync back to the mainline, keeping its context clean. Connect your own API keys to assign models by role, and pair with the companion Hypo-Workflow to share project rules and progress handoffs.
<!-- PROMO_COPY_END -->

**Early preview (v0.1.0): usable, but interfaces and configuration may change.**

![Build a team with models assigned by role](<docs/assets/posters/tandem-x-1-team.png>)

![Talk directly with anyone on the team](<docs/assets/posters/tandem-x-3-talk.png>)

![Bring decisions back and keep the mainline clean](<docs/assets/posters/tandem-x-4-mainline.png>)

[60-second film](<docs/assets/tandem-launch-60s-1080p.mp4>) · [30-second cut](<docs/assets/tandem-x-cut-30s-1080p.mp4>) · [All media](<docs/assets/README.md>)

## Quick start

- **Windows:** double-click [Install.bat](<Install.bat>) → [Start.bat](<Start.bat>); stop with [Stop.bat](<Stop.bat>).
- **Mac:** double-click [Install.command](<Install.command>) → [Start.command](<Start.command>); stop with [Stop.command](<Stop.command>). See [first launch on macOS](<docs/INSTALL-MACOS.md>).
- **Linux:** `./install.sh` → `./start.sh`; stop with `./stop.sh`.

Give your Codex/Claude Code this sentence: **Read [docs/SETUP-FOR-AGENTS.md](<docs/SETUP-FOR-AGENTS.md>) and install Tandem for me.**

The installer uses the [locked manifest](<manifest.lock.json>) to download the matching platform artifacts from GitHub Release `v0.1.0` (the Pre-release will be created after this push). `--local-artifacts` / `-LocalArtifacts` is only for offline or locally built artifacts; see the [setup guide](<docs/SETUP-FOR-AGENTS.md#2-install>). Tested Linux x64, Windows x64 and macOS arm64 artifacts are locked. See the platform matrix below.

## How the team works

**The mainline owns the goal, delegation and acceptance.** Tandem mode starts in Work mode: the main agent splits tasks, selects specialists and checks their results, bringing confirmed conclusions back. Switch to Direct mode when you want the current agent to do the task itself. Both work styles share the same session.

**Talk directly with anyone on the team.** Select a member in the collaboration tree to add material, discuss review findings or change direction. Confirm the conclusions you want to sync back to the mainline. Detailed work stays in member sessions, keeping the mainline context clean.

**Nine roles have distinct jobs.** Map registered provider/model pairs to roles in Settings → Expert routing. Each provider uses your own API key.

| Role | Responsibility |
|---|---|
| Executor | Implementation and research |
| Executor · Light | Search, organization and small changes |
| Mentor | Complex engineering analysis and difficult problems |
| Reviewer | Read-only review and delivery checks |
| Consultant | Read-only consultation and cross-domain judgment |
| Writer | Writing |
| Frontend | Frontend and interaction |
| Media | Video, animation and slides |
| Computer | UI operation and verification |

The collaboration tree shows team relationships and task status. Timed questions collect decisions that need your input; health inspections flag abnormal work states so the mainline can coordinate progress and acceptance.

The companion [Hypo-Workflow](https://github.com/HypoxanthineOvO/Hypo-Workflow) is maintained as an external module. It provides shared project rules, progress and handoff records, P0–P3 issue priorities and review workflows.

![Hypo-Workflow: shared rules and progress](<docs/assets/posters/tandem-x-5-workflow.png>)

## Components and repositories

| Component | Location and purpose |
|---|---|
| [Tandem](https://github.com/HypoxanthineOvO/Tandem) | This main repository: one pnpm monorepo for collaboration, Sidebar, installers and docs |
| AgentTeams | [packages/agent-teams](<packages/agent-teams/README.md>): roles, multi-model delegation, collaboration tree and decision sync |
| Sidebar and media previews | [packages/sidebar](<packages/sidebar/README.md>), [sidebar-audio](<packages/sidebar-audio/README.md>), [sidebar-video](<packages/sidebar-video/README.md>): sessions, file navigation and media previews |
| [Tandem-Core](https://github.com/HypoxanthineOvO/Tandem-Core) | A separately maintained DSH Core fork containing the required interface patches |
| [Hypo-Workflow](https://github.com/HypoxanthineOvO/Hypo-Workflow) | Independent project rules and progress-management module |

Root launchers forward to implementations in `scripts/`. `packages/providers/` and `packages/proxy/` are reserved for optional future extensions; neither package exists yet. This release scope uses your own API keys through Core's registered providers. Account-management and relay modules are outside this publication.

For development and maintenance: [architecture](<docs/ARCHITECTURE.md>) · [configuration examples](<config.example/README.md>) · [manifest](<docs/MANIFEST.md>) · [release review](<docs/REVIEW.md>) · [naming](<docs/NAMING.md>).

## License and thanks

This repository is [MIT licensed](<LICENSE>). [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) is the MIT-licensed upstream project; Tandem Core retains its copyright and license. Brand use follows upstream [BRAND_GUIDELINES](https://github.com/deepseek-ai/deepseek-harness/blob/main/BRAND_GUIDELINES.md). Tandem is independently maintained with its own name and visual identity.

Thanks to the authors of Better Sidebar and its audio/video preview components. See the [Sidebar fork notes](<docs/sidebar/FORK.md>), [AgentTeams NOTICE](<docs/agent-teams/NOTICE.md>), [Audio UPSTREAM](<packages/sidebar-audio/UPSTREAM.md>) and [Video README](<packages/sidebar-video/README.md>) for component licenses, origins and credits.

## Platform support

| Platform | Verification and current installation status |
|---|---|
| Linux x64 (glibc) | `4bd0071`: fresh directory, no Node/pnpm on PATH, Chinese/space/`& % ! ( )` paths; install about 74–80 seconds, start about 3 seconds; HTTP 200, background lifecycle, reuse and identity protection passed. Fresh sessions default to Tandem / Work mode; plugin model selector and all nine roles on the English expert page verified; Core artifact locked |
| Windows x64 | Windows 11 / PowerShell 5.1, `4bd0071`: BAT installation in `测试 安装 & % ! (括号)` took 91.8 seconds; fresh first start 21.8 seconds. Survival after SSH disconnection and closing cmd, reuse and Stop passed; lifecycle-script pnpm uses the safe shim. Linux-cross-packaged Core passed two Windows hardware rounds and is locked |
| macOS arm64 | macOS 26.6.2, Mac-native Core build; `4bd0071` installation in Chinese/space/`& % ! ( )` paths took 58 seconds, start 1 second. SSH survival, reuse, Stop and identity protection passed; Core artifact locked. See [macOS first launch](<docs/INSTALL-MACOS.md>) |
| macOS x64 (Intel) | Full hardware verification pending; manifest slot empty |
| Linux arm64 | Verification pending; manifest slot empty |

See the [platform verification record](<docs/VERIFY-PLATFORMS.md>) for tested versions and scope. Real model requests and `delegate` dispatch await a user-configured API key; physical mouse double-clicks, automatic default-browser opening and manual Gatekeeper approval remain unverified. The installer selects the matching Core artifact by platform from the `v0.1.0` Pre-release.
