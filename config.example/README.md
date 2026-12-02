# Tandem configuration examples

English | [中文](README.zh.md)

Apply one of these Cordis patches to the Web profile. For a new profile, copy the chosen example to `${TANDEM_HOME:-$HOME/.local/share/tandem}/profiles/web/cordis.patch.yml` after installing Tandem. If you already use a profile patch, merge entries by `id`. Start Tandem after saving the patch.

- [Minimal API key setup](minimal-api-key.yml) registers Anthropic and OpenAI using the built-in catalogs and sets DeepSeek as the initial model. Change `agent-default-model` to choose a different starting model.
- [Multi-provider gateway](multi-provider-gateway.yml) configures a CPA account pool, a New API inference and quota route, and separate executor and reviewer choices. Replace the reserved domains and sample model IDs with values from your gateway. Set `billingMultiplier` to your relay's rate relative to its base rate.

The patch names credentials through fields such as `apiKeyEnv` and `credentialRef`. Export the variables before starting Tandem or have PassBridge inject them. For example, run the following from the repository root after replacing `anthropic-example` with your PassBridge entry alias and `api_key` with its field name.

```sh
passbridge env anthropic-example --var ANTHROPIC_API_KEY=api_key -- ./start.sh
```

For vault tools and protected input in the Web UI, keep PassBridge running and set `PASSBRIDGE_SOCKET` if you use a custom socket. See the [vault plugin](../tandem-plugins/secret-vault/README.md) and [provider deployment notes](../tandem-plugins/providers/README.md).
