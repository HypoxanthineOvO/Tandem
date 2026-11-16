# Local Tandem integration delivery

## Repositories and source identities

The new main repository is `oss/Tandem`; its initial commit is a single source snapshot. The separate local clone is `oss/Tandem-Core`, commit `1f309f4c7b3bab977a01c9ff72e626a1315afff6`. Read the main snapshot hash with `git rev-parse HEAD`; it cannot be embedded in its own commit. No GitHub push or remote edit was performed. Existing source repositories and their histories remain in place.

| Imported source | Source commit |
|---|---|
| Hypo-DSH | `36713283a59d7759531671f384fbb6e05cef6236` |
| Hypo-DSH-AgentTeams | `cc82c1e7bdece1d383c219976074577b0add4da2` |
| Hypo-DSH-Sidebar | `00fc31b97a9d92d3ae1a5e880fea87095a2c3dd7` |
| Hypo-DSH-Core | `d6e2fdfc05a24d6bfacdf3181a72e418dbfee444` |

The small publication-template fixture required by the imported audit regressions is included under `tools/audit/fixtures/template`, so those tests no longer require the external sibling template directory. The source template remains unchanged.

## Two-level directory map

```text
Tandem/
├── packages/
│   ├── agent-teams/                 installable plugin
│   ├── agent-teams-logic/           pure routing/migration
│   ├── agent-teams-contracts/
│   ├── agent-teams-contract-tests/
│   ├── agent-teams-fake-provider/
│   ├── sidebar/
│   ├── sidebar-audio/
│   └── sidebar-video/
├── scripts/
│   ├── agent-teams/                 imported development/smoke helpers
│   └── installer, manager, pack, manifest, naming and smoke scripts
├── tools/
│   └── audit/
├── docs/
│   ├── agent-teams/                 includes original LICENSE and NOTICE
│   ├── sidebar/                     includes original LICENSE, NOTICE and FORK
│   └── assets/                      final media and existing README images
├── config.example/
├── .github/
│   └── workflows/
├── artifacts/                       ignored local builds and validation evidence
├── package.json, pnpm-workspace.yaml, pnpm-lock.yaml
├── brand.json, manifest.lock.json, manifest.example.json
└── thin root install/start/stop and desktop launchers

Tandem-Core/
├── apps/                            cli, web, desktop
├── packages/                        retained upstream framework groups
├── vendor/                          retained Cordis sources
├── native/                          system addon
├── scripts/                         includes package-core.py
├── docs/                            includes TANDEM-PATCHES.md and KNOWN-ISSUES.md
├── artifacts/                       ignored new platform archive
└── upstream metadata, licenses, workspace and build configuration
```

There is one pnpm workspace in Tandem, containing eight direct package children, and one lockfile. Core is not a member; development overrides reference the sibling Core checkout. React and its types are unified on the Core/Sidebar React 18 baseline; AgentTeams accepts React 18 or 19. Build before typecheck because Audio consumes Sidebar's emitted declarations. See [ARCHITECTURE.md](ARCHITECTURE.md). Providers and proxy are reserved only in that document; no empty packages exist.

## Naming and preservation

[NAMING.md](NAMING.md) lists definitions and all current source-file/line references for the product, preset, Work/Direct modes, npm scope, repositories, install directories, environment variables and artifact names. [MIGRATION-RENAMES.json](MIGRATION-RENAMES.json) records the exact original tracked-text inventory:

| Source | Files with former name | Occurrences |
|---|---:|---:|
| Umbrella | 24 | 169 |
| AgentTeams | 14 | 37 |
| Sidebar | 42 | 200 |
| Core | 10 | 640 |
| Total | 90 | 1046 |

These are original-text occurrence counts, including the original audit inventory, not a claim that each occurrence required a distinct code change. The current source tree retains the former spelling only in the frozen-media explanation and the exact original patch-document filename in migration statistics. Git history and binary pixels/audio retain their original content intentionally. No old-scope import or old environment alias remains in current code.

All 20 protected `plugin:agent-teams/*` and `agentTeams.*` identifiers have identical sets before and after migration. AgentTeams client files are byte-identical to the source except for the one plugin-name literal in `src/client/index.ts`; no client logic or interface review fix is included.

