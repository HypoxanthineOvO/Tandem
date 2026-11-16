# Naming reference / 名字出现位置清单

This reference covers maintained text in Tandem and the adjacent Tandem-Core, including docs, tests, package manifests, workspace configuration and lockfiles. Each row lists every matching line in that file. Generated lib/dist, dependency trees, Git objects, archives, binary images/video, this generated inventory, delivery evidence and migration statistics are excluded. Rebuild outputs after renaming; binaries are not editable naming definitions. Regenerate with `python3 scripts/naming-inventory.py` after source changes.

The generated cross-repository rows require Tandem and Tandem-Core to be checked out side by side, with their original directory names. They are local inventory links; a Tandem-only checkout will not resolve the Core rows. For the release's pinned Core source, see [Tandem-Core at 796c8010](<https://github.com/HypoxanthineOvO/Tandem-Core/tree/796c801028b32747cf14505c9fe7a348a31ffdbc>).

## Definitions / 定义处

| Name | Definition and change owner |
|---|---|
| Product: **Tandem** / **Tandem Core** | `brand.json#productName` controls installer labels and default folders; `packages/agent-teams/src/branding.ts#PRODUCT_NAME` controls AgentTeams labels. Static package descriptions, patches, README titles and Core metadata also require updating. |
| Preset: **Tandem mode / Tandem 模式** | `packages/agent-teams/src/branding.ts#MODE_NAME`; static preset names are in `packages/agent-teams/cordis.patch.yml`. This is the product preset, not a third Work/Direct state. |
| **Work mode / 工作模式**, **Direct mode / 直接模式** | AgentTeams branding constants and prompt resources; Core `packages/api/session-controller/src/mode.ts`, client `ui-session-mode` and their locale/test references own the actual selection and notices. Keep protocol values `work` / `direct` and durable events unchanged. |
| npm: **@tandem-dsh/** | Each `packages/*/package.json#name`, internal logic/contracts imports, bundle module IDs/patch rows, tests and lockfile; Core root is `@tandem-dsh/core`. Internal upstream `@deepseek-ai/*` names remain unchanged. |
| Repositories: **HypoxanthineOvO/Tandem**, **HypoxanthineOvO/Tandem-Core** | Component `repository.url`, manifest Release URLs, docs, dev setup and CI checkout; Core attribution remains upstream DeepSeek Harness. Git remotes are not edited by naming updates. |
| Install folders | Linux `~/.local/share/tandem`, macOS `~/Library/Application Support/Tandem`, Windows `%LOCALAPPDATA%\Tandem`; manager `defaultHome()` and platform entrypoints derive these from brand.json. Core-only docs use `tandem-core`. `TANDEM_HOME` overrides the distribution root; `DSH_HOME` remains Core's protocol/environment key and points to `<root>/home`. |
| Environment | `TANDEM_HOME`, `TANDEM_PORT`, `TANDEM_PORT_MAX`, `TANDEM_NO_BROWSER`, `TANDEM_START_TIMEOUT`, `TANDEM_ARTIFACTS` are manager/launcher inputs; `TANDEM_ORG` is dev-setup, `TANDEM_ARTIFACT_DIR` is Core packaging, and `TANDEM_CI_ARTIFACTS` is a CI fixture. No old-brand compatibility aliases are retained in this pre-release snapshot. |
| Artifacts | `scripts/pack.mjs` derives tgz names from package identity; Core `scripts/package-core.py#PRODUCT` and VERSION derive tar.gz archive and root-directory names. `manifest.lock.json` must record actual filenames, hashes and expected Release URLs; `scripts/update-manifest` updates both component and platform hashes. |

## Future rename checklist / 以后改名

1. Update both product definitions, mode labels and static bundle/manifest/package metadata; use the sections below for every current reference.
2. Update launcher environment keys and folder policy together on Bash, macOS command, PowerShell/BAT and Node manager; choose explicitly whether to retain environment aliases.
3. Update workspace imports and bundle module IDs, then regenerate pnpm lockfile. Do not rename RPC/event IDs such as `plugin:agent-teams/*`, `agentTeams.*`, `collab.*`, `betterSidebar` or `session-mode/selected`.
4. Build Core and all plugins, pack new names into a new output directory, refresh manifest hashes, and run the full installer in a fresh isolated data root. Do not relabel old frozen archives.
5. Re-render promotional media separately; regenerate this inventory and review the residual old-name list below.

## Deliberately retained old branding / 有意残留

- Archived v2 MP4/PNG files under `docs/assets/v2/` retain their original pixels/audio and former branding. Current README media uses Tandem v3; `docs/assets/README.md` records the archive and source.
- `docs/MIGRATION-RENAMES.json` retains the original Core patch-document filename solely as an exact historical source-location record.
- Existing Git source history and source directories are retained unchanged. Their historical commit messages/content are outside the current-tree text inventory; no compatibility alias or old npm scope is retained in current code.

## Audio compatibility semantics

Audio declares `>=0.2.1-rc.2 <0.3.0` in the effective top-level `engines.dsh` and mirrored `dsh.engines.dsh`. Core's `plugin-compatibility.ts` reads top-level `engines.dsh` and uses semver `{ includePrerelease: true }`; the nested metadata alone is not its requirement source. `scripts/compatibility.test.mjs` invokes that exact evaluator: rc.2, stable 0.2.1, 0.2.2-rc.1 and 0.2.9 pass; rc.1 and stable 0.3.0+ fail. With this policy, 0.3.0-rc.1 is also below 0.3.0 and is admitted. A future strict prerelease cutoff would use `<0.3.0-0` instead.

## Environment identifiers observed

`TANDEM_ARTIFACTS`, `TANDEM_ARTIFACT_DIR`, `TANDEM_CI_ARTIFACTS`, `TANDEM_HOME`, `TANDEM_LAUNCH_`, `TANDEM_LAUNCH_ARG_`, `TANDEM_LAUNCH_ARG_N`, `TANDEM_LAUNCH_LOG`, `TANDEM_NO_BROWSER`, `TANDEM_ORG`, `TANDEM_PNPM_ENTRY`, `TANDEM_PORT`, `TANDEM_PORT_MAX`, `TANDEM_START_TIMEOUT`

## Product / 产品名

