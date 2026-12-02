# Bundled provider defaults

`model-routing.json` contains official provider and model recommendations. The live host catalog determines which routes are available. `routing.json` and `role-models.json` supply initial expert recommendations. Use profile `expertRouting` to set the routes your credentials support.

`policies.json` supplies retry defaults and optional fallback recommendations. Activate fallback targets explicitly in the profile or permitted task policy. `source-labels.json` gives reusable labels for common provider types. A deployment may name its own sources in `modelRouting.sources`.