Audio now declares `>=0.2.1-rc.2 <0.3.0` in both top-level `engines.dsh` (which Core actually reads) and the mirrored nested metadata. A regression invokes the actual Core compatibility evaluator with `includePrerelease: true`. This range intentionally also admits `0.3.0-rc.1`; it rejects stable `0.3.0`. See NAMING for the exact examples and optional stricter prerelease cutoff.

The two final v2 promotional videos and six v2 posters are byte-identical to the supplied final versions, with renamed filenames. Three original README images are also retained. No v1 media, render source, audio stems, checks, frames or build trees were copied. The frozen images/videos still need visual rebranding; see [assets/README.md](assets/README.md).

## Artifacts and SHA-256

Artifacts are in the main repository's ignored `artifacts/` directory. The Core original is also under `Tandem-Core/artifacts/tandem-local-20261115/`; it does not overwrite any old frozen archive.

| Artifact | SHA-256 |
|---|---|
| `tandem-core-0.1.0-linux-x64.tar.gz` | `e59403991d6a7c78a4e078b65fc090e2b7d86d15b0a901e0f87f29368ec88572` |
| `tandem-dsh-agent-teams-0.1.0.tgz` | `cb79ad393d87b143012cf582c0e624aaba4d5dba7eb48f2058b5295c231cbc4d` |
| `tandem-dsh-sidebar-0.1.0.tgz` | `e2cf54d097660f82907bacf5d8c74cca7a3dd6dbd2d47d2dcdf485853b0cbf73` |
| `tandem-dsh-sidebar-audio-0.1.0.tgz` | `f40f3eab91ad724a84f3deed9c3a2b2c90286554274a992fa2157010432f580b` |
| `tandem-dsh-sidebar-video-0.1.0.tgz` | `de2d36c45e61cafbb2a17d1f1a78d43a6c0d0c5462357eb5cb774308e08365b9` |

The manifest uses `@tandem-dsh/*`, `tandem-*` component names, and these exact hashes, including its linux-x64 platform entry. Expected Core Release URLs target `HypoxanthineOvO/Tandem-Core`; all plugin Release URLs target `HypoxanthineOvO/Tandem`. URLs are future publication locations, not evidence of a public release. There are four plugin tgz files: AgentTeams plus Sidebar's three packages.

## Verification commands and outcomes

Commands are run from the relevant new repository. Full local logs are retained under `artifacts/validation/` in Tandem and are not committed source files.

| Repository | Command | Exit/result |
|---|---|---|
| Core | `pnpm install --frozen-lockfile --ignore-scripts` | 0; fresh dependencies, no copied node_modules |
| Core | `pnpm run typecheck` | 0; 5 compiler gates passed |
| Core | `pnpm run build` | 0; 10 build/check gates passed |
| Core | `TANDEM_ARTIFACT_DIR="$PWD/artifacts/tandem-local-20261115" python3 scripts/package-core.py linux-x64` | 0; new archive above |
| Core | `pnpm exec vitest run packages/core/agent-loop/tests/resource-lifecycle.spec.ts packages/subagent/subagent/tests/continuation.spec.ts packages/api/session-controller/tests/remote-access.host.spec.ts` | 1; 172 passed, exactly the 4 inherited failures documented in Core KNOWN-ISSUES; no additional failure in these suites |
| Tandem | `pnpm install --frozen-lockfile` | 0; one workspace/lockfile |
| Tandem | `pnpm run build` | 0; AgentTeams, Sidebar, Audio built; Video syntax checked |
| Tandem | `pnpm run typecheck` | 0; all eight packages |
| Tandem | `pnpm run test` | 1; only remaining Sidebar Git 2.43 checkout-guard failure; no assertion skipped or weakened |
| Tandem | `pnpm --filter @tandem-dsh/sidebar-audio test` | 0; 166 passed; run explicitly because dependency test failure stops the recursive graph before Audio |
| Tandem | `node --test scripts/*.test.mjs` | 0; 9 passed, including actual Core semver compatibility |
| Tandem | `python3 -m unittest discover -s scripts -p 'test_*.py'` | 0; 15 passed |
| Tandem | `pnpm run pack:all` | 0; four renamed tgz files |
| Tandem | `python3 scripts/update-manifest artifacts` | 0; component and platform hashes updated |
| Tandem | `python3 tools/audit/audit.py . --quiet` | 0; exact reviewed fixture/media/code exceptions are in audit.allowlist.json |
| Tandem | `python3 tools/audit/run_tests.py --skip-load` | 0; 88 passed; installer/Core loading is independently verified by the full smoke below |
| Tandem | `python3 tools/audit/audit.py --package artifacts/<plugin>.tgz --allowlist audit.allowlist.json --quiet` | 0 for all four tgz files |
| Tandem | `python3 tools/audit/audit.py --package artifacts/tandem-core-0.1.0-linux-x64.tar.gz --allowlist artifacts/validation/core-artifact.allowlist.json --quiet` | 0; 863 reviewed upstream/fixture findings; supplemental exact filenames refresh inherited DevTools chunk-hash exceptions and smoke-code expression exceptions |
| Tandem | `bash scripts/smoke-local.sh` | 0; complete new-directory install → start → HTTP/Host RPC/plugin routes → stop |
| Tandem | `bash -n *.sh *.command scripts/*.sh scripts/*.command` and `node --check scripts/manager.mjs` | 0 |
| Both | current-tree search for former spelling; protocol-set and final-media byte comparisons | deliberate residuals only; 20 protocol identifiers unchanged; 8 final promotional files match |

