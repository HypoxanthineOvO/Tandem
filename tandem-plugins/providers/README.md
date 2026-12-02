# Tandem Providers

Tandem Providers adds provider routing and recovery, account pools, quota cards, source health, and expert delegation to Tandem. It uses the host's native inference adapters and credential service. The examples below are profile fragments for `cordis.patch.yml`; merge them into the corresponding entries in your profile.

## Start with one API key

Install the `tandem-providers` package in your profile. Its package patch inserts the plugin as `tandem-providers`. For a local build, run `npm run build` and `npm pack` in the plugin directory, then run `dsh plugin --profile web add --save-exact /path/to/package.tgz`. With no optional configuration, use your host's model picker to select a model from any configured native provider. A DeepSeek API key can use the host's DeepSeek API-key adapter and the `deepseek-official/deepseek-flash` route. For OpenAI or Anthropic, enable the host's `llm-pi-ai` adapter and declare its built-in profile with `apiKeyEnv: OPENAI_API_KEY` or `apiKeyEnv: ANTHROPIC_API_KEY`. For GLM, Kimi, or MiniMax, use the corresponding installed catalog provider and its API key. The provider picker shows the exact provider and model IDs available in your profile.

For example, with the native `llm-pi-ai` adapter enabled:

```yaml
- id: llm-pi-ai-openai
  name: '@deepseek-ai/dsh-llm-pi-ai/provider'
  config:
    provider: openai
    apiKeyEnv: OPENAI_API_KEY
- id: agent-default-model
  config:
    provider: openai
    model: gpt-5.4
```

Set credential references through the host's credential service or environment. Expert roles and Manager inherit the parent session's selected provider, model, and reasoning effort when `expertRouting` is absent. In v4 configuration, set `mode: inheritParent` on individual roles to keep this behavior, or set `defaultTier` and `tiers` for explicit routes. Built-in read-only roles use the read-only preset when they inherit.

## Add a compatible relay

Register the inference adapter with the host. Set `api` to `openai-completions`, `openai-responses`, or `anthropic-messages` as required by the relay. The example also enables optional account quota through a separate credential.

```yaml
- id: llm-pi-ai-example-relay
  name: '@deepseek-ai/dsh-llm-pi-ai/provider'
  config:
    provider: example-relay
    displayName: Example Relay
    api: openai-completions
    baseURL: https://relay.example.invalid/v1
    apiKeyEnv: EXAMPLE_RELAY_API_KEY
    models:
      - id: example-model
        contextWindow: 65536
        maxTokens: 4096
- id: tandem-providers
  config:
    accounts:
      - id: example-relay-account
        provider: example-relay
        credentialRef: EXAMPLE_RELAY_API_KEY
        managementCredentialRef: EXAMPLE_RELAY_QUOTA_KEY
        billingMultiplier: 0.75
        relayUsage:
          baseUrl: https://relay.example.invalid
          format: newapi
          managementUserId: '42'
```

Omit `managementCredentialRef` to query token quota using the inference key. The New API and One API query defaults are `/api/status`, `/api/user/self`, and `/api/usage/token/`. `managementUserIdHeader` defaults to `New-Api-User` when `managementUserId` is set. One API deployments that omit currency metadata can set `currency` and `unitsPerCurrency` explicitly. If both are set, only the usage endpoint is queried.

For a Sub2API or custom read-only quota endpoint, set `format: sub2api` or `format: custom`, then specify the endpoint and field mapping for your deployment. For example:

```yaml
relayUsage:
  baseUrl: https://quota.example.invalid
  format: custom
  accountPath: /api/user/self
  dataPath: ''
  remainingField: credit.balance
  usedField: credit.totalUsed
  currency: USD
  unitsPerCurrency: 1
```

