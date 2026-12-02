# Provider network transport

The bundled profile sets `proxyUrl` to an empty string. Set a proxy URL in Settings or your profile to enable fixed-host proxying. Grouped routes use their own configuration.

Set `network` on the `hypo-network-transport` entry of the user's profile. Provider and exact implementation bindings distinguish `inherit`, `direct`, and `group`. An unset Provider port inherits the global binding. If there is no global binding, the old network default stays in effect. A Provider port creates its `provider:<providerId>` group; an explicit group points to an existing group. For pi-ai implementations, the key is `<providerId>/<wireModelId>`.

Set `proxyGroups[groupId]` to its allowed origins, credential-free HTTP(S) proxy origins, connection deadline and optional rotation cooldown. Account binding keys are the credential owner references, not upstream account names or quota tags. A reference bound to one group cannot run on another group, including through an unbound Provider. The compatibility `proxyUrl`/`hosts` fields keep the exact old route; the older wrapper delegates overlapping host traffic to this owner. Migrate only confirmed bindings; an unverified legacy binding stops the request. Do not add a profile overlay to change the effective binding.

A scoped HTTP request uses a per-request dispatcher, and redirects may not leave the authorized origin. The HTTPS deadline covers proxy TCP, CONNECT and target TLS; it does not time out an established response. Rotation needs an explicit replay budget, an authorized group, and a connection failure before a response; the resolver never substitutes direct. A gateway receipt describes only the observed ingress hop. The gateway's own provider exit and actual account are not inferred from it.

`settings.describe()` exposes `namespaces[].value` for the `hypo-network-transport` namespace as `{state, providerNetwork, proxyGroups}`. Each `providerNetwork[providerId]` separates `configuredNetwork` from `effectiveNetwork`. `proxyGroups` contains stable group/member IDs, timeout and cooldown, not proxy URIs; raw profile layers are not returned for this namespace. Write path edits with `settings.mutate` and the namespace revision; the candidate is validated under CAS before publishing. Established connections drain on changes. Bound pi-ai routes require a verified static credential reference and an HTTP protocol that accepts a scoped fetch; browser OAuth or ambient refresh without equivalent scoping is refused.

After the repository build, run `node --test 'test/*.test.mjs'` in this directory. The HTTPS fixture requires `openssl req -addext` and uses a temporary self-signed certificate and key.

Registered catalog reads use the same effective provider network and static credential binding as inference. They only send a GET to the saved model-list endpoint and never follow redirects, refresh OAuth, or issue inference requests. A model override that changes the effective group prevents a source-wide catalog read.

For scoped inference, dispatch is recorded only at the lower dispatcher handoff. Rejected leases and quota, discovery, login or credential preparation calls do not count as model dispatch. A browser sign-in whose egress cannot be bound returns `NETWORK_AUTH_UNSUPPORTED` before opening an authorization prompt.

Existing provider drafts reuse saved credentials and deployment headers only on the saved HTTP origin. A different origin returns `DRAFT_ORIGIN_CHANGED`; create a separate provider for a different endpoint. Official quota and compatibility usage paths that cannot apply a configured binding refuse before reading the account or refreshing OAuth.
