# Tandem repository layout

This reference maps the two local repositories. Tandem is a single pnpm workspace; Tandem-Core is the separately versioned framework fork. Both retain MIT licenses and upstream attribution. The bilingual root READMEs introduce the product; [SETUP-FOR-AGENTS.md](<SETUP-FOR-AGENTS.md>) covers installation and the provider-key UI.

## Main repository

| Path | Responsibility |
|---|---|
| `packages/agent-teams/` | Installable AgentTeams Host/client plugin, resources and bundle patch |
| `packages/agent-teams-logic/` | Pure routing, migration, authorization and runtime-display logic |
| `packages/agent-teams-contracts/` | Shared types and decoding |
| `packages/agent-teams-contract-tests/` | Cross-package contract tests |
| `packages/agent-teams-fake-provider/` | Keyless provider fixtures |
| `packages/sidebar/` | Sidebar Host/client plugin and lazy preview chunks |
| `packages/sidebar-audio/`, `packages/sidebar-video/` | Separate audio/video preview plugins |
| `scripts/` | Install/start/stop entrypoints, portable runtime manager, manifest and packaging tools |
| `tools/audit/` | Publication audit and regression tests |
| `docs/agent-teams/`, `docs/sidebar/` | Imported component documentation, licenses and notices; Sidebar FORK.md retains upstream MIT credits |
| `docs/assets/` | Existing README images and final promotional videos/posters; no intermediate render frames, checks or build trees |
| `manifest.lock.json` | Exact component identities, artifact names, hashes and expected Release URLs |
| `.github/workflows/` | Imported installer draft CI; release preparation belongs to this main repository |

All eight packages are direct children of `packages/`. There is one root `pnpm-workspace.yaml` and one `pnpm-lock.yaml`; there are no nested workspaces. Logic/contracts packages export TypeScript sources, and AgentTeams bundles the used pure logic into its installable tgz. Four tgz files are distributed: AgentTeams, Sidebar, Sidebar Audio and Sidebar Video. Core is a separate tar.gz, not a pnpm workspace member.

Root launchers are thin forwarders into `scripts/`. This keeps double-click entries visible without duplicating installer or service logic. The manager resolves the repository root from its actual file location; each platform script runs the same manager. The independent install root is selected by `TANDEM_HOME`, never by the developer checkout path.

## Development

Place `Tandem` beside `Tandem-Core`. Build Core first, then run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm audit` and `pnpm pack:all` from Tandem. `pnpm audit` here names the repository's publication audit script; use `pnpm run audit` to distinguish it from pnpm's registry vulnerability command. The workspace's overrides link framework development peers to the adjacent Tandem-Core checkout so tests exercise the required interface patches rather than older registry versions. They do not modify Core or include it in this workspace; packaged plugins retain their normal host peer requirements. The workspace pins React 18 and its types to match Core and Sidebar; AgentTeams accepts both React 18 and 19 without changing its client logic.

The Audio typecheck consumes Sidebar's emitted type declarations, so build precedes the aggregate typecheck. JavaScript-only Video participates through syntax checks. Full tests include all package unit tests and installer regressions; mount/browser and model-API e2e remain separate.

## Core and extension locations

Tandem-Core contains upstream framework sources plus the retained API/interface patches required by external plugins. Its upstream baseline, patch inventory and safe merge/rebase procedure are documented in the pinned [patch inventory](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/docs/TANDEM-PATCHES.md>) and [upstream reference](<https://github.com/HypoxanthineOvO/Tandem-Core/blob/796c801028b32747cf14505c9fe7a348a31ffdbc/UPSTREAM.md>). Product logic belongs in this monorepo, not the Core fork.

`packages/providers/` is reserved conceptually for provider/account enhancement plugins, and `packages/proxy/` for an optional gateway/proxy integration. Neither is created as an empty package. Providers and proxy are optional; direct official provider routes remain usable without them. New packages must supply an actual implementation, package manifest, tests and license before joining the workspace.

## Release ownership

Build plugin tgz files with `pnpm pack:all`; copy the newly built Core archive into `artifacts/`, then run `python3 scripts/update-manifest artifacts`. Core URLs target `HypoxanthineOvO/Tandem-Core`; plugin and promotional asset URLs target `HypoxanthineOvO/Tandem`. These are expected future Release locations, not evidence of a published release. No local command in this integration pushes or changes remotes.
