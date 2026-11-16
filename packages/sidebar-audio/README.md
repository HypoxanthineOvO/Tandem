# @tandem-dsh/sidebar-audio

Audio previewer for [@tandem-dsh/sidebar](https://github.com/HypoxanthineOvO/Tandem): a zoomable waveform player (click/drag seek, A-B loop, playback rate, channel switch) plus a live spectrum view (bars / line / waterfall), backed by the plugin's own HTTP Range media route so any size plays and seeks while streaming.

Fork of [HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio](https://github.com/HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio) at commit `9e59a980a6da85b92697412b8c239bdf5d6bbf66` (upstream 0.1.1, MIT, © 2026 huanlinoto). The upstream README and LICENSE are kept in this package as `README.upstream.md` and `LICENSE`; this fork's changes are listed in `UPSTREAM.md` and in the repository's `FORK.md`.

## Install

```sh
dsh plugin --profile web add @tandem-dsh/sidebar-audio
```

Then hard-refresh the browser, and click an audio file link in the sidebar or in chat.

## Formats and behaviour

MP3, WAV, OGG, FLAC, M4A and anything else the browser can decode; a decode failure is reported and the download entry stays available. Playback streams through HTML audio with Range / HEAD / If-Range support. Waveform analysis runs automatically only for files up to 5 minutes and 32 MiB compressed — longer audio still streams, it just skips the analysis so it cannot block the page.

## Access rules

Every request first passes the host's `connection.requestRejection`, then resolves the file through `fs.resolve/stat/contains` and requires the real file (and the opened descriptor) to stay inside the session's real working directory. Out-of-workspace paths, symlink escapes and non-audio files are rejected. Media responses are `private/no-store` and error bodies never echo server paths. This is deliberately narrower than the native image preview: only local files inside the current session workspace are served.

## Requirements

DSH 0.2.1-rc.2 (`dsh.engines.dsh`), and `@tandem-dsh/sidebar` (`^0.1.0`).

## Development

```sh
pnpm typecheck && pnpm build && pnpm test
```

`dev/main.tsx` is a standalone viewer harness (`pnpm harness` needs `dev/build.mjs`, which is not shipped).
