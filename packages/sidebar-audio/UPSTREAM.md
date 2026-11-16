Source: https://github.com/HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio
Upstream commit: 9e59a980a6da85b92697412b8c239bdf5d6bbf66 (upstream package 0.1.1, MIT, (c) 2026 huanlinoto)
License: MIT. The upstream LICENSE is kept verbatim in this package as LICENSE.

Local package: @tandem-dsh/sidebar-audio 0.1.0 (fork of the above; see the repository FORK.md for the full change list).

Changes in this fork:
- session-scoped streaming: every request passes the host connection admission
  check and resolves the file inside the session's real working directory;
- Range / HEAD / If-Range support with private/no-store media responses;
- the authoritative session working directory drives path resolution (live via
  workingDirectory, cold via sessionQuery with the observation lease released);
- the download entry moved into the file title bar; descriptors are closed when
  a seek lands after the response was aborted; the plugin declares the native
  directory service so the real host accepts it.
