# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **V2 package 1.7.47**: trash delete icon on every Desktop GUI model row and TUI deletion of any model (custom models removed from config; discovered models hidden from the current inventory/cache until an explicit refresh rediscovers them); add-provider flows infer the API style from the pasted URL/endpoint (Anthropic hosts, `/anthropic` paths, `/messages`; `/messages` and `/chat/completions` stripped before `/models`) with no manual selector.
- **V2 package 1.7.45**: the Providers+ TUI detail view has a "Delete custom model…" action (key `x`) backed by the new `runRemoveModel` flow; it offers only config-defined custom models, confirms, calls the `removeModel` RPC and reopens the same provider.
- **V1 package 2.5.7**: new `/delete-model` TUI command and "Delete model…" action in the `/providers` provider menu remove one model from `provider.<id>.models` while preserving comments and other config entries; `removeModelFromLocalConfig` persists it.
- **V2 package 1.7.44**: Providers+ provider list rows have a trash delete button and every config-defined custom model row has a trash delete button; the new `removeModel` RPC deletes a custom model from the global config and clears its plugin options while rejecting discovered models.
- **V2 package 1.7.15-1.7.26**: new `updateProvider` RPC changes a provider's display name, base URL or ID (renaming moves `providers.<id>` and this plugin's per-provider options). The Desktop GUI Edit button opens one modal dialog for ID, display name and base URL. The V2 TUI Providers+ detail view has an **Edit provider** action (key `e`) with the same fields prefilled. Account rows have an **Edit** modal for account name and API key; the key is hidden as dots with an eye button inside the field to show or hide it (`getAccountKey` RPC reads it on demand). See `packages/v2/CHANGELOG.md`.
- **V1 TUI parity:** new `/providers` Providers+ menu (provider list, add, refresh all, edit, add models, reload one provider, auto refresh, model settings, delete), plus `/delete-provider`, `/model-settings` and per-provider 5h `autoRefresh` with a server timer. New `delete-provider` and `model-settings` agent tools.

### Changed
- **V2 package 1.7.47**: per-provider 5h auto refresh now defaults on (absent option runs startup discovery and the 5h timer; explicit `autoRefresh: false` disables both; newly added providers persist `false`); removed the global refresh-on-add setting from Settings+ and all plumbing; Desktop GUI provider rows show the model count, omit the base URL, wrap their right-aligned action buttons for narrow windows and use a `chevron-right` Open icon; TUI rows omit the base URL. Versions, GUI manifest and READMEs updated.
- **V1 package 2.5.9**: `/add-provider` and discovery infer the API style from the pasted URL/endpoint (Anthropic hosts, `/anthropic` paths, `/messages` endpoints) with no manual API Style prompt, and `/messages` or `/chat/completions` endpoints have that suffix stripped before `/models`. Per-provider 5h auto refresh is now default on (explicit `autoRefresh: false` disables the timer and startup discovery), newly added providers start with `autoRefresh: false`, and the Providers+ toggle persists `true`/`false` explicitly.
- **V2 package 1.7.46**: Desktop GUI provider-list **Open** and model-row **Settings** text controls are now icon-only `settings-gear` buttons with accessible labels and the same handlers/disabled state. Warm startups replay cached models immediately and refresh those providers in the background (startup endpoint discovery capped at 15s), so status and provider actions never wait behind a slow endpoint's full request timeout.
- **V1 package 2.5.8**: version, changelog and README sync with V2 1.7.46 (no V1 runtime changes).
- **V2 package 1.7.45**: Desktop GUI edit/delete controls are icon-only buttons (`edit` / `trash`) on provider list rows, account rows, the provider detail view and custom model rows; the detail view Delete provider button moved to the visible top action row above the accounts and model list and the old bottom text button was removed. Versions, GUI manifest and READMEs updated.
- **V2 package 1.7.44**: version, GUI manifest and README updated for the custom-model delete flow and provider list delete buttons.
- **V2 package 1.7.43**: GUI manifest version/schema and README install version updated; V2 dev dependencies aligned with `@opencode/plugin` 2.6.4 and `@opentui` 0.8+; newer plugin type compatibility fixes.
- **V2 package 1.7.42**: the `Subagents` row uses OpenCode's own chevron icon (`chevron-right` / `chevron-down`) at the end of the row.
- **V2 package 1.7.41**: composer button shows `Auto-compact · Off` or the main threshold; the `Subagents` section is a plain row with text first and a chevron at the end. Subagent auto-compact works while main auto-compact is off.
- **V2 package 1.7.40**: the composer has one `Auto-compact` button that opens a modal with current session controls and a collapsible `Subagents` section (field label is just `Threshold (tokens)`). Subagent auto-compact is now stored per session and applies only to subagents of that session.
- **V1 package 2.5.5 and V2 package 1.7.39**: provider refreshes now run up to 3 at once and queue extra refresh clicks instead of locking behind one provider. V1 startup config discovery also uses 3 workers, and V2 plugin startup no longer waits for session setting storage scans (the scans run in parallel, and the models.dev cache parse is reused).
- **V2 package 1.7.39**: added subagents auto-compact (shared threshold and queue option for sessions with a `parentID`) in `/session-context` and the Desktop GUI, and changed the GUI auto-compact control from a full modal to an inline dropdown with current session and subagents fields.
- **V1 package 2.5.4 and V2 package 1.7.38**: model names now use endpoint `name`, then endpoint `display_name`, then the raw model ID. models.dev names no longer replace raw IDs for discovered or manually added models.
- **V1 package 2.5.3**: V1 model names now pick the best matching models.dev entry when multiple providers share a model ID (endpoint host and exact ID win), and the models.dev cache respects `XDG_CACHE_HOME`.
- **V1 package 2.5.2 and V2 package 1.7.37**: friendly model names are now the default (`displayStyle: "name"`) for all providers and future discoveries in V1, V2, TUI and GUI. The plugin uses the endpoint name first, then models.dev metadata, then the raw model ID. Full IDs remain available with `displayStyle: "slug"`.
- **V1 package 2.5.1 and V2 package 1.7.31**: added the `opencode-plugin` npm keyword to improve plugin directory discoverability.
- **V2 package 1.7.30**: removed the **Turn off** button from the Desktop GUI auto-compact modal (leave the threshold empty and save to turn it off) and clarified its threshold and Queue notes.

