![Tandem](docs/assets/tandem-hero.png)

# Tandem v0.2

English | [中文](README.md)

Tandem is an agent harness based on DeepSeek Harness `dsh-v0.2.3-alpha.3`. Use the Web UI to manage workspaces and sessions, assign models to roles, and browse workspace files. Build and install Tandem from a single source checkout. See [upstream and licenses](UPSTREAM.md).

<a id="run"></a>
<a id="run-from-source"></a>

## Linux quickstart

Install Node.js with development headers (24.22.3 or later in the 24.x series, or 26.13.1 and later), pnpm 11.28.5, a C/C++ toolchain, and `flock`. Run these commands from the repository root. Read the [safety notice](SAFETY.md) before you start.

```sh
./install.sh
./start.sh
```

After startup, open the login URL from the file shown in the terminal. The service listens on `127.0.0.1:3080` by default. Set `TANDEM_PORT` to use another port. The install, start, and stop scripts share `~/.local/share/tandem` by default. Set `TANDEM_HOME` to use another absolute path. Keep the source checkout and build outputs for subsequent launches.

Configure an API key in the Web UI model settings, or use the [configuration examples](config.example/README.md) to connect environment variables, PassBridge, or a model gateway. To stop the Web service, run the following command.

```sh
./stop.sh
```

## Built-in plugins

| Plugin | Capability |
| --- | --- |
| `tandem-providers` | Manage model sources, account pools, usage, and failover |
| `dsh-hypo-collaboration` | Manage subagent tasks and collaboration within a session |
| `dsh-better-sidebar` | Browse and edit files and open tools from the sidebar |
| `dsh-secret-vault` | Connect an external vault and accept protected input |
| `dsh-hypo-network-transport` | Configure a proxy for selected upstream services |
| `dsh-hypo-audio-preview` | Preview audio in a workspace |
| `dsh-video-preview` | Preview video in a workspace |
| `dsh-workspace-file-links` | Open workspace file links from a conversation |

## PassBridge

PassBridge is an optional external credential manager. Tandem connects to a running PassBridge instance over a Unix socket. Startup checks the standard socket locations. Set `PASSBRIDGE_SOCKET` to use another absolute path. After connecting, manage entries in **Settings › Vault** and use protected input in conversations. See the [vault plugin](tandem-plugins/secret-vault/README.md).

## Upgrading from v0.1.0

v0.2 is a breaking rewrite of Core, the plugin composition, and the profile layout. Keep your old installation, install v0.2 with a fresh `TANDEM_HOME`, and configure your models and plugins there. Use your v0.1.0 installation to read its configuration and Session data.