`statusPath`, `tokenPath`, and `unlimitedField` can also be overridden. Use `providerAccess` version 1 with a `newapi-balance` connector for explicit account/token scopes, custom credential headers, and network profiles. The connector uses the same field names in `parserOptions` and explicitly lists each GET endpoint in `query`. `billingMultiplier` is optional and separate from currency conversion. A legacy manual USD balance estimate uses `initialBalanceUSD`, `billingBaselineUsedUSD`, and `billingKeyFingerprint` scoped to one model key.

Provider cards can read and save a New API or CPA binding through `vsp-providers.providerBindingRead` and `vsp-providers.providerBindingSave`. Save with the revision returned by read to detect concurrent profile edits. Higher profile layers can lock the binding fields. New API quota uses HTTPS or loopback HTTP. The Host stores management keys through its credential service and reports their configured status. A configured CPA snapshot path applies to the Host capacity plan.

## Add a CPA gateway

Register the inference gateway as a host provider with its own `baseURL`, `apiKeyEnv`, and model catalog. Use the exact wire IDs exposed by the gateway. For an Anthropic-compatible gateway:

```yaml
- id: llm-pi-ai-example-cpa
  name: '@deepseek-ai/dsh-llm-pi-ai/provider'
  config:
    provider: example-cpa
    api: anthropic-messages
    baseURL: https://cpa.example.invalid
    apiKeyEnv: EXAMPLE_CPA_API_KEY
    models:
      - id: cpa-acct-1/claude-sonnet-4-6
        contextWindow: 200000
        maxTokens: 8192
- id: tandem-providers
  config:
    cpaPoolProviders: [example-cpa]
    cpaCapacity:
      snapshotPath: /path/to/cpa-capacity.json
    accounts:
      - id: cpa-acct-1
        provider: claude-cpa
        label: Example Claude account
        routeAccount: cpa-acct-1
        credentialFile: /path/to/account-usage.json
```

Add one binding for each gateway account. `routeAccount` is the wire prefix and supports legacy numeric prefixes and named `cpa-*` prefixes. The bare Claude model uses automatic selection and an explicit prefix selects that account. The scheduler keeps session pins, honors compatible accounts and exact-model cooldowns, and uses eligible weekly reset times and account priorities for failover. A capacity snapshot is optional. You can also set `cpaCapacity.inventoryPath` and `usageStatePath` to run the packaged estimator against sanitized inputs. Set `cpaStatePath` to reuse existing session pins.

For management-API quotas, supply a `providerAccess` version 1 `cpa` connector with `apiProfile: v8` or `v0-compat`, explicit query origins and credential references, and one paired binding per account. See [deployment and migration notes](DEPLOY-NOTES.md) for the config inventory and the offline preflight.

## Route policies and external agents

The Host assembles capacity and recovery guidance for sessions that can see a delegation tool.

The console reads stored quota snapshots. Background quota refresh checks credential presence for default accounts before reading their credential values.

- Set `providerAliases` to a one-way map such as `{old-example-relay: example-relay}`. Set `fallbackPolicy` for retry budgets and ordered fallback routes. Under `modelRouting` version 1, use family policies or model overrides for source failover. The legacy route planner accepts `fallbackPolicy.channelFallbackProviders` as an ordered list of same-model backups for official domestic channels.
- To migrate an exact historical route, declare `fallbackPolicy.routeMigrations` entries with `from: {provider, model}` and `to: {provider, model}`. A mapping can set `preserveEffort: true` when the destination supports the same effort. Existing native allowlists and task admission still apply.
- Register your ACP backend with the host and list its ID in `externalProviders`. Enable `delegateTool` to use unified delegation and `externalCatalogAdmission` to use the backend's configured external catalog in Host admission. The backend must expose model-aware external delegation. Select the backend's exact model in your expert routing. ACP read-only roles require the backend to opt into instruction-only mode.
- `cliQuotaProbes` optionally runs a local executable with an explicit argument array and displays its reported quota groups. With `externalProviders: [agy-acp]`, the default probe is `agy -p "/usage" --output-format json`. For a different CLI, use a wrapper that emits the JSON shape documented in [deployment notes](DEPLOY-NOTES.md).
