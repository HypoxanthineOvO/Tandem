# Use the Web UI

English | [中文](index.zh.md)

Start the Web UI by running `./install.sh` and `./start.sh` as described in the [root README](../../../README.en.md#run), then open the full login URL written to `web-login.url`. This guide starts once the Web UI is open in your browser.

## Add a model

Open **Settings › Models** and click **Add model provider**. Pick a provider from the popular built-in catalog—OpenAI, Anthropic, Google, OpenCode Go, DeepSeek, Zhipu GLM, MiniMax, Kimi, and more—and save its API key, or switch to **Custom model API** to connect a relay or self-hosted server using OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or Gemini API. Saved models work immediately without restarting Tandem.

Once your first model is ready, all subagents inherit the active conversation’s model automatically. See the [model configuration guide](./providers.md) when you want per-source proxies, New API / CPA quota bindings, optional per-role routing, or Status catalog management.

## Choose a workspace

A fresh Web UI starts without an active project directory. In the left sidebar under **Workspaces**, click **Add workspace**, add your project folder, and select it. The chat composer unlocks once a workspace is selected.

## Run a task and use the workbench

Start a session, choose your configured model in the composer, and send a prompt:

> Summarize this repository and identify its main packages.

The agent can read and edit workspace files, run shell commands, delegate work to subagents, and track a plan, pausing for approval whenever your permission policy requires it. Beside the chat, use the right sidebar and bottom panel for files, an editable editor, Git diffs and commit history, and terminals, or open **Status** on the left sidebar to inspect quotas, success rates, and available models.

## Continue

- [Configure models, proxies, and subagents](./providers.md)
- [Run behind a network proxy](./network-proxy.md)
- [Automate tasks and reminders](./schedule.md)
- [Send messages between Sessions](../session-control.md)
- [Use the Python SDK](./python-sdk.md)
- [Publish the Web UI behind a reverse proxy](./public-deployments.md)
- [Uninstall DSH Desktop](./desktop-uninstall-cleanup.md)
- [Use other CLI modes](../../../apps/cli/README.md)
- [Develop a plugin](../develop/basic/index.md)
