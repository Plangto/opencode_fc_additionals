# Changelog

All notable changes to `@plangto/opencode_fc_additionals_v2` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.2] - 2026-12-17

### Added
- **Providers+ TUI** (`/providers` palette command plus a clickable `providers+` entry in the status footer): a dialog listing the configured dynamic providers — always with an "Add provider…" action — and a per-provider detail view showing its base URL and model IDs, with actions to add model IDs (per provider), reload just that provider, and toggle **auto refresh**.
- **Per-provider auto refresh (default off):** `options.providers.<id>.autoRefresh: true` re-discovers that provider every **5 hours** via a targeted `refresh({ providerID, clearCache: true })`. Each opted-in provider gets its own timer (no global polling); timers are cleared when toggled off, when the provider leaves the config, and on plugin dispose. New RPC method `setAutoRefresh({ providerID, enabled })` toggles it; `status` reports `autoRefresh: true` per provider. The toggle is persisted under the plugin's options in the project config when that config declares the plugin (a string entry is converted in place); otherwise it applies to the session only and the result says so — the plugin never registers itself twice.
- Tests for the Providers+ model/flows, `setAutoRefresh` persistence and session-only behavior, string-entry conversion, auto refresh timer scheduling (fire, repeat, stop, dispose), and deprecated-status mapping.

### Fixed
- Models that models.dev marks `status: "deprecated"` (e.g. `deepseek-v4.1-flash` on RodasRouter) are no longer hidden: discovery does not propagate a deprecated status, `toNativeModel` maps any deprecated input to `active`, and manual models never persist a deprecated status. OpenCode hides `deprecated` models from every listing, which made still-served IDs vanish from the model picker.

## [1.0.1] - 2026-12-17

### Fixed
- `/add-model` TUI command no longer always fails with "The server returned an unexpected response": the `status` RPC result was validated with the `refresh` guard instead of a `{ providers }` guard (`isStatusResult`).
- `addModel` failure results (`{ ok: false, code, message }`) are now accepted by OpenCode 2.5.1's strict RPC output validation (previously `required` included success-only `added`/`skipped`, producing `rpc.invalid_output Missing key at ["added"]`).
- OpenCode 2.5.1's built-in provider catalog (hundreds of `activation: "auto"` providers) is no longer treated as configured providers: auto/disabled providers are skipped during candidate selection and discovery, and only enabled project-config providers are listed by `status()` for the `/add-model` picker.
- Added tests covering `/add-model` TUI flows, RPC output validation against the declared JSON Schemas, `addModel` success/failure results, and catalog provider exclusion.

## [1.0.0] - 2026-10-12

### Added
- OpenCode V2 plugin (`@opencode/plugin` 2.0.21 Promise API) with separate `./server`, `./tui` and `./rpc` entrypoints.
- Native provider/model transforms: discovered models are mapped to V2 `Model.Info` (capabilities, limits, cost tiers with cache pricing, release time, status) with models.dev enrichment.
- **API style support**: `apiStyle` plugin option (`"openai"` default / `"anthropic"`) and the `apiStyle` argument on `/add-provider`, RPC `addProvider` and the `add-provider` agent tool; Anthropic-style packages (`@opencode/ai/providers/anthropic`, `@ai-sdk/anthropic`) are discovered with the Anthropic Messages wire protocol (`x-api-key` + `anthropic-version`, `display_name`).
- **`/add-model` TUI command** (alias `/add-models`, RPC `addModel`): manually add model IDs per provider; IDs are validated, enriched with models.dev metadata and written to `providers.<id>.models` in the project config (transactional, comment-preserving). When the config declares this plugin, the provider is opted into `options.providers.<id>.discover = true` in the same write so discovery keeps running alongside the manual models.
- **`modelPrefix` plugin option**: injects a provider's models under `<prefix>-<modelID>` (unique per provider) while requests still send the real upstream model ID — fixes duplicate model IDs from different providers not showing up or being ambiguous in the model picker.
- Package and repository renamed: npm `@plangto/opencode_fc_additionals_v2`, repo `Plangto/opencode_fc_additionals`.
- Startup and on-eligibility discovery with last-good inventory retention on outages/empty responses and stale-ID removal on successful refresh; no polling.
- `refresh-models` and `add-provider` agent tools and the `@plangto/opencode_fc_additionals_v2` RPC service (`status`, `refresh`, `addProvider`).
- Integration auth: key + legacy `OPENCODE_LOCAL_<ID>_API_KEY` env methods, credential resolution for discovery, key storage via `integration.connect.key`.
- TUI `/add-provider` wizard and `/reload-models` (`/refresh-models`) commands over RPC.
- JSONC-safe, atomic persistence of `providers.<id>` into the project `opencode.json(c)`, locked on the real config path across aliases and processes, with conflict detection against other writers.

### Security
- Discovery authenticates with the credential OpenCode execution uses (active connection first, then `settings.apiKey`); discovered inventory is bound to its source (URL, package, integration) and connection and is dropped, not retained, when either changes.
- The `add-provider` agent tool adds new providers credential-free and only on already approved origins (configured dynamic providers or plugin option `agentOrigins`); updates of an existing provider on its same approved origin use that provider's active credential (what execution already sends there). Other requests return `approval_required` without network access or writes. Interactive RPC/TUI updates never move existing credentials to a new origin.
- Base URLs with user info, query strings or fragments are rejected before any request or write; only same-origin redirects are followed. The `/models` request always stays on the base URL's origin, including for authority-looking base paths such as `https://host//other.host/v1`.
- Diagnostics never include remote response bodies and redact every known secret in raw and encoded forms.
- Session-added providers stop being injected once OpenCode's config provides them and are retired when the config deletes or changes them.
- Explicit config models opt a provider out even when their IDs equal discovered ones (from any config layer, checked by a fold without the plugin's injections); `discover: true` still opts in.
- Adds and updates are bound to the provider state they started from: if the provider is deleted, edited, or taken over by config while discovery or the config lock is pending, the result is `conflict` and nothing is written; the file entry is re-checked inside the locked write, and the saved entry (exact URL and package) and OpenCode's folded source (the starting or the saved one) again after the final ownership fold, before models are applied or a key is stored; injections stay off until that decision, so a config takeover folded during the final file read (including explicit models with discovered IDs) also returns `conflict`.
- Config locks are never broken by age: only a provably dead owner on the same host and PID namespace (PID gone or reused, or an earlier boot) loses its lock; breakers serialize on an exclusive `<lock>.break` marker and remove only the exact dead record re-read under it (never renaming a live lock aside), and a marker left by a crash makes dead-owner recovery report `busy` for manual removal; holders re-verify lock ownership and the config symlink target immediately before committing.
- RPC/tool cancellation and plugin cleanup abort in-flight discovery, settle queued calls and prevent later writes, key storage and reloads.