### Fixed
- **V1 package 2.5.6**: the server clears its auto-refresh timer on the new V1 `dispose` hook, and the TUI accepts the optional legacy `api.command` API on newer V1 hosts.
- **V2 package 1.7.43**: GUI contract type fixes (result fields, host editor type, `iconButton` prop, timer callbacks), removed private plugin type import, and RPC README completeness.
- **V2 package 1.7.36**: recheck provider eligibility after a missing or stale models.dev catalog loads, and clear the cached catalog model index on refresh.
- **V2 package 1.7.35**: account management for explicitly modeled configured providers, and avoid unneeded models.dev cache parsing during provider folds.
- **V2 package 1.7.34**: configured providers without a `models` key stay eligible when a built-in catalog provider has the same ID (for example `sandbase`).
- **V2 package 1.7.33**: cached account status reads, skipped duplicate auto-compact transcript reads after step events, and split the V2 server tests for faster runs.
- **V2 package 1.7.32**: fixed refreshed and discovered models disappearing from the OpenCode Desktop model picker by keeping `time.released` at 0, and sped up auto-compact hooks and model refresh.
- **V2 package 1.7.29**: auto-compact re-reads fresh transcript tokens on hooks so it triggers reliably, turning it off cancels a still-queued compaction, and each session has a queue toggle (off by default; on queues, off sends without queue) in the GUI auto-compact modal and TUI `/session-context`.
- **Edit provider keeps keys, accounts and model IDs:** V2 `updateProvider` now captures the provider's stored key accounts before a rename, copies them to the new provider ID (active account stays active), removes the old copies when all moved, and re-discovers models under the new ID. Config models and plugin options move with the provider. V1 rename keeps the provider object (models, config API key/options) and warns when a key was stored in the auth store, because OpenCode keys auth entries by provider ID.

## [2.4.0] - 2026-12-21

### Added
- `/edit-provider` TUI command: pick an existing provider, then change its Provider ID, display name or Base URL (current values are prefilled). Only changed fields are written to the global config; renaming moves the whole `provider.<id>` entry. Restart OpenCode to apply provider changes.
- `edit-provider` agent tool: lets the AI agent change a provider's ID, display name or base URL in the global config (works in web, desktop and TUI).