The optional initial-snapshot `git diff --cached --check` reports inherited Sidebar whitespace/CRLF issues in imported files (exit 2); these files were not reformatted as part of the rename. The newly generated naming inventory has a single final newline.

Package test totals: AgentTeams 112 passed; contracts 13; routing logic 6; fake provider 5; contract tests 37 passed/16 skipped; Video 24; Audio 166; Sidebar 2734 passed/1 failed/63 skipped. The one Sidebar failure is `never lets a branch operand reach git as an option (checkout)` on Git 2.43.0. The prior third-language dictionary failure is fixed by adding existing English fallback copy (18 dictionaries × 23 keys); translations remain pending. See [sidebar/KNOWN-ISSUES.md](sidebar/KNOWN-ISSUES.md).

### Isolated installation evidence

The smoke creates a fresh temporary HOME and installation path containing spaces and Chinese characters, strips Node/npm/pnpm/corepack from PATH, and invokes the root entrypoints with the new manifest plus `--local-artifacts`. Its observed values are: port 3190, homepage 200, AgentTeams RuntimePage version 1, nine expert roles, Sidebar locale chunk 1,053,208 bytes, all four client plugins advertised, all four new-scope plugins listed, and zero activation errors. Stop verified the PID absent and port 3190 closed. The exact temporary roots are checked before deletion; final smoke and audit fixture roots are cleaned.

The first direct-CLI inspection omitted the portable runtime from PATH after an otherwise successful install/start/HTTP 200/stop. The standalone smoke script fixes that inspection environment and the entire flow was repeated from another new directory with exit 0. The initial legacy audit regressions also attempted the old root-install entrypoint; their target is now explicitly the Python legacy installer. Those early calls may have bootstrapped portable runtime/download files under the default `~/.local/share/tandem`; that directory was not deleted because prior ownership was not established. Production `~/.local/share/hypo-dsh`, releases, ports 3080/3081 and user credentials were not used for these tests.

## Remaining decisions and deferred work

- Keep or address the inherited Core lifecycle failures and Git 2.43 checkout limitation before public release; this task does not change those behaviors.
- Re-render frozen promotional visuals under the new brand; translated fallback runtime labels can be added separately.
- Rewrite product documentation in the planned later documentation phase; imported source documentation and historical audit notes remain available.
- Native macOS/Windows artifacts and their installer runs remain platform-CI work. Only Linux x64 was built and exercised here; absent manifest platform entries remain null.
- Public publishing, scope ownership, Release uploads and online deployment require separate user action. Nothing was pushed or deployed.
- The concurrent AgentTeams interface review fixes belong to the next edit phase; this snapshot deliberately contains no such client-logic changes.