| File | All matching lines |
|---|---|
| [../Tandem-Core/.github/workflows/tandem-core.yml](<../../Tandem-Core/.github/workflows/tandem-core.yml#L1>) | 1 |
| [../Tandem-Core/README.md](<../../Tandem-Core/README.md#L1>) | 1, 3 |
| [../Tandem-Core/README.zh.md](<../../Tandem-Core/README.zh.md#L1>) | 1, 3 |
| [../Tandem-Core/UPSTREAM.md](<../../Tandem-Core/UPSTREAM.md#L3>) | 3, 11 |
| [../Tandem-Core/apps/cli/package.json](<../../Tandem-Core/apps/cli/package.json#L3>) | 3 |
| [../Tandem-Core/docs/INSTALL-CORE.md](<../../Tandem-Core/docs/INSTALL-CORE.md#L1>) | 1, 23 |
| [../Tandem-Core/docs/KNOWN-ISSUES.md](<../../Tandem-Core/docs/KNOWN-ISSUES.md#L3>) | 3 |
| [../Tandem-Core/docs/TANDEM-CORE-RESULT.md](<../../Tandem-Core/docs/TANDEM-CORE-RESULT.md#L1>) | 1 |
| [../Tandem-Core/docs/TANDEM-PATCHES.md](<../../Tandem-Core/docs/TANDEM-PATCHES.md#L1>) | 1, 44, 71, 77 |
| [../Tandem-Core/package.json](<../../Tandem-Core/package.json#L295>) | 295 |
| [.github/workflows/installer-static-draft.yml](<../.github/workflows/installer-static-draft.yml#L68>) | 68 |
| [README.en.md](<../README.en.md#L1>) | 1, 3, 7, 27, 33, 61, 64, 73 |
| [README.md](<../README.md#L1>) | 1, 3, 7, 33, 61, 64, 73 |
| [brand.json](<../brand.json#L2>) | 2 |
| [config.example/README.md](<../config.example/README.md#L3>) | 3, 15, 19, 24 |
| [config.example/agent-teams.example.json](<../config.example/agent-teams.example.json#L2>) | 2 |
| [config.example/dsh.example.json](<../config.example/dsh.example.json#L2>) | 2 |
| [docs/ARCHITECTURE.md](<ARCHITECTURE.md#L1>) | 1, 3, 29, 35, 41 |
| [docs/CANDIDATE.md](<CANDIDATE.md#L3>) | 3 |
| [docs/INSTALL-CORE.md](<INSTALL-CORE.md#L1>) | 1, 3 |
| [docs/INSTALL-MACOS.md](<INSTALL-MACOS.md#L10>) | 10, 11 |
| [docs/MANIFEST.md](<MANIFEST.md#L3>) | 3 |
| [docs/SETUP-FOR-AGENTS.md](<SETUP-FOR-AGENTS.md#L1>) | 1, 3, 39, 49, 50, 121, 136, 143, 144, 158 |
| [docs/VERIFY-PLATFORMS.md](<VERIFY-PLATFORMS.md#L3>) | 3, 10, 25, 79, 101 |
| [docs/agent-teams/NOTICE.md](<agent-teams/NOTICE.md#L3>) | 3, 5 |
| [docs/agent-teams/README.md](<agent-teams/README.md#L1>) | 1, 3, 9, 79, 91, 110 |
| [docs/assets/README.md](<assets/README.md#L1>) | 1 |
| [docs/promo-drafts/README.md](<promo-drafts/README.md#L1>) | 1, 29 |
| [docs/promo-drafts/attempt-1.stdout.md](<promo-drafts/attempt-1.stdout.md#L4>) | 4, 7, 10, 13, 16, 19, 26, 29, 32, 35, 38, 41, 50, 52, 57, 59, 64, 66, 75, 77, 82, 84, 89, 91 |
| [docs/promo-drafts/command.sh](<promo-drafts/command.sh#L2>) | 2, 12, 13, 14, 15, 38 |
| [docs/promo-drafts/prompt.md](<promo-drafts/prompt.md#L1>) | 1, 11, 12, 13, 14, 37 |
| [docs/sidebar/FORK.md](<sidebar/FORK.md#L13>) | 13, 71 |
| [docs/sidebar/KNOWN-ISSUES.md](<sidebar/KNOWN-ISSUES.md#L9>) | 9 |
| [docs/sidebar/NOTICE.md](<sidebar/NOTICE.md#L1>) | 1, 3 |
| [docs/sidebar/README.en.md](<sidebar/README.en.md#L1>) | 1, 3, 46, 49 |
| [docs/sidebar/README.md](<sidebar/README.md#L1>) | 1, 3, 46, 49 |
| [manifest.example.json](<../manifest.example.json#L12>) | 12, 31, 39, 48, 57 |
| [manifest.lock.json](<../manifest.lock.json#L12>) | 12, 37, 51, 59, 68, 77 |
| [packages/agent-teams/NOTICE.md](<../packages/agent-teams/NOTICE.md#L3>) | 3, 5 |
| [packages/agent-teams/README.md](<../packages/agent-teams/README.md#L1>) | 1, 3, 9, 18, 71, 83, 108 |
| [packages/agent-teams/cordis.patch.yml](<../packages/agent-teams/cordis.patch.yml#L9>) | 9, 56, 97, 163 |
| [packages/agent-teams/scripts/build.mjs](<../packages/agent-teams/scripts/build.mjs#L6>) | 6 |
| [packages/agent-teams/src/branding.ts](<../packages/agent-teams/src/branding.ts#L1>) | 1, 2, 5 |
| [packages/agent-teams/test/loader.test.ts](<../packages/agent-teams/test/loader.test.ts#L486>) | 486, 512, 522 |
| [packages/agent-teams/test/prompt-guides.test.ts](<../packages/agent-teams/test/prompt-guides.test.ts#L51>) | 51, 58 |
| [packages/agent-teams/test/prompts.en.expected.txt](<../packages/agent-teams/test/prompts.en.expected.txt#L3>) | 3, 49, 62, 66, 85, 98, 102, 117, 119 |
| [packages/agent-teams/test/prompts.zh.expected.txt](<../packages/agent-teams/test/prompts.zh.expected.txt#L3>) | 3, 49, 62, 66, 85, 98, 102, 117, 119 |
| [packages/sidebar-audio/README.md](<../packages/sidebar-audio/README.md#L3>) | 3 |
| [packages/sidebar-audio/package.json](<../packages/sidebar-audio/package.json#L12>) | 12 |
| [packages/sidebar-video/README.md](<../packages/sidebar-video/README.md#L3>) | 3 |
| [packages/sidebar-video/package.json](<../packages/sidebar-video/package.json#L33>) | 33, 36, 39 |
| [packages/sidebar/AGENTS.md](<../packages/sidebar/AGENTS.md#L11>) | 11 |
| [packages/sidebar/NOTICE.md](<../packages/sidebar/NOTICE.md#L1>) | 1, 3 |
| [packages/sidebar/README.md](<../packages/sidebar/README.md#L3>) | 3, 5 |
| [packages/sidebar/README_ZH.md](<../packages/sidebar/README_ZH.md#L3>) | 3, 5 |
| [packages/sidebar/docs/external-plugin-guide.md](<../packages/sidebar/docs/external-plugin-guide.md#L16>) | 16, 1300 |
| [packages/sidebar/package.json](<../packages/sidebar/package.json#L8>) | 8 |
| [packages/sidebar/src/client/plugins-viewers.ts](<../packages/sidebar/src/client/plugins-viewers.ts#L42>) | 42, 51 |
| [pnpm-lock.yaml](<../pnpm-lock.yaml#L8>) | 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 298, 299, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 336, 337, 338, 339, 340, 341, 342, 343, 344, 345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 360, 361, 362, 363, 364, 365, 366, 367, 390, 391, 393, 394, 396, 397, 399, 400, 402, 403, 405, 406, 408, 409, 411, 412, 414, 415, 417, 418, 420, 421, 423, 424, 426, 427, 433, 434, 436, 437, 439, 440, 442, 443, 445, 446, 448, 449, 451, 452, 454, 455, 457, 458, 460, 461, 463, 464, 466, 467, 469, 470, 472, 473, 594, 595, 597, 598, 600, 601, 603, 604, 606, 607, 609, 610, 612, 613, 615, 616, 618, 619, 621, 622, 624, 625, 627, 628, 630, 631, 633, 634, 636, 637, 676, 677, 679, 680, 682, 683, 685, 686, 688, 689, 691, 692, 694, 695, 697, 698, 700, 701, 703, 704, 706, 707, 709, 710, 712, 713, 715, 716, 718, 719, 721, 722, 724, 725, 731, 853, 854, 4931, 4933, 4935, 4936, 4937, 4938 |
| [pnpm-workspace.yaml](<../pnpm-workspace.yaml#L8>) | 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 298, 299, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 336, 337, 338, 339, 340, 341, 342, 343, 344, 345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 360, 361, 362, 363, 364, 365, 366, 367, 368, 369 |
| [scripts/compatibility.test.mjs](<../scripts/compatibility.test.mjs#L15>) | 15 |
| [scripts/dev-setup.sh](<../scripts/dev-setup.sh#L6>) | 6, 8, 10, 12 |
| [scripts/install.py](<../scripts/install.py#L2>) | 2, 231, 468 |
| [scripts/manager.mjs](<../scripts/manager.mjs#L267>) | 267, 268 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L10>) | 10, 13, 14, 21, 42, 48, 49, 52, 53, 67 |

## Mode / 模式名

| File | All matching lines |
|---|---|
| [README.en.md](<../README.en.md#L33>) | 33 |
| [README.md](<../README.md#L33>) | 33 |
| [docs/SETUP-FOR-AGENTS.md](<SETUP-FOR-AGENTS.md#L121>) | 121, 158 |
| [docs/promo-drafts/attempt-1.stdout.md](<promo-drafts/attempt-1.stdout.md#L7>) | 7, 29, 41 |
| [docs/promo-drafts/command.sh](<promo-drafts/command.sh#L15>) | 15 |
| [docs/promo-drafts/prompt.md](<promo-drafts/prompt.md#L14>) | 14 |
| [packages/agent-teams/src/branding.ts](<../packages/agent-teams/src/branding.ts#L2>) | 2 |
| [packages/agent-teams/test/prompts.en.expected.txt](<../packages/agent-teams/test/prompts.en.expected.txt#L3>) | 3 |
| [packages/agent-teams/test/prompts.zh.expected.txt](<../packages/agent-teams/test/prompts.zh.expected.txt#L3>) | 3 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L49>) | 49 |

## Work / Direct

| File | All matching lines |
|---|---|
| [../Tandem-Core/.agents/notes/archived/architecture/2026-08-25-sparse-first-party-prompt-section-orders.md](<../../Tandem-Core/.agents/notes/archived/architecture/2026-08-25-sparse-first-party-prompt-section-orders.md#L25>) | 25 |
| [../Tandem-Core/.agents/notes/archived/architecture/2026-08-25-sparse-first-party-prompt-section-orders.zh.md](<../../Tandem-Core/.agents/notes/archived/architecture/2026-08-25-sparse-first-party-prompt-section-orders.zh.md#L25>) | 25 |
| [../Tandem-Core/.agents/notes/archived/feature/2026-08-04-claude-code-and-codex-subagent-backends.md](<../../Tandem-Core/.agents/notes/archived/feature/2026-08-04-claude-code-and-codex-subagent-backends.md#L12>) | 12, 78 |
| [../Tandem-Core/.agents/notes/implemented/feature/2026-08-05-agent-teams.md](<../../Tandem-Core/.agents/notes/implemented/feature/2026-08-05-agent-teams.md#L25>) | 25 |
| [../Tandem-Core/.agents/notes/implemented/feature/2026-10-15-deepseek-search-fetch-api.zh.md](<../../Tandem-Core/.agents/notes/implemented/feature/2026-10-15-deepseek-search-fetch-api.zh.md#L71>) | 71 |
| [../Tandem-Core/docs/persistence-catalog.md](<../../Tandem-Core/docs/persistence-catalog.md#L66>) | 66, 1001, 1008, 2875, 2879, 9795, 9805 |
| [../Tandem-Core/docs/persistence-catalog.zh.md](<../../Tandem-Core/docs/persistence-catalog.zh.md#L68>) | 68, 1003, 1010, 2877, 2881, 9797, 9807 |
| [../Tandem-Core/docs/persistence-changes/2026-11-01-prompt-modes.md](<../../Tandem-Core/docs/persistence-changes/2026-11-01-prompt-modes.md#L65>) | 65 |
| [../Tandem-Core/docs/persistence-changes/2026-11-01-prompt-modes.schema.json](<../../Tandem-Core/docs/persistence-changes/2026-11-01-prompt-modes.schema.json#L6972>) | 6972, 6974, 7047 |
| [../Tandem-Core/docs/persistence-changes/2026-11-01-prompt-modes.zh.md](<../../Tandem-Core/docs/persistence-changes/2026-11-01-prompt-modes.zh.md#L65>) | 65 |
| [../Tandem-Core/docs/persistence-schema.json](<../../Tandem-Core/docs/persistence-schema.json#L13460>) | 13460, 13462, 13535 |
| [../Tandem-Core/packages/api/session-controller/README.md](<../../Tandem-Core/packages/api/session-controller/README.md#L115>) | 115 |
| [../Tandem-Core/packages/api/session-controller/README.zh.md](<../../Tandem-Core/packages/api/session-controller/README.zh.md#L115>) | 115 |
| [../Tandem-Core/packages/api/session-controller/src/mode.ts](<../../Tandem-Core/packages/api/session-controller/src/mode.ts#L32>) | 32, 65, 75, 76, 122 |
| [../Tandem-Core/packages/api/session-controller/src/types.ts](<../../Tandem-Core/packages/api/session-controller/src/types.ts#L60>) | 60 |
| [../Tandem-Core/packages/api/session-controller/tests/mode.host.spec.ts](<../../Tandem-Core/packages/api/session-controller/tests/mode.host.spec.ts#L72>) | 72, 73, 82, 84, 86, 89, 128, 130, 139, 142 |
| [../Tandem-Core/packages/client/ui-session-mode/README.md](<../../Tandem-Core/packages/client/ui-session-mode/README.md#L30>) | 30, 32, 69, 82 |
| [../Tandem-Core/packages/client/ui-session-mode/README.zh.md](<../../Tandem-Core/packages/client/ui-session-mode/README.zh.md#L12>) | 12, 30, 32, 69, 81, 82 |
| [../Tandem-Core/packages/client/ui-session-mode/src/client/locales.ts](<../../Tandem-Core/packages/client/ui-session-mode/src/client/locales.ts#L8>) | 8, 9, 16, 17 |
| [../Tandem-Core/packages/client/ui-session-mode/tests/session-mode-control.client.spec.tsx](<../../Tandem-Core/packages/client/ui-session-mode/tests/session-mode-control.client.spec.tsx#L56>) | 56, 57, 65, 66, 87 |
| [../Tandem-Core/packages/core/session/src/known-event-types.ts](<../../Tandem-Core/packages/core/session/src/known-event-types.ts#L64>) | 64 |
| [../Tandem-Core/packages/subagent/subagent/tests/__snapshots__/mode-continuity.host.spec.ts.snap](<../../Tandem-Core/packages/subagent/subagent/tests/__snapshots__/mode-continuity.host.spec.ts.snap#L70>) | 70, 94, 101 |
| [../Tandem-Core/packages/subagent/subagent/tests/continuity.spec.ts](<../../Tandem-Core/packages/subagent/subagent/tests/continuity.spec.ts#L147>) | 147 |
| [../Tandem-Core/packages/subagent/subagent/tests/mode-continuity.host.spec.ts](<../../Tandem-Core/packages/subagent/subagent/tests/mode-continuity.host.spec.ts#L64>) | 64, 99, 153 |
| [../Tandem-Core/snapshots/web/failed-input-retry/ui.expected.md](<../../Tandem-Core/snapshots/web/failed-input-retry/ui.expected.md#L23>) | 23 |
| [README.en.md](<../README.en.md#L33>) | 33 |
| [README.md](<../README.md#L33>) | 33 |
| [docs/SETUP-FOR-AGENTS.md](<SETUP-FOR-AGENTS.md#L121>) | 121 |
| [docs/agent-teams/README.md](<agent-teams/README.md#L22>) | 22 |
| [docs/agent-teams/RELEASE.md](<agent-teams/RELEASE.md#L31>) | 31 |
| [docs/promo-drafts/attempt-1.stdout.md](<promo-drafts/attempt-1.stdout.md#L7>) | 7, 19, 29, 41, 57, 89 |
| [docs/promo-drafts/command.sh](<promo-drafts/command.sh#L15>) | 15 |
| [docs/promo-drafts/prompt.md](<promo-drafts/prompt.md#L14>) | 14 |
| [packages/agent-teams/README.md](<../packages/agent-teams/README.md#L18>) | 18, 108 |
| [packages/agent-teams/src/branding.ts](<../packages/agent-teams/src/branding.ts#L3>) | 3, 4 |
| [packages/agent-teams/src/prompt-guides.ts](<../packages/agent-teams/src/prompt-guides.ts#L1>) | 1, 24, 25 |
| [packages/agent-teams/test/loader.test.ts](<../packages/agent-teams/test/loader.test.ts#L143>) | 143, 570 |
| [packages/agent-teams/test/prompts.en.expected.txt](<../packages/agent-teams/test/prompts.en.expected.txt#L7>) | 7, 8, 10, 16 |
| [packages/agent-teams/test/prompts.zh.expected.txt](<../packages/agent-teams/test/prompts.zh.expected.txt#L7>) | 7, 8, 10, 16 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L11>) | 11, 50, 61 |

## npm scope / 包名

| File | All matching lines |
|---|---|
| [../Tandem-Core/package.json](<../../Tandem-Core/package.json#L2>) | 2 |
| [docs/MANIFEST.md](<MANIFEST.md#L12>) | 12 |
| [docs/SMOKE-LOCAL.md](<SMOKE-LOCAL.md#L33>) | 33 |
| [docs/agent-teams/README.md](<agent-teams/README.md#L5>) | 5 |
| [docs/agent-teams/RELEASE.md](<agent-teams/RELEASE.md#L3>) | 3 |
| [docs/sidebar/FORK.md](<sidebar/FORK.md#L9>) | 9, 10, 11, 45, 58 |
| [docs/sidebar/README.en.md](<sidebar/README.en.md#L19>) | 19, 20, 21, 23, 33, 34, 35, 59, 60, 61 |
| [docs/sidebar/README.md](<sidebar/README.md#L19>) | 19, 20, 21, 23, 33, 34, 35, 59, 60, 61 |
| [manifest.example.json](<../manifest.example.json#L9>) | 9, 28, 36, 45, 54 |
| [manifest.lock.json](<../manifest.lock.json#L9>) | 9, 48, 56, 65, 74 |
| [package.json](<../package.json#L2>) | 2 |
| [packages/agent-teams-contract-tests/package.json](<../packages/agent-teams-contract-tests/package.json#L2>) | 2, 22, 23, 24 |
| [packages/agent-teams-contract-tests/test/A01.authorization.test.ts](<../packages/agent-teams-contract-tests/test/A01.authorization.test.ts#L3>) | 3, 4 |
| [packages/agent-teams-contract-tests/test/A02.authorization.test.ts](<../packages/agent-teams-contract-tests/test/A02.authorization.test.ts#L3>) | 3 |
| [packages/agent-teams-contract-tests/test/A03.migration.test.ts](<../packages/agent-teams-contract-tests/test/A03.migration.test.ts#L3>) | 3 |
| [packages/agent-teams-contract-tests/test/A04.authorization.test.ts](<../packages/agent-teams-contract-tests/test/A04.authorization.test.ts#L3>) | 3 |
| [packages/agent-teams-contract-tests/test/A05.validation.test.ts](<../packages/agent-teams-contract-tests/test/A05.validation.test.ts#L3>) | 3, 4 |
| [packages/agent-teams-contract-tests/test/A06.migration.test.ts](<../packages/agent-teams-contract-tests/test/A06.migration.test.ts#L3>) | 3, 4 |
| [packages/agent-teams-contract-tests/test/U02.degraded-display.test.ts](<../packages/agent-teams-contract-tests/test/U02.degraded-display.test.ts#L3>) | 3 |
| [packages/agent-teams-contract-tests/test/fixtures.ts](<../packages/agent-teams-contract-tests/test/fixtures.ts#L5>) | 5, 6 |
| [packages/agent-teams-contracts/package.json](<../packages/agent-teams-contracts/package.json#L2>) | 2 |
| [packages/agent-teams-fake-provider/package.json](<../packages/agent-teams-fake-provider/package.json#L2>) | 2, 21 |
| [packages/agent-teams-fake-provider/src/classify.ts](<../packages/agent-teams-fake-provider/src/classify.ts#L9>) | 9 |
| [packages/agent-teams-fake-provider/src/fake-provider.ts](<../packages/agent-teams-fake-provider/src/fake-provider.ts#L20>) | 20 |
| [packages/agent-teams-logic/package.json](<../packages/agent-teams-logic/package.json#L2>) | 2, 21 |
| [packages/agent-teams-logic/src/authorization.ts](<../packages/agent-teams-logic/src/authorization.ts#L18>) | 18 |
| [packages/agent-teams-logic/src/migration.ts](<../packages/agent-teams-logic/src/migration.ts#L18>) | 18 |
| [packages/agent-teams-logic/src/runtime-display.ts](<../packages/agent-teams-logic/src/runtime-display.ts#L9>) | 9 |
| [packages/agent-teams-logic/test/migration.test.ts](<../packages/agent-teams-logic/test/migration.test.ts#L3>) | 3 |
| [packages/agent-teams/README.md](<../packages/agent-teams/README.md#L5>) | 5 |
| [packages/agent-teams/cordis.patch.yml](<../packages/agent-teams/cordis.patch.yml#L3>) | 3 |
| [packages/agent-teams/package.json](<../packages/agent-teams/package.json#L2>) | 2 |
| [packages/agent-teams/scripts/build.mjs](<../packages/agent-teams/scripts/build.mjs#L5>) | 5 |
| [packages/sidebar-audio/README.md](<../packages/sidebar-audio/README.md#L1>) | 1, 3, 10, 25 |
| [packages/sidebar-audio/UPSTREAM.md](<../packages/sidebar-audio/UPSTREAM.md#L5>) | 5 |
| [packages/sidebar-audio/cordis.patch.yml](<../packages/sidebar-audio/cordis.patch.yml#L3>) | 3 |
| [packages/sidebar-audio/package.json](<../packages/sidebar-audio/package.json#L2>) | 2, 4, 76, 84, 96 |
| [packages/sidebar-audio/src/client/index.tsx](<../packages/sidebar-audio/src/client/index.tsx#L17>) | 17, 19, 40 |
| [packages/sidebar-audio/src/index.ts](<../packages/sidebar-audio/src/index.ts#L4>) | 4 |
| [packages/sidebar-audio/tests/client-register.spec.ts](<../packages/sidebar-audio/tests/client-register.spec.ts#L3>) | 3 |
| [packages/sidebar-audio/tsdown.config.ts](<../packages/sidebar-audio/tsdown.config.ts#L15>) | 15 |
| [packages/sidebar-video/README.md](<../packages/sidebar-video/README.md#L1>) | 1, 3, 10, 25 |
| [packages/sidebar-video/client.js](<../packages/sidebar-video/client.js#L14>) | 14 |
| [packages/sidebar-video/cordis.patch.yml](<../packages/sidebar-video/cordis.patch.yml#L5>) | 5, 8, 15 |
| [packages/sidebar-video/index.js](<../packages/sidebar-video/index.js#L6>) | 6, 181 |
| [packages/sidebar-video/package.json](<../packages/sidebar-video/package.json#L2>) | 2, 4 |
| [packages/sidebar-video/test/client.test.mjs](<../packages/sidebar-video/test/client.test.mjs#L8>) | 8 |
| [packages/sidebar/README.md](<../packages/sidebar/README.md#L1>) | 1, 10, 19 |
| [packages/sidebar/README_ZH.md](<../packages/sidebar/README_ZH.md#L1>) | 1, 10, 19 |
| [packages/sidebar/cordis.patch.yml](<../packages/sidebar/cordis.patch.yml#L1>) | 1, 6, 9, 24, 31, 41, 42 |
| [packages/sidebar/docs/external-plugin-guide.md](<../packages/sidebar/docs/external-plugin-guide.md#L1>) | 1, 81, 93, 96, 101, 117, 120, 129, 132, 140, 484, 1113, 1118, 1119, 1195, 1199, 1208, 1287 |
| [packages/sidebar/package.json](<../packages/sidebar/package.json#L2>) | 2 |
| [packages/sidebar/scripts/install.ps1](<../packages/sidebar/scripts/install.ps1#L2>) | 2, 5, 46, 100, 102, 104, 193 |
| [packages/sidebar/scripts/install.sh](<../packages/sidebar/scripts/install.sh#L3>) | 3, 6, 34, 35, 43, 61, 99, 101, 103, 187 |
| [packages/sidebar/src/client/plugins-tabs.ts](<../packages/sidebar/src/client/plugins-tabs.ts#L34>) | 34, 45, 56, 65, 74, 83, 94, 101, 110, 119, 162, 171, 181, 190, 199, 208, 218, 231 |
| [packages/sidebar/src/client/plugins-viewers.ts](<../packages/sidebar/src/client/plugins-viewers.ts#L40>) | 40, 44, 49, 53 |
| [packages/sidebar/src/context-types.ts](<../packages/sidebar/src/context-types.ts#L879>) | 879, 886 |
| [packages/sidebar/src/index.ts](<../packages/sidebar/src/index.ts#L96>) | 96, 1172 |
| [packages/sidebar/tests/e2e/native-reload.e2e.ts](<../packages/sidebar/tests/e2e/native-reload.e2e.ts#L46>) | 46 |
| [packages/sidebar/tests/fixtures/aggregate-better-sidebar/cordis.patch.yml](<../packages/sidebar/tests/fixtures/aggregate-better-sidebar/cordis.patch.yml#L7>) | 7 |
| [packages/sidebar/tests/git-suggest-route.spec.ts](<../packages/sidebar/tests/git-suggest-route.spec.ts#L207>) | 207 |
| [packages/sidebar/tests/plugin-list.spec.ts](<../packages/sidebar/tests/plugin-list.spec.ts#L30>) | 30 |
| [packages/sidebar/tests/smoke.spec.ts](<../packages/sidebar/tests/smoke.spec.ts#L1654>) | 1654, 1724, 1960 |
| [packages/sidebar/tsdown.config.ts](<../packages/sidebar/tsdown.config.ts#L2>) | 2, 7, 121, 188, 218, 350 |
| [pnpm-lock.yaml](<../pnpm-lock.yaml#L504>) | 504, 507, 510, 518, 524, 856 |
| [scripts/agent-teams/smoke.mjs](<../scripts/agent-teams/smoke.mjs#L21>) | 21, 69 |
| [scripts/compatibility.test.mjs](<../scripts/compatibility.test.mjs#L10>) | 10 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L12>) | 12, 51 |
| [scripts/probe-installed.mjs](<../scripts/probe-installed.mjs#L42>) | 42 |
| [scripts/test_install.py](<../scripts/test_install.py#L59>) | 59 |

## Repositories / 仓库

| File | All matching lines |
|---|---|
| [.github/workflows/installer-static-draft.yml](<../.github/workflows/installer-static-draft.yml#L68>) | 68 |
| [README.en.md](<../README.en.md#L3>) | 3, 61, 64 |
| [README.md](<../README.md#L3>) | 3, 61, 64 |
| [config.example/README.md](<../config.example/README.md#L19>) | 19, 24 |
| [docs/ARCHITECTURE.md](<ARCHITECTURE.md#L29>) | 29, 35, 41 |
| [docs/INSTALL-CORE.md](<INSTALL-CORE.md#L3>) | 3 |
| [docs/VERIFY-PLATFORMS.md](<VERIFY-PLATFORMS.md#L25>) | 25, 79 |
| [docs/agent-teams/README.md](<agent-teams/README.md#L91>) | 91 |
| [docs/promo-drafts/README.md](<promo-drafts/README.md#L29>) | 29 |
| [docs/promo-drafts/attempt-1.stdout.md](<promo-drafts/attempt-1.stdout.md#L52>) | 52, 59, 66, 77, 84, 91 |
| [docs/promo-drafts/command.sh](<promo-drafts/command.sh#L13>) | 13, 14 |
| [docs/promo-drafts/prompt.md](<promo-drafts/prompt.md#L12>) | 12, 13 |
| [docs/sidebar/README.en.md](<sidebar/README.en.md#L49>) | 49 |
| [docs/sidebar/README.md](<sidebar/README.md#L49>) | 49 |
| [manifest.example.json](<../manifest.example.json#L12>) | 12, 31, 39, 48, 57 |
| [manifest.lock.json](<../manifest.lock.json#L12>) | 12, 37, 51, 59, 68, 77 |
| [packages/agent-teams/README.md](<../packages/agent-teams/README.md#L83>) | 83 |
| [packages/sidebar-audio/README.md](<../packages/sidebar-audio/README.md#L3>) | 3 |
| [packages/sidebar-audio/package.json](<../packages/sidebar-audio/package.json#L12>) | 12 |
| [packages/sidebar-video/README.md](<../packages/sidebar-video/README.md#L3>) | 3 |
| [packages/sidebar-video/package.json](<../packages/sidebar-video/package.json#L33>) | 33, 36, 39 |
| [packages/sidebar/README.md](<../packages/sidebar/README.md#L5>) | 5 |
| [packages/sidebar/README_ZH.md](<../packages/sidebar/README_ZH.md#L5>) | 5 |
| [packages/sidebar/package.json](<../packages/sidebar/package.json#L8>) | 8 |
| [packages/sidebar/src/client/plugins-viewers.ts](<../packages/sidebar/src/client/plugins-viewers.ts#L42>) | 42, 51 |
| [pnpm-lock.yaml](<../pnpm-lock.yaml#L8>) | 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 298, 299, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 336, 337, 338, 339, 340, 341, 342, 343, 344, 345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 360, 361, 362, 363, 364, 365, 366, 367, 390, 391, 393, 394, 396, 397, 399, 400, 402, 403, 405, 406, 408, 409, 411, 412, 414, 415, 417, 418, 420, 421, 423, 424, 426, 427, 433, 434, 436, 437, 439, 440, 442, 443, 445, 446, 448, 449, 451, 452, 454, 455, 457, 458, 460, 461, 463, 464, 466, 467, 469, 470, 472, 473, 594, 595, 597, 598, 600, 601, 603, 604, 606, 607, 609, 610, 612, 613, 615, 616, 618, 619, 621, 622, 624, 625, 627, 628, 630, 631, 633, 634, 636, 637, 676, 677, 679, 680, 682, 683, 685, 686, 688, 689, 691, 692, 694, 695, 697, 698, 700, 701, 703, 704, 706, 707, 709, 710, 712, 713, 715, 716, 718, 719, 721, 722, 724, 725, 853, 854, 4933, 4935, 4936, 4937, 4938 |
| [pnpm-workspace.yaml](<../pnpm-workspace.yaml#L10>) | 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 298, 299, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 336, 337, 338, 339, 340, 341, 342, 343, 344, 345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 360, 361, 362, 363, 364, 365, 366, 367, 368, 369 |
| [scripts/compatibility.test.mjs](<../scripts/compatibility.test.mjs#L15>) | 15 |
| [scripts/dev-setup.sh](<../scripts/dev-setup.sh#L6>) | 6 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L13>) | 13, 52 |

## Install root / 安装目录

| File | All matching lines |
|---|---|
| [../Tandem-Core/docs/INSTALL-CORE.md](<../../Tandem-Core/docs/INSTALL-CORE.md#L21>) | 21 |
| [.github/workflows/installer-static-draft.yml](<../.github/workflows/installer-static-draft.yml#L118>) | 118, 128, 129, 131, 142, 147, 148, 151, 152, 153, 167, 180, 185 |
| [config.example/README.md](<../config.example/README.md#L36>) | 36 |
| [config.example/dsh.example.json](<../config.example/dsh.example.json#L3>) | 3, 4 |
| [docs/ARCHITECTURE.md](<ARCHITECTURE.md#L25>) | 25 |
| [docs/INSTALL-CORE.md](<INSTALL-CORE.md#L19>) | 19, 33 |
| [docs/SETUP-FOR-AGENTS.md](<SETUP-FOR-AGENTS.md#L48>) | 48, 49, 50, 52, 73, 83, 91, 132, 156 |
| [docs/VERIFY-PLATFORMS.md](<VERIFY-PLATFORMS.md#L10>) | 10, 38, 44, 45, 48, 53, 107 |
| [scripts/Install.ps1](<../scripts/Install.ps1#L15>) | 15, 48 |
| [scripts/Run.ps1](<../scripts/Run.ps1#L9>) | 9, 13 |
| [scripts/Start.command](<../scripts/Start.command#L8>) | 8, 9 |
| [scripts/Stop.command](<../scripts/Stop.command#L8>) | 8, 9 |
| [scripts/install.py](<../scripts/install.py#L470>) | 470 |
| [scripts/install.sh](<../scripts/install.sh#L8>) | 8, 44 |
| [scripts/manager.mjs](<../scripts/manager.mjs#L15>) | 15, 27 |
| [scripts/manager.test.mjs](<../scripts/manager.test.mjs#L33>) | 33, 293 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L14>) | 14, 53, 54 |
| [scripts/probe-installed.mjs](<../scripts/probe-installed.mjs#L6>) | 6, 7 |
| [scripts/smoke-local.sh](<../scripts/smoke-local.sh#L18>) | 18, 23, 24, 45, 52, 54, 55, 57, 58 |
| [scripts/start.sh](<../scripts/start.sh#L8>) | 8, 12 |
| [scripts/stop.sh](<../scripts/stop.sh#L8>) | 8, 12 |
| [scripts/verify-posix-lifecycle.mjs](<../scripts/verify-posix-lifecycle.mjs#L27>) | 27, 58, 69, 70, 79 |

## Environment / 环境变量

| File | All matching lines |
|---|---|
| [../Tandem-Core/docs/PACKAGE-CORE.md](<../../Tandem-Core/docs/PACKAGE-CORE.md#L9>) | 9, 12 |
| [../Tandem-Core/scripts/package-core.py](<../../Tandem-Core/scripts/package-core.py#L26>) | 26, 99 |
| [../Tandem-Core/scripts/smoke-core.mjs](<../../Tandem-Core/scripts/smoke-core.mjs#L17>) | 17 |
| [.github/workflows/installer-static-draft.yml](<../.github/workflows/installer-static-draft.yml#L118>) | 118, 128, 129, 131, 142, 147, 148, 151, 152, 153, 166, 167, 168, 180, 184, 185 |
| [config.example/README.md](<../config.example/README.md#L36>) | 36 |
| [docs/ARCHITECTURE.md](<ARCHITECTURE.md#L25>) | 25 |
| [docs/SETUP-FOR-AGENTS.md](<SETUP-FOR-AGENTS.md#L52>) | 52, 73, 74, 75, 76, 77, 78, 83, 84, 85, 91, 132, 142, 145, 156 |
| [docs/VERIFY-PLATFORMS.md](<VERIFY-PLATFORMS.md#L10>) | 10, 12, 13, 38, 44, 45, 48, 53, 79, 99, 107, 118 |
| [scripts/Install.ps1](<../scripts/Install.ps1#L15>) | 15, 48 |
| [scripts/Run.ps1](<../scripts/Run.ps1#L9>) | 9, 13 |
| [scripts/Start.command](<../scripts/Start.command#L8>) | 8, 9 |
| [scripts/Stop.command](<../scripts/Stop.command#L8>) | 8, 9 |
| [scripts/dev-setup.sh](<../scripts/dev-setup.sh#L4>) | 4 |
| [scripts/install.sh](<../scripts/install.sh#L8>) | 8, 44 |
| [scripts/manager.mjs](<../scripts/manager.mjs#L15>) | 15, 106, 310, 323, 330, 331, 390, 393, 398, 399, 516 |
| [scripts/manager.test.mjs](<../scripts/manager.test.mjs#L33>) | 33, 168, 174, 175, 184, 293 |
| [scripts/naming-inventory.py](<../scripts/naming-inventory.py#L14>) | 14, 53, 54 |
| [scripts/probe-installed.mjs](<../scripts/probe-installed.mjs#L6>) | 6, 7 |
| [scripts/smoke-local.sh](<../scripts/smoke-local.sh#L18>) | 18, 23, 24, 45, 52, 54, 55, 57, 58 |
| [scripts/start.sh](<../scripts/start.sh#L8>) | 8, 12 |
| [scripts/stop.sh](<../scripts/stop.sh#L8>) | 8, 12 |
| [scripts/verify-posix-lifecycle.mjs](<../scripts/verify-posix-lifecycle.mjs#L27>) | 27, 58, 59, 60, 69, 70, 79 |

## Artifact / 产物名

| File | All matching lines |
|---|---|
| [../Tandem-Core/.github/workflows/tandem-core.yml](<../../Tandem-Core/.github/workflows/tandem-core.yml#L96>) | 96, 97, 104, 107, 109, 110 |
| [../Tandem-Core/README.md](<../../Tandem-Core/README.md#L11>) | 11 |
| [../Tandem-Core/README.zh.md](<../../Tandem-Core/README.zh.md#L11>) | 11 |
| [../Tandem-Core/audit.allowlist.json](<../../Tandem-Core/audit.allowlist.json#L11564>) | 11564, 11571, 11578, 11585, 11592, 11599, 11606, 11613, 11620, 11627, 11634, 11641, 11648, 11655, 11662, 11669, 11676, 11683, 11690, 11697, 11704, 11711, 11718, 11725, 11732, 11739, 11746, 11753, 11760, 11767, 11774, 11781, 11788, 11795, 11802, 11809, 11816, 11823, 11830, 11837, 11844, 11851, 11858, 11865, 11872, 11879, 11886, 11893, 11900, 11907, 11914, 11921, 11928, 11935, 11942, 11949, 11956, 11963, 11970, 11977, 11984, 11991, 11998, 12005, 12012, 12019, 12026, 12033, 12040, 12047, 12054, 12061, 12068, 12075, 12082, 12089, 12096, 12103, 12110, 12117, 12124, 12131, 12138, 12145, 12152, 12159, 12166, 12173, 12180, 12187, 12194, 12201, 12208, 12215, 12222, 12229, 12236, 12243, 12250, 12257, 12264, 12271, 12278, 12285, 12292, 12299, 12306, 12313, 12320, 12327, 12334, 12341, 12348, 12355, 12362, 12369, 12376, 12383, 12390, 12397, 12404, 12411, 12418, 12425, 12432, 12439, 12446, 12453, 12460, 12467, 12474, 12481, 12488, 12495, 12502, 12509, 12516, 12523, 12530, 12537, 12544, 12551, 12558, 12565, 12572, 12579, 12586, 12593, 12600, 12607, 12614, 12621, 12628, 12635, 12642, 12649, 12656, 12663, 12670, 12677, 12684, 12691, 12698, 12705, 12712, 12719, 12726, 12733, 12740, 12747, 12754, 12761, 12768, 12775, 12782, 12789, 12796, 12803, 12810, 12817, 12824, 12831, 12838, 12845, 12852, 12859, 12866, 12873, 12880, 12887, 12894, 12901, 12908, 12915, 12922, 12929, 12936, 12943, 12950, 12957, 12964, 12971, 12978, 12985, 12992, 12999, 13006, 13013, 13020, 13027, 13034, 13041, 13048, 13055, 13062, 13069, 13076, 13083, 13090, 13097, 13104, 13111, 13118, 13125, 13132, 13139, 13146, 13153, 13160, 13167, 13174, 13181, 13188, 13195, 13202, 13209, 13216, 13223, 13230, 13237, 13244, 13251, 13258, 13265, 13272, 13279, 13286, 13293, 13300, 13307, 13314, 13321, 13328, 13335, 13342, 13349, 13356, 13363, 13370, 13377, 13384, 13391, 13398, 13405, 13412, 13419, 13426, 13433, 13440, 13447, 13454, 13461, 13468, 13475, 13482, 13489, 13496, 13503, 13510, 13517, 13524, 13531, 13538, 13545, 13552, 13559, 13566, 13573, 13580, 13587, 13594, 13601, 13608, 13615, 13622, 13629, 13636, 13643, 13650, 13657, 13664, 13671, 13678, 13685, 13692, 13699, 13706, 13713, 13720, 13727, 13734, 13741, 13748, 13755, 13762, 13769, 13776, 13783, 13790, 13797, 13804, 13811, 13818, 13825, 13832, 13839, 13846, 13853, 13860, 13867, 13874, 13881, 13888, 13895, 13902, 13909, 13916, 13923, 13930, 13937, 13944, 13951, 13958, 13965, 13972, 13979, 13986, 13993, 14000, 14007, 14014, 14021, 14028, 14035, 14042, 14049, 14056, 14063, 14070, 14077, 14084, 14091, 14098, 14105, 14112, 14119, 14126, 14133, 14140, 14147, 14154, 14161, 14168, 14175, 14182, 14189, 14196, 14203, 14210, 14217, 14224, 14231, 14238, 14245, 14252, 14259, 14266, 14273, 14280, 14287, 14294, 14301, 14308, 14315, 14322, 14329, 14336, 14343, 14350, 14357, 14364, 14371, 14378, 14385, 14392, 14399, 14406, 14413, 14420, 14427, 14434, 14441, 14448, 14455, 14462, 14469, 14476, 14483, 14490, 14497, 14504, 14511, 14518, 14525, 14532, 14539, 14546, 14553, 14560, 14567, 14574, 14581, 14588, 14595, 14602, 14609, 14616, 14623, 14630, 14637, 14644, 14651, 14658, 14665, 14672, 14679, 14686, 14693, 14700, 14707, 14714, 14721, 14728, 14735, 14742, 14749, 14756, 14763, 14770, 14777, 14784, 14791, 14798, 14805, 14812, 14819, 14826, 14833, 14840, 14846, 14852, 14858, 14864, 14870, 14876, 14882, 14888, 14894, 14900, 14906, 14912, 14918, 14924, 14930, 14936, 14942, 14948, 14954, 14960, 14966, 14972, 14978, 14984, 14990, 14996, 15002, 15008, 15014, 15020, 15026, 15032, 15038, 15044, 15050, 15056, 15062, 15068, 15074, 15080, 15086, 15092, 15098, 15104, 15110, 15116, 15122, 15128, 15134, 15140, 15146, 15152, 15158, 15164, 15170, 15176, 15182, 15188, 15194, 15200, 15206, 15212, 15218, 15224, 15230, 15236, 15242, 15248, 15254, 15260, 15266, 15272, 15278, 15284, 15290, 15296, 15302, 15308, 15314, 15320, 15326, 15332, 15338, 15344, 15350, 15356, 15362, 15368, 15374, 15380, 15386, 15392, 15398, 15404, 15410, 15416, 15422, 15428, 15434, 15440, 15446, 15452, 15458, 15464, 15470, 15476, 15482, 15488, 15494, 15500, 15506, 15512, 15518, 15524, 15530, 15536, 15542, 15548, 15554, 15560, 15566, 15572, 15578, 15584, 15590, 15596, 15602, 15608, 15614, 15620, 15626, 15632, 15638, 15644, 15650, 15656, 15662, 15668, 15674, 15680, 15686, 15692, 15698, 15704, 15710, 15716, 15722, 15728, 15734, 15740, 15746, 15752, 15758, 16071, 16091, 16129, 16136 |
| [../Tandem-Core/docs/INSTALL-CORE.md](<../../Tandem-Core/docs/INSTALL-CORE.md#L5>) | 5, 7 |
| [../Tandem-Core/docs/TANDEM-CORE-RESULT.md](<../../Tandem-Core/docs/TANDEM-CORE-RESULT.md#L5>) | 5, 6 |
| [../Tandem-Core/scripts/smoke-core.mjs](<../../Tandem-Core/scripts/smoke-core.mjs#L18>) | 18, 88, 96 |
| [../Tandem-Core/scripts/smoke-core.py](<../../Tandem-Core/scripts/smoke-core.py#L8>) | 8 |
| [README.en.md](<../README.en.md#L19>) | 19 |
| [README.md](<../README.md#L19>) | 19 |
| [audit.allowlist.json](<../audit.allowlist.json#L1874>) | 1874, 1879, 1914, 2023, 2028, 2131, 2136 |
| [docs/INSTALL-CORE.md](<INSTALL-CORE.md#L9>) | 9, 10 |
| [docs/REVIEW.md](<REVIEW.md#L21>) | 21 |
| [docs/VERIFY-PLATFORMS.md](<VERIFY-PLATFORMS.md#L14>) | 14, 25, 26, 27, 28, 29, 81 |
| [docs/agent-teams/AUDIT.md](<agent-teams/AUDIT.md#L7>) | 7 |
| [docs/agent-teams/README.md](<agent-teams/README.md#L12>) | 12 |
| [docs/agent-teams/RELEASE.md](<agent-teams/RELEASE.md#L7>) | 7 |
| [docs/assets/README.md](<assets/README.md#L9>) | 9, 10, 29 |
| [docs/sidebar/README.en.md](<sidebar/README.en.md#L39>) | 39 |
| [docs/sidebar/README.md](<sidebar/README.md#L39>) | 39 |
| [manifest.example.json](<../manifest.example.json#L11>) | 11, 12, 14, 30, 31, 38, 39, 47, 48, 56, 57 |
| [manifest.lock.json](<../manifest.lock.json#L11>) | 11, 12, 14, 36, 37, 50, 51, 58, 59, 67, 68, 76, 77 |
| [packages/agent-teams/README.md](<../packages/agent-teams/README.md#L12>) | 12 |
| [scripts/manager.mjs](<../scripts/manager.mjs#L102>) | 102, 264, 529 |
| [scripts/manager.test.mjs](<../scripts/manager.test.mjs#L14>) | 14, 265 |
| [scripts/prepare-installer-ci.cjs](<../scripts/prepare-installer-ci.cjs#L16>) | 16 |
| [scripts/prepare-installer-ci.test.mjs](<../scripts/prepare-installer-ci.test.mjs#L18>) | 18 |
| [scripts/verify-posix-lifecycle.mjs](<../scripts/verify-posix-lifecycle.mjs#L74>) | 74 |
