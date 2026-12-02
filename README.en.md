![Tandem](docs/assets/tandem-hero.png)

# Tandem v0.2

English | [中文](README.md)

Tandem is a multi-model AI workbench built on DeepSeek Harness `dsh-v0.2.3-alpha.3`, combining chat, multi-provider routing, subagent collaboration, and workspace tools in one local Web UI. Connect official providers, third-party relays, or self-hosted endpoints, and work alongside your files, Git history, and terminal in a single window. See [upstream and licenses](UPSTREAM.md) for base revision and license notices.

One model is enough to begin: once you add a provider, every subagent role and the Manager inherit your main conversation’s active model by default, so no per-role routing setup is required up front. Whenever you want different models, effort tiers, or fallback rules for specific roles, customize them optionally in **Settings › Subagents**.

## What you can do with Tandem

- **Use official providers and custom endpoints side by side**: In **Settings › Models**, click **Add model provider** to pick from popular built-in providers—OpenAI, Anthropic, Google, OpenCode Go, DeepSeek, Zhipu GLM, MiniMax, Kimi, and more—and enter an API key, or switch to **Custom model API** for relays and self-hosted servers speaking OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or Gemini API, with optional model discovery from the endpoint.
- **Track quotas, success rates, and catalogs in one place**: Open **Status** in the left sidebar for three read-only views—**Quota**, **Success rate**, and **Models**—to check remaining balances, 1-hour and 24-hour request success rates, p50 latency, and available models with catalog sync controls. Inside **Settings › Models**, expand **Network proxy · balance and catalog** on any saved card to set per-source proxy routing or bind New API and CPA quota queries.
- **Work with files, Git, terminals, and media in the same view**: The right sidebar and resizable bottom panel bundle a live file tree (with Git highlights and workspace search), an editable code editor, live Markdown and Mermaid preview, Source Control with a read-only Git commit graph, multiple terminal tabs, a subagent topology graph, and Side Chat. File paths and line references in replies open straight into the right pane, alongside built-in audio and video previewers.
- **Isolate credentials when you want a local vault**: With an independently running PassBridge daemon, manage entries in **Settings › Vault** and the right-sidebar **Secrets** tab, and pass sensitive values through **Secrets** in the chat composer without placing plaintext directly into ordinary prompts.

<a id="run"></a> <a id="run-from-source"></a>

## Linux quickstart

### Requirements

To build and run Tandem on Linux, install Node.js with development headers (`24.22.3` or later in the `24.x` series, or `26.13.1` and later), `pnpm` `11.28.5`, a C/C++ build toolchain, and `flock`. Read the [safety notice](SAFETY.md) before you start.

### 1. Install and start

Run these commands from the repository root. Tandem runs from this built source checkout, so keep the directory after installation; data and runtime state live in `~/.local/share/tandem` by default, or at the absolute path set in `TANDEM_HOME`.

```sh
./install.sh
./start.sh
```

By default, Tandem listens on `127.0.0.1:3080` (override with `TANDEM_PORT`) and writes the one-time login URL with its token to the file shown in the terminal (default `~/.local/share/tandem/state/web-login.url`). Open that full URL in your browser to sign in.

### 2. Add a model and start chatting

1. **Add a model source**: Open **Settings › Models**, click **Add model provider**, choose a built-in provider and enter its API key, or switch to **Custom model API** for a relay or self-hosted server. Saved changes take effect immediately without a restart.
2. **Choose a workspace**: Under **Workspaces** in the left sidebar, add and select your project directory; the chat composer unlocks once a workspace is selected.
3. **Customize optionally later**: Subagents inherit the active conversation model automatically. Open **Settings › Subagents** only if you want per-role models, tiers, or fallback behavior, and open **Status** on the left sidebar to inspect balances, success rates, or model catalogs.

For detailed walkthroughs, see [use the Web UI](docs/user/guide/index.md), the [model configuration guide](docs/user/guide/providers.md), and [running behind a proxy](docs/user/guide/network-proxy.md). If you prefer file-based setup with environment variables or PassBridge injection, see the [configuration examples](config.example/README.md).

### 3. Stop the service

Run the following command from the repository root to stop the Web service.

```sh
./stop.sh
```

## Built-in plugins

Running `./install.sh` builds and installs these 8 core plugins automatically:

| Plugin | Capability for users |
| --- | --- |
| `tandem-providers` | Multi-provider and custom API setup, New API / CPA balance bindings and pool failover, subagent model inheritance and role routing, plus the Status board |
| `dsh-hypo-collaboration` | In-session subagent delegation, permission boundaries, and multi-agent task coordination |
| `dsh-better-sidebar` | Right workbench and bottom panel: live file tree, editable editor, Markdown and Mermaid preview, Git changes and read-only commit graph, terminals, task graph, and Side Chat |
| `dsh-secret-vault` | Connects to a local PassBridge daemon for Settings › Vault, the right-sidebar Secrets tab, and protected input in chat |
| `dsh-hypo-network-transport` | Per-source proxy settings in Settings › Models (global, direct, custom port, or proxy group) |
| `dsh-hypo-audio-preview` | Stream and preview workspace audio files in the right workbench with waveform and speed controls |
| `dsh-video-preview` | Stream and preview workspace video files directly in the right workbench |
| `dsh-workspace-file-links` | Turns workspace file paths and line numbers in replies into clickable links that open in the right workbench |

## PassBridge

PassBridge is an optional external credential manager and is **not** installed automatically by `./install.sh`. If you do not need a credential vault, skip this section and store keys in **Settings › Models** or environment variables.

When PassBridge is running locally, Tandem checks the standard Unix socket locations on startup; set `PASSBRIDGE_SOCKET` to an absolute path if your socket lives elsewhere. Once connected, manage entries in **Settings › Vault** or the right-sidebar **Secrets** tab, and use **Secrets** in the chat composer when entering credentials.

## Upgrading from v0.1.0

v0.2 is a breaking rewrite of the Core runtime, bundled plugin set, and profile directory layout, so do not install v0.2 over a v0.1.0 directory. Keep your existing directory intact, set `TANDEM_HOME` to a fresh path for v0.2, and reconfigure your models there; continue using your v0.1.0 installation to read older settings and sessions.