### Fixed
- **V2 package 1.7.14**: Auto-compact uses OpenCode's own small neutral button, content-sized (no stretched background).
- **V2 package 1.7.13**: Auto-compact is a small rounded pill with its own background, content-sized so it does not cover text behind its row.
- **V2 package 1.7.12**: Auto-compact button moved to OpenCode's `composer.before` slot, left-aligned directly above the writing box (out of the session header).
- **V2 package 1.7.11**: saving an auto-compact threshold no longer queues compaction immediately (only real activity at/past the threshold does); empty/0 now clears the header status; dialog note reduced to "Leave empty to turn off." and verbose toast note removed.
- **V2 package 1.7.10**: Auto-compact moved to OpenCode's session header beside the context usage ring (`session.header`), off Settings+.
- **V2 package 1.7.9**: model `Settings` button restored, settings show effective Max input/Max output values, max context removed as a separate option.
- **V2 package 1.7.8**: remember the last active chat so Auto-compact stays visible on Settings+ → This chat.
- **V2 package 1.7.7**: fixed refreshed models being skipped in the OpenCode model picker (stale candidate/source check and post-refresh reload retry).
- **V2 package 1.7.6**: simplified thinking badge, removed the `session.panel.end` slot (it belongs to the side-panel tab strip and disturbed the Context panel), and moved per-chat Auto-compact into Settings+ → This chat.
- **V2 package 1.7.5**: removed duplicate Providers+ headings/group title in GUI, and applied the configured provider request timeout to plugin endpoint discovery requests too.
- **V2 package 1.7.4**: slim Auto-compact-only Context panel row (`Off` / `On · x tokens`) with no extra notes/card, and auto-compact only queues OpenCode's native `session.compact` when available (never forces a fallback).
- **V2 package 1.7.3**: fixed blank Settings+/Providers+ settings pages (native page-scroll rows instead of a collapsing fixed-height scroll root; guarded render/registration), moved thinking out of Providers+ into OpenCode's native model picker (per-session variant), simplified the Context panel to one compact auto-compact settings row, and removed context-limit controls from the GUI Context panel and TUI flow.
- **V2 package 1.7.2**: restored the shared settings page/command title to **Settings+** with description **opencode_fc_additionals settings**.
- **V2 package 1.7.1**: fixed empty Providers+ / settings pages in the Desktop GUI (unsupported slash aliases caused the window plugin setup to be rejected), renamed the shared settings page/command to **opencode_fc_additionals settings**, and moved session context limit + auto-compact controls into OpenCode Desktop's own **Context** panel (`session.panel.end`) instead of a composer pill above the chat; removed the TUI composer-top button. See `packages/v2/CHANGELOG.md`.

