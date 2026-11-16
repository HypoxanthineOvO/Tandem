# @tandem-dsh/sidebar

The sidebar plugin for Tandem, forked from omdsh-dev Better Sidebar: file tree, editor, changes, tasks and side chat in one column, separate for every conversation. It also exposes the `ctx.betterSidebar` service that other plugins register sidebar pages and file viewers into.

Fork of [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) (MIT). Upstream commit, version mapping and the changes in this fork: [FORK.md](https://github.com/HypoxanthineOvO/Tandem/blob/main/FORK.md). The original LICENSE is kept in this package.

## Install

```sh
dsh plugin --profile web add @tandem-dsh/sidebar
```

Then hard-refresh the browser. The package declares `dsh.bundle.patch`, so the profile mounts it on the next boot without a manual mount line.

## Requirements

DSH **0.2.1-rc.1** or later; all 13 DSH peer dependencies are `^0.2.1-rc.1`. Tested on 0.2.1-rc.2.

Optional: with `@tandem-dsh/sidebar-audio` or `@tandem-dsh/sidebar-video` installed, audio and video files open in the sidebar player.

## What is inside

- **Files**: lazy tree with git status colors, live directory watch, search, upload, batch actions, per-tab download.
- **Editor**: editable CodeMirror with Markdown, Mermaid and sandboxed HTML preview; heavy libraries load as lazy chunks.
- **Git**: Source Control layout (Merge / Staged / Changes) plus a read-only commit graph.
- **Tasks**: subagent topology (tree and graph) with background jobs, exit codes and live output.
- **Side chat**: side threads that inherit the parent context, with a visible queue and per-thread model selection.
- **Bottom workbench**: drag-to-split panes with terminal tabs, persisted per session.

## Writing your own plugin

`docs/external-plugin-guide.md` in the source tree documents the `ctx.betterSidebar` API (register a tab type or a file viewer) and the host contracts behind it.

## License

MIT. Original work © 2026 dsh-external; this fork © 2026 Hypo-DSH Sidebar contributors. See [LICENSE](LICENSE).
