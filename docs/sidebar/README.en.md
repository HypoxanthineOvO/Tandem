# Tandem Sidebar

The sidebar plugin for Tandem, forked from omdsh-dev Better Sidebar, with audio and video preview plug-ins. The three packages live in one repository; installed together they make up a full right-hand workbench: file tree, editable code and Markdown previews, Git, the task/subagent view, side chat, and audio/video playback inside the sidebar.

This repository is a fork. Better Sidebar comes from [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar), the audio previewer from [HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio](https://github.com/HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio), and the video previewer from [zemul/dsh-video-preview](https://github.com/zemul/dsh-video-preview). Upstream commits, version mapping and this fork's changes are in [FORK.md](FORK.md); the three MIT licenses keep their original copyright notices in `packages/*/LICENSE`.

## Screenshots

![File tree with git status colors](docs/screenshots/files-tree.png)

| | |
|---|---|
| ![Git tab: staged/unstaged groups and commit message](docs/screenshots/changes-tree.png) | ![File context menu: open in sidebar, open with, zip and download](docs/screenshots/files-menu-openwith.png) |

## Packages

| Package | Role | Contents |
|---|---|---|
| `@tandem-dsh/sidebar` | The sidebar itself, and the `ctx.betterSidebar` service other plugins register into | File tree, CodeMirror editor (editable), Markdown/Mermaid/HTML previews, Git (with a read-only commit graph), task and subagent topology, side chat, bottom workbench with terminals |
| `@tandem-dsh/sidebar-audio` | Audio previewer | Waveform player (click/drag seek, A-B loop, playback rate, channel switch) and a live spectrum view, backed by its own HTTP Range media route |
| `@tandem-dsh/sidebar-video` | Video previewer | Inline `<video>` in the sidebar, one controlled timeline, seek committed on drag release, cache keyed by file version |

Both previewer packages register through `ctx.betterSidebar` and need `@tandem-dsh/sidebar` installed.

## Installation

DSH installs plugins per profile. Hard-refresh the browser afterwards (Cmd/Ctrl+Shift+R).

### Standalone

```sh
# from npm (once this repository is published)
dsh plugin --profile web add @tandem-dsh/sidebar
dsh plugin --profile web add @tandem-dsh/sidebar-audio
dsh plugin --profile web add @tandem-dsh/sidebar-video

# or from tarballs built in this repository (pack:all writes packages to artifacts/)
pnpm install && pnpm build && pnpm pack:all
dsh plugin --profile web add ./artifacts/tandem-dsh-sidebar-0.1.0.tgz
```

Each package declares `dsh.bundle.patch` (`cordis.patch.yml`), so `dsh plugin add` records it in the profile's `dsh.profile.bundles` and the next boot mounts it. No manual mount line.

### Through the aggregate repository

The `Tandem` repository is the distribution: `install.sh`, a version manifest (download URLs and checksums), config templates and docs. Friends only need that repository, not this one; `install.sh` downloads the prebuilt packages listed in the manifest and runs the same `dsh plugin add` commands.

```sh
git clone https://github.com/HypoxanthineOvO/Tandem && cd Tandem
./install.sh
```

Until that repository is published, use the standalone steps above.

## DSH compatibility

| Package | Version here | DSH version | Notes |
|---|---|---|---|
| `@tandem-dsh/sidebar` | 0.1.0 | 0.2.1-rc.1 and later | All 13 DSH peers are `^0.2.1-rc.1`; tested on 0.2.1-rc.2 |
| `@tandem-dsh/sidebar-audio` | 0.1.0 | >=0.2.1-rc.2 <0.3.0 | That exact version is what its `dsh.engines.dsh` declares |
| `@tandem-dsh/sidebar-video` | 0.1.0 | Same support line as Better Sidebar | Uses the host's `connection`, `workingDirectory` and `sessionQuery` services |

DSH 0.2.0-rc.2 and earlier cannot install this set: the Better Sidebar 0.28 line moved the DSH peer floor to 0.2.1-rc.1.

## Building from source

Node 20+ and pnpm 11.

```sh
pnpm install
pnpm build          # lib/ for the sidebar and the audio package; the video package ships hand-written files
pnpm typecheck
pnpm test           # unit tests for all three packages; no host/Chromium e2e
pnpm pack:all       # three tarballs
```

Layout:

```
packages/sidebar/          Better Sidebar (host half + browser half + lazy chunks)
packages/sidebar-audio/    audio preview (host route + browser player)
packages/sidebar-video/    video preview (host route + single-file browser bundle)
```

`packages/sidebar/docs/external-plugin-guide.md` explains how to register your own sidebar page or file viewer through `ctx.betterSidebar`; `docs/plans/` holds the upstream per-feature design record.

## Known limitations

- The video previewer's `test/video-switch.py` needs a local React UMD build, Chromium and ffmpeg; point `HYPO_VIDEO_E2E_REACT_DIR` and `HYPO_VIDEO_E2E_CHROMIUM` at them. They are not vendored here.
- Better Sidebar's mount smoke test (`pnpm test:mount`) installs a real DSH and drives Chromium; no CI lane runs it in this repository.
- Trees prefer `agentTeams.runtime.read`, with the first-release `vsp-providers.routeVisibility` fallback. The collaboration panel uses the optional AgentTeams `hypoCollaboration` service, otherwise the native tree. Missing RPCs clear actual receipts and show unavailable; configured and assigned routes remain separate. Receipt metadata supplies display names, otherwise exact ids are shown. Balances and quota-health claims are not displayed.
- Two tests depend on the machine: `tests/git.spec.ts`'s checkout guard needs `git checkout --end-of-options` (git 2.44+; the shipped guard is equally inert on older git), and `tests/locales.spec.ts` requires every third-language dictionary to match the zh key set, while de and friends still miss the 23 `runtime*` keys this fork added. Both fail here, so `pnpm check` exits non-zero on this machine. Neither affects the running plugin.
