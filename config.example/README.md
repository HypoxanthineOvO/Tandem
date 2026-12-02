# Tandem configuration examples

English | [中文](README.zh.md)

Most users can configure providers, API keys, per-source proxies, and subagent overrides directly in **Settings › Models** and **Settings › Subagents** without editing YAML. Use these Cordis patches when you prefer file-based provisioning, environment-variable startup, or PassBridge credential injection.

For a fresh installation, copy the chosen example to `${TANDEM_HOME:-$HOME/.local/share/tandem}/profiles/web/cordis.patch.yml`. If you already have settings saved from the Web UI or another patch, merge entries by `id` instead of overwriting the file. Start Tandem after saving the patch.

- [Minimal API key setup](minimal-api-key.yml) registers Anthropic and OpenAI using the built-in catalogs and sets DeepSeek as the initial model. Change `agent-default-model` to choose a different starting model.
- [Multi-provider gateway](multi-provider-gateway.yml) configures a CPA account pool, a New API inference and quota route, and separate executor and reviewer choices. Replace the reserved domains and sample model IDs with values from your gateway. Set `billingMultiplier` to your relay's rate relative to its base rate.

The patch names credentials through fields such as `apiKeyEnv` and `credentialRef`. Export the variables before starting Tandem or inject them with PassBridge. From the repository root, run the following command after replacing `anthropic-example` with your PassBridge entry alias and `api_key` with its field name.

```sh
passbridge env anthropic-example --var ANTHROPIC_API_KEY=api_key -- ./start.sh
```

To use **Settings › Vault** and **Secrets** input in the Web UI, keep PassBridge running and set `PASSBRIDGE_SOCKET` if you use a custom socket. See the [PassBridge section](../README.en.md#passbridge) and the [model configuration guide](../docs/user/guide/providers.md).
