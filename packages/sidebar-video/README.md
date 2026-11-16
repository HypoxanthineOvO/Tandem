# @tandem-dsh/sidebar-video

Inline video preview for [@tandem-dsh/sidebar](https://github.com/HypoxanthineOvO/Tandem): opens `.mp4`, `.webm`, `.mov`, `.mkv`, `.avi` and friends in the sidebar editor, streamed through the plugin's own `/video` host route with HTTP Range, so seeking works without downloading the whole file.

Fork of [zemul/dsh-video-preview](https://github.com/zemul/dsh-video-preview) at commit `3e51dc73fe4de33e65475fd457bc2608f5dce3bd` (upstream 0.1.4, MIT, © 2026 zemul). The upstream LICENSE is kept verbatim in this package; this fork's changes are summarised below and in the repository's `FORK.md`.

## Install

```sh
dsh plugin --profile web add @tandem-dsh/sidebar-video
```

Then hard-refresh the browser and open a supported video in the sidebar.

## Player behaviour

One controlled timeline: play/pause, mute and volume, playback speed, full screen, loading and buffering state, retry, and an authenticated download. A drag previews the destination time and commits a single seek on release; holding an arrow key commits once on key release. Cancelling keeps the original position, and selecting another file discards a pending drag. The light timeline segments are the real `video.buffered` ranges, not the whole seekable duration. MP4 and WebM are recommended — a container suffix does not guarantee codec support. Ogg audio is left to the audio viewer. No transcoding, no upload.

## Access and streaming

Every GET, HEAD and Range request passes the host's `connection.requestRejection`; a real live or persisted session is required and its authoritative working directory (from `workingDirectory` / `sessionQuery`) is the path base. Caller `cwd` is ignored. Bare and `./` relative paths resolve from that directory, absolute paths are accepted, and the resolved path must stay inside the canonical workspace including symlink targets. Files stream from a descriptor with bounded Node backpressure. Single byte ranges and suffix ranges are supported; HEAD reports the full length; a strong ETag plus Last-Modified drives If-Range, and unsatisfiable ranges answer 416. The player pins the media URL to the file's ETag, and only matching versioned GETs use `private max-age=3600` with `Vary: Cookie, Origin, Sec-Fetch-Site` and `Cross-Origin-Resource-Policy: same-origin`. A version mismatch answers 409 rather than serving new bytes under an old URL.

## Requirements

`@tandem-dsh/sidebar` and a DSH on the same support line as Better Sidebar (0.2.1-rc.1+; tested on 0.2.1-rc.2). The plugin uses the host's `connection`, `workingDirectory` and `sessionQuery` services.

## Development

The client bundle is the upstream self-contained module-loader format; nothing needs building.

```sh
node --check index.js && node --check client.js
node --test test/*.test.mjs
```

`test/video-switch.py` is a real Chromium/React regression for switching files inside one viewer. It needs Python Playwright, ffmpeg and a React UMD build; set `HYPO_VIDEO_E2E_REACT_DIR` (directory containing `react/umd/react.development.js` and `react-dom/umd/react-dom.development.js`) and optionally `HYPO_VIDEO_E2E_CHROMIUM`.