### Added
- **V2 package 1.7.0**: per-session thinking level/effort via `setSessionThinking` (stored under `sessionThinking/<sessionID>` and applied as the session's native variant, never a global default), a shared **Settings+** surface (`/settings-plus`; GUI settings page + TUI flow) holding the provider request timeout, and session context/auto-compact moved into OpenCode's own composer UI (Desktop composer pill and TUI `session.composer.top` button) instead of Providers+. Also fixes immediate provider deletion in the GUI, queues rapid auto refresh toggles with optimistic state and genuine-failure-only rollback, avoids rewriting unchanged config on idempotent saves, and updates the README Freebuff wording. See `packages/v2/CHANGELOG.md`.

### Changed
- **V2 package 1.6.0**: configurable provider request timeout (default 180s via `requestTimeoutSeconds` / `settings.timeout`), per-session auto-compact token threshold alongside the session context limit (queued without interrupting the active turn), failed refreshes keep previous model IDs until a successful refresh, custom models are protected from discovery refresh, add-model requires max input/output tokens with 128000/4096 defaults, and new custom models default to thinking off. See `packages/v2/CHANGELOG.md`.
- **V2 package 1.5.5**: setting saves (auto refresh, default thinking, model limits) no longer queue behind discovery or waiting status calls during config-save plugin hot reloads; the next plugin generation reuses matching cached inventories instead of re-fetching endpoints, and the GUI retries saves interrupted by the reload. See `packages/v2/CHANGELOG.md`.
- **V2 package 1.5.4**: fixed a stale models.dev cache write race and shipped the 1.5.3 GUI auto refresh/detail-view fixes. See `packages/v2/CHANGELOG.md`.
- **V2 package 1.5.3**: auto refresh toggle and model setting edits update the Desktop GUI row in place without bouncing back to the provider list, preserve the open provider across config-save plugin hot reloads, and flip immediately in the TUI too. See `packages/v2/CHANGELOG.md`.
- **V2 package 1.5.0**: thinking level is now chosen and saved per chat/session through OpenCode's native model variant picker, while `Providers+` saves the model's **default thinking** level as OpenCode's `experimental.defaultVariant` instead of rewriting provider settings; toggle+effort models expose an explicit `off` variant. See `packages/v2/CHANGELOG.md`.

## [2.3.0] - 2026-12-20

### Added
- Anthropic Messages API style: choose `openai` (OpenAI-compatible) or `anthropic` wire protocol per provider - in the `/add-provider` TUI wizard, the `add-provider` agent tool, or provider config (`apiStyle`). Anthropic-style discovery authenticates with `x-api-key` + `anthropic-version` and reads `display_name`.
- `/add-model` TUI command (aliases `/add-models`): manually add model IDs per provider; IDs are validated, enriched with models.dev metadata and saved to the provider's `models` in config. Discovery keeps running alongside (`dynamic: true` is set automatically).
- `modelPrefix` provider config key: prefixes discovered models' display names so duplicate model IDs from different providers stay distinguishable in the model picker.
- **V2 package 1.1.0**: model `type` support, including **decision models** - OpenCode model kinds (`chat` default, `decision`, `image`, `video`, `realtime`, `embedding`, `transcription`) are validated, preserved from discovery/models.dev or selected when adding model IDs (default `chat`), persisted under `providers.<id>.models.<modelID>.type`, shown in `Providers+` metadata (with a badge for non-chat types), and reported via RPC `status` `modelDetails[].type`; `addModel` accepts an optional `type`. Discovery maps known types onto native model drafts so OpenCode routes decision/classifier models away from chat sessions/tools. See `packages/v2/CHANGELOG.md`.
- **V2 package 1.0.3**: `Providers+` TUI (`/providers` command titled "Providers+", top hint `opencode_fc_additionals` as the umbrella for future additions, and a clickable `Providers+` status-bar entry) listing configured providers with add-provider and refresh-all actions, all provider model IDs with full metadata, add-model, per-provider reload, a per-provider **5-hour auto refresh toggle** (default off, `setAutoRefresh` RPC, persisted per provider under the plugin options), and per-provider/model **thinking level/effort selection** (models.dev `reasoning_options`, model variants, `setModelThinking` RPC, persisted under `options.providers.<provider>.models.<modelID>.thinking`). Legacy V2 TUI slash commands (`/add-provider`, `/add-model`, `/reload-models`) were removed. Also fixes models.dev `status: "deprecated"` hiding still-served models (e.g. `deepseek-v4.1-flash`). See `packages/v2/CHANGELOG.md`.

### Changed
- Discovery now MERGES into a provider's `models` instead of replacing them: manually added models survive every discovery and reload.
- Provider endpoint requests use `Accept: application/json` auth styles per API style; Anthropic-style endpoints list models via `display_name`.

### Added (renamed package)
- Package and repository renamed: npm `@plangto/opencode_fc_additionals`, repo `Plangto/opencode_fc_additionals` (previously `b3nw/opencode-dynamic-custom-providers`).
- OpenCode V2 support ships as a separate package, `@plangto/opencode_fc_additionals_v2`, in `packages/v2` (see its README and CHANGELOG). This package remains the OpenCode V1 plugin.

### Security
- Model discovery now keeps the `/models` request on the base URL's origin. Before, a base URL path starting with `//` (for example `https://host//other.host/v1`) sent the request and API key to `other.host`.

## [2.2.0] - 2026-05-23

### Added
- `add-provider` server tool for web/desktop provider setup (no TUI required)
- `refresh-models` server tool now performs full live re-discovery and config update (previously only cleared cache)

### Changed
- Extracted shared command logic into `src/commands.ts` to deduplicate between TUI commands and server tools
- Refactored TUI `/add-provider` and `/reload-models` to use shared logic

## [2.0.0] - 2026-05-21

### Added
- Automatic model discovery from any provider with a `baseURL` at startup
- [models.dev](https://models.dev) metadata enrichment (context windows, costs, capabilities, modalities)
- `/add-provider` TUI slash command for interactive provider setup
- `/reload-models` TUI slash command for in-session model re-discovery
- `refresh-models` server tool to clear the models.dev metadata cache
- `displayStyle` option to control model display names (`slug` vs `name`)
- Security: URL validation, model ID sanitization, error message redaction
- Stale cache fallback when models.dev is unreachable
- Environment variable support for API keys (`OPENCODE_LOCAL_<ID>_API_KEY`)
