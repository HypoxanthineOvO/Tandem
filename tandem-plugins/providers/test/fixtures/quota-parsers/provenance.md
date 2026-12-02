# Offline quota fixtures

All account ids and quota values used in tests are synthetic. No credential files, deployed management API, OAuth refresh or inference requests were read/performed.

CPA schema evidence is from the **public tag v8.0.72** of router-for-me/CLIProxyAPI, retrieved 2026-11-15 using `agent-reach web read` (public Jina text channel). This does **not** establish the version/schema of any deployed CPA.

- [auth_files.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/v8.0.72/internal/api/handlers/management/auth_files.go): `ListAuthFiles` returns `files` array (with optional `observed_at` and pagination); entries expose `auth_index`, `provider`, `disabled`, `status`. Stored verbatim as cpa-v8.0.72-auth_files.go.txt for audit only.
- [api_tools.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/v8.0.72/internal/api/handlers/management/api_tools.go): `apiCallRequest` uses `auth_index`, `method`, `url`, `header`; `apiCallResponse` uses integer `status_code` and JSON **string** `body`. Stored verbatim as cpa-v8.0.72-api_tools.go.txt for audit only.
- [server_management_v8.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/v8.0.72/internal/api/server_management_v8.go): `/credentials` calls `ListAuthFiles`, `/requests/api-call` calls `APICall`; maintained v8 and explicit v0 compatibility surface share those handlers at this tag. Stored as cpa-v8.0.72-server_management_v8.go.txt.

The parser still validates the configured profile's exact query paths. A 401 never probes another profile. Unknown versions/envelopes are not accepted. Deployment-specific v0/v8 acceptance remains a separate authorized read-only gate.

Other schemas use the candidate's existing usage.ts, additional-usage.ts and antigravity-usage.ts as compatibility references, with strict numeric validation and preservation of multi-currency/model/window semantics. Test payloads are inline static synthetic fixtures, not captured private upstream responses.
