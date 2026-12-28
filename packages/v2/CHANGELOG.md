# Changelog

All notable changes to `@plangto/opencode_fc_additionals_v2` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.7.47] - 2026-12-28

### Added
- **Delete any model:** the Desktop GUI shows a trash delete icon on every model row and the TUI deletes any model, not only config-defined custom models. Custom models are still removed from `providers.<id>.models`; discovered models are hidden from the current inventory and cache until an explicit refresh rediscovers them, and `status` reflects the removal immediately.
- **API style auto-detection:** the GUI and TUI add-provider flows no longer show a manual API style selector. The server infers `anthropic` from Anthropic hostnames, `/anthropic` paths and `/messages` endpoints (otherwise `openai`), and `modelsURL` strips trailing `/messages` or `/chat/completions` before appending `/models`.

### Changed
- **Per-provider 5h auto refresh defaults on:** providers without an `autoRefresh` option now auto-refresh every 5 hours and run startup discovery; explicit `autoRefresh: false` disables both for that provider (explicit refresh still fetches). Newly added providers persist `autoRefresh: false` in the plugin options so they start off, while existing default-on providers keep their setting. `status` reports `autoRefresh: true` for default-on providers and omits it when off.
- **Removed global refresh-on-add:** the Settings+ GUI row, TUI entry, RPC/service/persist/cache plumbing for the global setting are gone; Settings+ only holds the provider request timeout.
- **Provider row cleanup:** Desktop GUI provider rows show the model count, omit the base URL, move action buttons into a wrapping right-aligned row so they fit narrow windows, and use a `chevron-right` Open icon (provider settings stay in the opened provider window). TUI provider list rows also omit the base URL and show the model count.
- READMEs, install pins and GUI manifest updated to 1.7.47.

## [1.7.46] - 2026-12-28

### Changed
- **GUI icon-only open/settings controls:** provider list row **Open** and model row **Settings** are now icon-only `ui.iconButton` controls using `settings-gear` (ghost, small) with accessible labels (`Open provider <id>`, `Model settings <model>`), keeping their handlers and disabled state.
- **Cached startup refresh:** providers with a cached inventory refresh their endpoint in the background instead of holding the main queue or settled status; the first settled status waits briefly for fast endpoints, then returns the cached models. Startup endpoint discovery is capped at 15 seconds even when `requestTimeoutSeconds` is larger.
- README install pin updated to 1.7.46.

### Fixed
- Warm startups no longer stall status, provider actions or the Desktop GUI behind a dead endpoint's 180-second request timeout, and cached models stay immediately available in both the host model list and `status`.
- A detached startup result can never overwrite a newer explicit refresh or a provider removed/replaced in the meantime, while credential/config changes that clear attempts still trigger discovery.

## [1.7.45] - 2026-12-24

### Added
- **TUI custom model delete:** the `Providers+` detail view has a **Delete custom model…** action (key `x`) backed by the new `runRemoveModel` flow. It offers only providers with config-defined custom models and only those models, confirms, calls the `removeModel` RPC, and reports errors/success as toasts; the dialog closes while the picker/confirmation runs and reopens at the same provider afterward.

### Changed
- **GUI edit/delete controls are icon buttons:** provider list row Edit and Delete, account row Edit and Delete, and detail view Edit provider and Delete provider now use icon-only `ui.iconButton` controls (`edit` / `trash`, ghost, small) with accessible labels and the same disabled states as before.
- **GUI detail view Delete provider moved:** deletion moved from the bottom text button after the model list to the top action row beside Edit provider, Refresh models and Add model IDs so it is visible without scrolling; the bottom button was removed.
- README install pin updated to 1.7.45.

## [1.7.44] - 2026-12-24

### Added
- **GUI provider list delete buttons:** every provider row in the `Providers+` list now has a trash delete button with the same confirmation, optimistic removal and stale-status protection as the detail view's **Delete provider** button.
- **GUI custom model delete buttons + `removeModel` RPC:** each config-defined custom model row (`source: "custom"`) has a trash delete button; discovered models never show one. `removeModel({ providerID, modelID })` deletes the model from `providers.<id>.models` and clears matching model overrides from all matching plugin option entries, while rejecting discovered, unknown or missing-provider IDs as `invalid`.

## [1.7.43] - 2026-12-23

### Changed
- **GUI manifest:** `gui/plugin.toml` now matches the package version and points to the official contract 1.22 schema; README install examples use the current version.
- **V2 host compatibility:** dev dependencies now match the declared `@opencode/plugin >=2.6.4 <3` peer range (`@opencode/plugin`/`@opencode/theme` 2.6.4, `@opentui/*` 0.9.18, peer minimum `>=0.8.0`).

### Fixed
- **Newer `@opencode/plugin` types:** replaced the removed private `DeepMutable` import with a local type and fixed the branded variant typing.
- **Desktop GUI contract types:** corrected `RefreshResult` and `ActionResult` fields, used the full host `Editor` type, removed the invalid `iconButton` `raise` prop, and fixed host `setTimeout` callback typing.
- **RPC docs:** README lists `editAccount` and `getAccountKey`.

## [1.7.42] - 2026-12-23

### Changed
- **Subagents dropdown icon:** use the app's own `chevron-right` / `chevron-down` icon at the end of the `Subagents` row instead of a text arrow.

## [1.7.41] - 2026-12-23

### Changed
- **Auto-compact controls:** the composer button shows the main session state (`Auto-compact · Off` or `Auto-compact · 100k`). The `Subagents` section is now a plain clickable row with the label on the left and a chevron on the right, with no button background. Subagent auto-compact still runs when the main session auto-compact is off.

## [1.7.40] - 2026-12-23

### Changed
- **Auto-compact GUI layout:** the composer now has one `Auto-compact` button. It opens a modal with current session controls and a collapsible `Subagents` section. Both sections use the plain `Threshold (tokens)` label.

### Fixed
- **Subagent auto-compact scope:** the subagent threshold now applies only to subagents of the session that set it (`subagentAutoCompact/<sessionID>` storage). Other sessions and their subagents are not affected.

## [1.7.39] - 2026-12-23

### Added
- **Subagents auto-compact:** a shared threshold and queue option for subagent sessions (detected by `parentID`), stored under `subagentAutoCompact`, with `subagentTokens`/`subagentQueue` on `setSessionAutoCompact` and `subagentAutoCompactAt`/`subagentAutoCompactQueue` from `getSessionContext`. Turning it off cancels queued subagent compaction.

### Changed
- **Auto-compact dropdown:** the Desktop GUI composer control now opens an inline dropdown (not a full modal) with current session and subagents threshold fields and queue switches. `/session-context` now asks for both current session and subagents settings.
- **Concurrent refresh queue:** refresh tasks run up to 3 providers at once and queue extra refreshes, including startup discovery and auto refresh, instead of one global lock.
- **Faster startup:** session setting storage scans no longer block plugin registration and run in parallel; repeated models.dev cache reads reuse the parsed result.

## [1.7.38] - 2026-12-23

### Changed
- **Model name order:** use endpoint `name`, then endpoint `display_name`, then the raw model ID. models.dev metadata still supplies limits, cost and capabilities, but it no longer changes the displayed model name.

## [1.7.37] - 2026-12-23

### Changed
- **Friendly model names by default:** new and existing providers use `displayStyle: "name"` unless they explicitly set `"slug"`. Endpoint names come first, then models.dev metadata names, then the raw model ID. This applies to the server, Desktop GUI, TUI and future discovered models.

## [1.7.36] - 2026-12-23

### Fixed
- **Missing or stale models.dev cache:** after the catalog loads, the plugin re-folds providers and retries discovery, so catalog-named config providers such as `sandbase` do not stay hidden. Refreshing the catalog also clears the cached catalog model index.

## [1.7.35] - 2026-12-23

### Fixed
- **Accounts on explicitly modeled providers:** configured providers with explicit models can be managed in Providers+ even when the host links their credential integration.
- **Startup cost:** the cached models.dev catalog is read only when a provider actually needs catalog ownership checking.

## [1.7.34] - 2026-12-23

### Fixed
- **Configured providers hidden by the built-in catalog:** a provider declared in the global config without a `models` key (for example `sandbase`) stays eligible for discovery when OpenCode's built-in catalog already has models with that ID. Explicit models from another config layer still take ownership.

## [1.7.33] - 2026-12-23

### Changed
- **Further speedups:** status calls reuse the account cache for 3 seconds, auto-compact reuses token counts delivered by a recent step event instead of reading the transcript again, and the large V2 server test file is split so test files run faster in parallel.

## [1.7.32] - 2026-12-23

### Fixed
- **Refreshed and discovered models stay visible in the OpenCode Desktop model picker:** the plugin no longer mirrors models.dev `release_date` into OpenCode's `time.released`. Desktop v2.6.6 hides models whose release is older than six months and collapses same-family models to only the newest one, which made refreshed/discovered models disappear from the picker. Plugin-created native models and manual `addModel` config models now always use `time.released = 0` (no release date is persisted to config), and cached inventories from older versions are corrected when injected. `family` is still preserved for provider timeout behavior.
- **Faster auto-compact and model refresh:** auto-compact hooks skip sessions without a setting, share overlapping transcript reads, and do not block the host turn. Manual refresh uses a lighter ownership check (models only, no integration reload), account lookups run in parallel, the Desktop panel adopts the refresh result directly, and refresh keeps the current models.dev catalog while the new one downloads.

## [1.7.31] - 2026-12-22

### Changed
- Added the `opencode-plugin` npm keyword to improve plugin directory discoverability.

## [1.7.30] - 2026-12-22

### Changed
- **Cleaner auto-compact modal:** removed the separate **Turn off** button from the Desktop GUI modal (leave the threshold empty and save to turn auto-compact off) and clarified the modal notes for the threshold and Queue options.

## [1.7.29] - 2026-12-22

### Fixed
- **Auto-compact now triggers reliably:** step/idle hooks always re-read the current session transcript instead of reusing a stale cached token count, and compaction completion no longer stores the summarization call's token usage as the session's context size.
- **Turning off cancels queued compaction:** the plugin tracks the inbox ID returned by `session.compact`, cancels a still-queued auto-compaction when auto-compact is turned off (or changed), and clears pending state when the inbox item is cancelled or delivered.

### Added
- **Per-session queue option (default off):** auto-compact can send without queue (`host.session.compact({ sessionID })`) or queue behind the current turn (`delivery: "queue"`). The Desktop GUI opens one **Auto-compact** modal with the threshold field, a **Queue** switch and **Turn off**; `/session-context` in the TUI prompts for the mode. Stored under `sessionAutoCompact/` as `{ tokens, queue? }` and exposed through `setSessionAutoCompact({ sessionID, tokens, queue? })`, `autoCompactQueue` in `getSessionContext` and the `Auto-compact · <tokens> · Queue` button label.

## [1.7.28] - 2026-12-21

### Fixed
- **Auto-compact turn-off:** turning off a session threshold now also clears its cached token count and pending compaction state, and deleting a session removes its stored context, auto-compact and thinking settings.
- **Compaction safety:** the plugin no longer queues a compaction when the host has no compaction API, and it avoids leaving pending state behind.

## [1.7.27] - 2026-12-21

### Fixed
- **Account edit safety:** editing a stored account no longer tries to restore the active account when the active connection is an environment variable or the host cannot switch credentials. The plugin now reports the problem before changing anything.
- **Edit button visibility:** the GUI and TUI now show the Edit account action only for API key accounts. OAuth and external accounts can still be removed, but they cannot be edited.

## [1.7.26] - 2026-12-21

### Fixed
- **Windows config replace race:** the final temp-file rename now retries briefly on `EPERM`, `EBUSY` and `EACCES` when another process has the config file open for a moment. This stops failed saves during concurrent config writes on Windows.
- **RPC contract test:** the server test now lists the `editAccount` and `getAccountKey` methods. This unblocks the release workflow.

## [1.7.25] - 2026-12-21

### Changed
- **Eye icon order:** the hidden key now shows a slashed eye, and the visible key shows an open eye. The icon still stays white in both states.

## [1.7.24] - 2026-12-21

### Fixed
- **Eye button now reveals the account key:** the Edit account field no longer uses the host password mask, which stayed on after the eye press. It now shows dots in a read-only masked field and switches to the real editable key field when the eye is pressed. The key is hidden again on reopen.
- **Eye icon and color:** the button changes between an eye icon and a slashed eye icon, and stays white in both states. Removed the note under the API key field.

### Added
- **Add account and Add provider modals:** both flows now use modal dialogs with Account name / Provider ID, Display name, Base URL, API style, and an API key field with the same eye button. The provider modal keeps the OpenAI-compatible and Anthropic Messages styles. Prompt flows remain as a fallback when dialogs are unavailable. TUI and V1 use the host's native prompt, which has no eye button support.

## [1.7.23] - 2026-12-21

### Added
- **Show or hide an account API key:** the Edit account modal now loads the current API key into the API key field, hidden as dots. A small eye button inside the field shows the key as text and hides it again. The key is hidden again when the modal reopens. Leaving the key unchanged keeps it; changing it replaces the stored key. Added the `getAccountKey` RPC, which reads the key only when the modal asks for it. Status calls and other results still omit keys.

## [1.7.22] - 2026-12-21

### Added
- **Edit accounts:** every stored API key account row has an **Edit** button. It opens the same style modal dialog as Edit provider, with Account name and New API key fields. Leave the key empty to keep the current key. The active account stays active, and the edited account's old credential is replaced. Also available in the TUI accounts menu and as the `editAccount` RPC.

## [1.7.21] - 2026-12-21

### Changed
- **Edit provider:** removed the extra **Edit (prompts)** button from the provider detail view. Use the single **Edit provider** button; the prompt flow stays only as an automatic fallback when host text editors or dialogs are unavailable.
- **Auto refresh toggle:** removed the changing "saving..." label and busy-key state, so toggling does not shift the row or flash busy indicators. The switch still flips at once, coalesces rapid clicks, and keeps the new state through status reloads.

## [1.7.20] - 2026-12-21

### Fixed
- **Edit provider keeps keys, accounts and model IDs:** renaming a provider now copies its stored key accounts to the new provider ID before OpenCode reloads, keeps the same active account, removes the old copies when every account moved, and re-discovers models under the new ID. Config `providers.<id>.models` and plugin options move with the rename. OAuth/external accounts cannot be copied; the result message names them.

### Added
- **TUI parity with the Desktop GUI:** Providers+ detail now has **Accounts** (`u`: add/switch/remove accounts) and **Delete provider** (`d`), and choosing a model opens **Model Settings** for max input/output tokens. New RPC client methods: `removeProvider`, `setModelLimit`, `addAccount`, `switchAccount`, `removeAccount`.

## [1.7.19] - 2026-12-22

### Fixed
- **Edit provider modal:** layout and controls now match the official OpenCode Desktop form dialog: plain title row, divider, body, spacer footer, large fields, plain button handlers and host-managed auto-focus of the first field. Removed the forced `Focus()` call after open. Added an explicit **Edit (prompts)** button on the provider detail page as a fallback that uses the native prompt dialogs.

## [1.7.18] - 2026-12-22

### Fixed
- **Edit provider modal:** text fields now use host editors created once at plugin setup (in fixed order) and the first field gets focus on open, so typing works. Save and Cancel use plain button handlers and render directly, so both work. Cancel stays enabled while saving. If host text editors or custom dialogs are unavailable, Edit falls back to the prompt dialogs.

## [1.7.17] - 2026-12-21

### Added
- **Edit provider in the TUI:** the Providers+ detail view has a new **Edit provider** action (key `e`) that opens a wizard for Provider ID, Display name and Base URL with the current values filled in. Only changed fields are sent to `updateProvider`. The provider list now shows the display name when it differs from the ID.

## [1.7.16] - 2026-12-21

### Changed
- **Edit provider dialog:** the Providers+ **Edit** button now opens one modal dialog for the provider. It shows which provider is being edited and has Provider ID, Display name and Base URL fields together, plus Cancel and Save buttons. Errors show inside the dialog.

## [1.7.15] - 2026-12-21

### Added
- **Edit provider:** new RPC method `updateProvider({ providerID, newProviderID?, name?, baseURL? })` changes a provider's display name, base URL or ID in the global OpenCode config (renaming also moves this plugin's per-provider options). The Desktop Providers+ list and detail have an **Edit** button. `status` now includes the provider `name`.

## [1.7.14] - 2026-12-21

### Changed
- **Auto-compact button style:** replaced the custom pill (which stretched its background across the composer width) with OpenCode's own small `neutral` button, kept content-sized on the left by a transparent row and spacer.

## [1.7.13] - 2026-12-21

### Changed
- **Auto-compact pill:** the button above the writing box now sits in a small rounded pill with its own background (`surface-2` fill, thin border); the label is muted while Off.
- **Non-blocking:** the slot is content-sized (no full-width row or backdrop), so it no longer covers the text behind its row.

## [1.7.12] - 2026-12-21

### Changed
- **Auto-compact UI moved above the writing box:** the button now uses OpenCode's `composer.before` slot (contract 1.22), rendering left-aligned directly above the composer as `Auto-compact · Off` / `Auto-compact · 100k`. It no longer occupies the session header, and it stays hidden on the new-session draft route (there is no session to compact yet).

## [1.7.11] - 2026-12-21

### Fixed
- **Saving auto-compact no longer compacts:** `setSessionAutoCompact` used to re-check usage immediately after saving, so clicking Save queued a compaction right away (even for thresholds far above the current usage). Compaction now only triggers on real session activity once the threshold is actually reached.
- **Off really turns off in the GUI:** saving `0` or an empty value clears the remembered threshold in the header button (previously the old value stayed displayed).

### Changed
- **Cleaner prompts:** the auto-compact dialog note is now just "Leave empty to turn off." (GUI and TUI), and the save toast no longer carries the long "without interrupting the AI" explanation.

## [1.7.10] - 2026-12-21

### Changed
- **Auto-compact UI:** removed the Settings+ → This chat row. OpenCode's Context panel has no content slot in contract 1.22 (`session.panel.end` is the side-panel tab strip and `data-slot` DOM injection is Electron-only), so Auto-compact now renders in OpenCode's own **session header** (`session.header` slot) right beside the context usage ring as a compact `Auto-compact · Off` / `Auto-compact · 100k` button that opens the threshold prompt.

## [1.7.9] - 2026-12-21

### Changed
- **Model Settings:** the per-model button is `Settings` again (not `Limits`). The dialog asks for **Max input** and **Max output** only, shows the effective numeric max input (falling back to context) instead of `default`, and max context is removed from the dialog and model metadata since it is the same as max input.

## [1.7.8] - 2026-12-21

### Fixed
- **Auto-compact missing on Settings+:** Settings routes carry no `sessionId`, so the `This chat` row could disappear after leaving a session. Remember the last active session from `App.RouteChanged` and fall back to it on Settings+.

## [1.7.7] - 2026-12-21

### Fixed
- **Refreshed models not showing in OpenCode's model picker:** `injectionsComplete()` no longer treats a missing/stale candidate as already injected; provider transform derives the live source when `candidates` is one fold behind; refresh retries the host provider/model reload once when injection is still incomplete, including the empty-candidate path.

## [1.7.6] - 2026-12-21

### Fixed
- **Thinking badge:** Providers+ models with thinking now show a simple `thinking` badge (TUI metadata line says `thinking`), no "in model picker" wording.
- **Auto-compact placement:** `session.panel.end` is OpenCode's side-panel tab strip, not the Context panel body, so contributing there interfered with the Context tab strip. Removed the slot entirely; per-chat Auto-compact now lives in **Settings+ → This chat** as a native settings row (`Auto-compact` with `Off` / `On · x tokens` status and Set/Change/Off).

## [1.7.5] - 2026-12-21

### Fixed
- **Settings+ page:** removed the stray `Providers+` group title from the Settings+ page (host already shows the page title).
- **Providers+ panel header:** removed the duplicate `opencode_fc_additionals` / `Providers+` custom heading; only the Add provider / Refresh all action row remains under the host's own title.
- **Provider request timeout:** the managed-provider timeout (`settings.timeout`, milliseconds) is also applied to the plugin's own endpoint discovery requests instead of the fixed 15s timeout, so changing it affects both model discovery and OpenCode provider requests.

## [1.7.4] - 2026-12-21

### Changed
- **Auto-compact row:** the Context panel now shows only a slim **Auto-compact** row with a plain status (`Off` or `On · 100k tokens`) and Set/Change/Off buttons; removed the used-token note, extra descriptions and the `settingsList` card that interfered with OpenCode's own context window elements.
- **Native compaction only:** reaching the auto-compact threshold queues OpenCode's own `session.compact` if the host provides it; if not, nothing is forced.

## [1.7.3] - 2026-12-21

### Fixed
- **Blank Settings+ / Providers+ settings pages:** settings pages no longer render inside a fixed-height `scrollY` root; they now use the host's page scroll with native `ui.settingsList` / `ui.settingsRow` cards, so their content is visible. Render and contribution registration are also guarded so one failure cannot blank the plugin or drop other contributions.
- **Thinking moved out of Providers+:** removed the thinking badges and picker from GUI/TUI Providers+ (and the add-model thinking prompt). Models already expose native OpenCode variants, so thinking level is chosen in OpenCode's own model picker and saved per chat. Model settings in GUI are now just **Limits** (max context/input/output).
- **Auto-compact placement:** the Context panel now shows a single compact native settings row for auto-compact (threshold + Set/Change/Off, used tokens in the description). The per-session **context limit** controls were removed from the GUI Context panel and TUI `/session-context` flow (the server RPC remains for compatibility).

## [1.7.2] - 2026-12-21

### Changed
- The shared settings page and command are titled **Settings+** again, with the description **opencode_fc_additionals settings** (id `settings-plus`, slash `/settings-plus`).

## [1.7.1] - 2026-12-21

### Fixed
- **Empty Providers+ and settings pages in the Desktop GUI:** the GUI command registered `/settings-plus` with an unsupported `slash.aliases` field, which made the host reject the window plugin during setup and drop all of its contributions. The GUI command now uses only the supported slash shape (the TUI still supports the `/fc-settings` alias), so Providers+ and settings pages load again.
- **Context controls placement:** removed the composer pill above the chat. The session context limit and auto-compact controls now render inside OpenCode Desktop's own **Context** panel (slot `session.panel.end`, only while the built-in `context:main` panel is visible); the TUI's chat-composer-top button was removed in favor of `/session-context`.

### Changed
- The shared settings page and TUI palette command are titled **opencode_fc_additionals settings** (id `settings-plus`, slash `/settings-plus`) instead of "Settings+".

## [1.7.0] - 2026-12-21

### Added
- **Per-session thinking level/effort:** the Providers+ thinking picker (TUI and Desktop GUI) and the add-model thinking prompt now save choices for the current chat through new RPC `setSessionThinking({ sessionID, providerID, modelID, enabled, effort? })` instead of writing a global model default. Choices are stored under `sessionThinking/<sessionID>` and applied as OpenCode's native session variant via `host.session.switchModel({ sessionID, model: { providerID, id, variant } })`; `getSessionContext` reports `thinkingPreferences`, and a prompt hook syncs native variant changes back into the session preference and restores it when a prompt re-sends the base model without a variant. Other sessions using the same provider/model keep their own effort; with no open chat the UI explains that thinking is per chat. `setModelThinking` remains for compatibility/model defaults.
- **Settings+ surface:** shared `opencode_fc_additionals` settings moved out of Providers+ into a dedicated **Settings+** page in the Desktop GUI (id `settings-plus`, command `/settings-plus`, alias `/fc-settings`) and a `/settings-plus` TUI flow. It currently holds the **Provider request timeout** (default 180s, 5-86400s); the timeout row and `o` binding were removed from Providers+.
- **Session context in OpenCode's own UI:** the per-session context limit and auto-compact menu now appears as a **Context** composer pill (`AddComposerPill`) in the Desktop GUI and a `session.composer.top` button in the TUI; the Session context & auto-compact row and `c` binding were removed from Providers+.

### Fixed
- **Delete provider disappeared immediately:** deleting a provider removes it from the Providers+ list and shared GUI cache at once without a racing status refresh, stale `config.updated` status reloads cannot resurrect it until the server confirms it is gone, and `removeProviderLocked` clears stale candidates/facts/custom models/overrides after the post-delete reload.
- **Auto refresh toggle stability:** rapid toggles are queued and only the latest state is saved, the switch stays optimistic across stale status reloads and reverts only on a genuine save failure, an interrupted save is confirmed from authoritative status before retrying, and idempotent plugin-option saves no longer rewrite an unchanged config file (preventing extra hot reloads).
- README wording now says the project used Freebuff for development.

## [1.6.0] - 2026-12-21

### Added
- **Configurable provider request timeout (default 180s):** plugin option `requestTimeoutSeconds` (whole seconds, 5-86400, default `180`) is applied at provider fold as OpenCode's `settings.timeout` (`seconds * 1000`) for managed providers that do not already set their own `timeout`. Providers with an explicit `settings.timeout` keep it, and unmanaged providers are not changed. Toggle it in Providers+ (list row or `o` key in the TUI), or over RPC with `getSettings` and `setRequestTimeout({ seconds })`; `status` also reports `requestTimeoutSeconds`. The value is persisted under the plugin's global `options.requestTimeoutSeconds` (session-only when no object plugin entry exists) and applied immediately.
- **Per-session auto-compact threshold:** set a token threshold alongside the session context limit. Token usage is tracked from `session.step.ended`/`session.step.failed` events, the optional `experimental.step`/`experimental.idle` hooks, and a `session.context` fallback. When usage reaches the threshold, the plugin queues a compaction (`host.session.compact({ sessionID, delivery: "queue" })`, falling back to the `compact` command) without interrupting the active turn; the threshold is stored under `sessionAutoCompact/` and exposed through `setSessionAutoCompact({ sessionID, tokens })` (`0` turns it off). `getSessionContext` now includes optional `autoCompactAt` and `usedTokens`; the Desktop GUI session card shows used/current/auto-compact tokens with Set/Change/Off controls, and `/session-context` asks for both the context limit and the auto-compact threshold.
- **Custom model protection and defaults:** model details from `status` now mark config-defined models as `source: "custom"` and discovered ones as `source: "discovered"`; custom models take precedence and are never deleted or refreshed by endpoint discovery. The add-model flows (TUI and GUI) require max input/output tokens with defaults `128000` / `4096`, the server fills missing limits with those defaults, and newly added custom models that can disable thinking default to thinking off (`{ enabled: false }`), with the picker listing `off` first.

### Changed
- **Failed refreshes keep previous model IDs:** a failed or empty refresh (including after an account/connection switch) now always keeps the provider's previous models for the same source until a later successful refresh replaces them; a changed connection schedules fresh discovery without clearing the visible inventory first. Source changes (URL, package, integration) still retire the old source's models during reconciliation.
- `status` `models`/`modelIDs` now derive from the effective model details, so manually added custom models are counted and listed.

## [1.5.5] - 2026-12-21

### Fixed
- **Slow setting saves after a config write:** interactive settings RPCs (`setAutoRefresh`, `setModelThinking`, `setModelLimit`) run on their own queue so they are no longer stuck behind startup/settings status calls or endpoint discovery during the config-save hot reload. Waiting `status` calls no longer occupy the mutation queue, and the freshly reloaded plugin generation reuses matching cached inventories for a short grace window after this plugin itself wrote config instead of re-fetching every provider endpoint (explicit refresh still fetches).
- **Settings saves during the hot reload:** the newly loaded plugin generation waits briefly for its first provider fold instead of rejecting a configured provider as unknown; the Desktop GUI retries idempotent settings saves when the RPC transport is interrupted by the reload.

## [1.5.4] - 2026-12-20

### Fixed
- **Stale models.dev cache after a catalog clear:** asynchronous catalog cache writes now check a generation token before committing, so an in-flight write from an older catalog cannot reappear after cache clearing and shadow fresh metadata (fixes intermittent missing models.dev limits on startup/tests).

## [1.5.3] - 2026-12-20

### Fixed
- **Auto refresh toggle no longer bounces the GUI back to the provider list:** toggling the 5-hour auto refresh switch updates the provider in place immediately (optimistic state, no status reload) and no longer clears the open provider when a config-save hot reload briefly returns an empty `/status`. The Desktop panel keeps the selected provider, its models and the last status snapshot in GUI plugin memory across hot reloads, retries transient status failures quietly, and clears the selection only after the provider is genuinely gone.
- **Smooth settings edits in the Desktop GUI:** saving default thinking, model limits or auto refresh patches the affected row in place instead of rebuilding from a full status fetch; the TUI auto refresh toggle also flips immediately before the RPC resolves and reverts on failure. Other actions keep the opened provider open while the reloaded server plugin settles.

## [1.5.2] - 2026-12-20

### Added
- **Per-session context limit with auto-compaction:** `/session-context` (TUI) and the **Session context** card in the Desktop Providers+ panel set a custom context window limit for the current session. The plugin adds a derived catalog model with the chosen `limit.context` and switches the session to it, so OpenCode's built-in auto-compaction starts near that limit. The override is saved in plugin storage and stays until reset (`0` or empty) or until the session switches to another model; a prompt hook restores the derived model if a TUI prompt re-sends the base model.
- **Add-model limits and default thinking:** the add-model wizards (TUI and Desktop GUI) now ask for optional max input tokens and max output tokens, save them on the model entry, and then ask for the default thinking level for each newly added model that supports thinking.

### Fixed
- **Intermittent "host not found" refresh failures:** model endpoint requests retry transient network errors (DNS, socket, connection refused) twice with short delays inside the existing timeout. Failed refreshes keep the last-fetched models for the same source and connection instead of dropping them; an unreadable credential identity no longer drops cached models.
- **Models missing from the OpenCode model picker:** provider/model injection is hardened so one model failure cannot hide other models. A failed ownership probe now always restores injections and schedules a reload retry, and refresh forces a model reload when injections are incomplete.

### Changed
- **UI busy state is scoped per button/action/model/provider:** refreshing one provider, reloading a provider, saving one model's thinking/limits, switching an account or adding models no longer locks every control in the TUI dialog or Desktop panel. Only the running action's own button is disabled.

## [1.5.1] - 2026-12-20

### Added
- **Offline/last-fetched model cache:** the last successful model inventory per provider is saved to `$XDG_CACHE_HOME/opencode-fc-additionals-v2/inventory.json` (model metadata only, no secrets) and replayed at startup. New chats and offline starts keep the previously fetched providers/models; a failed refresh keeps them for the same source and connection.

### Changed
- **Faster plugin startup and refresh:** startup now does one host provider/model reload instead of two, skips the ownership probe on the first fold when nothing was injected, and only reloads integrations before discovery for new providers. A refresh whose model list did not change updates timestamps without reloading the host.
- models.dev catalog loading starts early at plugin start and runs in parallel with the endpoint request; explicit/auto refresh keeps the disk catalog as an immediate fallback and downloads updates in the background. Catalog writes are asynchronous and atomic so the ~7 MB file never blocks startup.

## [1.5.0] - 2026-12-20

### Changed
- **Thinking level is now a per-chat/session choice with a saved model default:** the Providers+ thinking picker and `setModelThinking` RPC now set the model's OpenCode `experimental.defaultVariant` (the default variant for new chats) instead of rewriting provider `settings.reasoningEffort`, `effort` or `thinking`. Each chat keeps its own selected variant in OpenCode's native model picker and session state. UI labels, toasts and docs call this the **default thinking** level.
- `applyThinkingPreference` now only sets or clears `experimental.defaultVariant` and never touches provider settings; saved values that do not name an existing variant leave no stale default behind.
- Models whose models.dev `reasoning_options` combine a toggle with effort levels now expose an explicit `off` variant (`reasoningEffort: "none"` for OpenAI-compatible, `thinking: { type: "disabled" }` for Anthropic-style) so both the default and per-chat pickers can disable reasoning. Effort-only models keep their effort variants.

## [1.4.1] - 2026-12-20

### Fixed
- **Desktop GUI Providers+ list now scrolls:** the panel's root column takes the panel's bounded height (`grow: 1`, `minH: 0`) alongside `scrollY`, so long provider and model lists scroll inside the panel instead of overflowing and being clipped.
- **Faster Desktop GUI startup:** `status` RPC accepts `{ wait: false }` to return the current snapshot immediately without queueing behind in-flight startup discovery. The GUI paints configured providers right away, then settles once discovery finishes to fill in discovered models and accounts.
- **Real model limits and thinking levels:** models.dev metadata is now matched per provider (by provider ID or API host) instead of taking the first catalog hit for an ID. When the provider is custom, limits and thinking efforts come from the catalog consensus; endpoints that report context/output limits, pricing or reasoning parameters are honored too. This gives models such as `deepseek-v4.1-flash-1214` their real context/output limits and selectable thinking levels in OpenCode's own model picker, not only inside Providers+.
- **models.dev catalog loading no longer times out into defaults:** discovery reuses an existing cache file (including the older `opencode-dynamic-providers-v2` cache), serves stale cache immediately while refreshing in the background, allows up to 60s for the ~7 MB download, and backs off for 5 minutes after a failed fetch instead of retrying on every discovery.
- **Isolated consumer installs:** `@opentui/core`, `@opentui/solid` and `solid-js` are declared as optional peer dependencies (provided by the OpenCode host), and the release consumer check validates and installs the pinned host modules before importing every export.

## [1.4.0] - 2026-12-20

### Added
- **Per-model settings in Providers+:** every model row now has a **Settings** button. It opens a menu to change the thinking level (`Think: off`, `Think: low`, `Think: high`, ...), max context, max input and max output. Limit overrides are saved under `options.providers.<provider>.models.<modelID>.limit` and can be reset to the model default by entering 0 / leaving the prompt empty. New RPC method `setModelLimit({ providerID, modelID, context?, input?, output? })`; `status` `modelDetails` gains `inputLimit` for the effective max input.
- Thinking badges now show the concise form `think: <level>` (or `think: off` / `think: default`).

### Fixed
- Changing a model setting no longer closes the opened provider: the selected provider is kept across the config reload / GUI hot reload.

## [1.3.1] - 2026-12-20

Republished as 1.3.1 because 1.3.0 was previously staged on npm and could not be published over.

### Added
- Everything listed under [1.3.0] below.

## [1.3.0] - 2026-12-20

### Added
- **Named accounts per provider:** each provider can store many accounts (name + API key) in OpenCode's credential store. `status` returns secret-free `accounts` (`id`, `label`, `method`, `active`); new RPC methods `addAccount`, `switchAccount` and `removeAccount` manage them. The Desktop GUI lists accounts on the provider detail page, adds accounts with a name and secret API key prompt, switches the active account with **Use**, and deletes accounts with **Delete** (switching to another account first when the removed one is active).
- **Delete provider:** new RPC method `removeProvider` removes `providers.<id>` from the global OpenCode config (comment-preserving, locked, atomic) and reloads the host. The Desktop GUI has a **Delete provider** button with confirmation.
- **Desktop GUI refresh buttons:** every provider row has a small refresh icon button that refreshes just that provider's models; **Refresh all** now reloads status as well, and the separate **Reload status** button was removed.
- New tests for account add/list/switch/remove, secret-free status, provider deletion and `models: {}` eligibility.

### Fixed
- **Provider with `models: {}` stayed ineligible for refresh:** OpenCode could already hold models for a provider (for example from an earlier discovery), and the plugin treated them as explicit user models, so the provider showed models but `models` counted 0 and refresh failed with "not eligible for dynamic discovery". A provider whose global config has an empty `models: {}` map now remains eligible; explicitly declared config models still opt out as before. Stale injected models are cleared before an empty refresh returns.
- Provider list cards now show the active account name.

## [1.2.0] - 2026-12-20

### Added
- **OpenCode 2.6.4 Desktop GUI part (`./gui-experimental`):** the package now ships `gui/plugin.toml` and `gui/init.ts` (GUI contract 1.22) beside the server, TUI and RPC parts, so installing the package in `plugins` adds the UI to OpenCode Desktop with no separate GUI step. `Providers+` is available as a session side panel, a Settings page, a titlebar button, a command palette entry and the `/providers` slash command. The GUI lists providers and all model metadata, adds providers and model IDs, picks thinking levels, reloads models and toggles 5-hour auto refresh over the server RPC.
- Peer/runtime range now targets `@opencode/plugin` 2.6.4 (`>=2.6.4 <3`).

### Changed
- **Global provider config:** provider entries, manual models and plugin options are now written to the global OpenCode config (`~/.config/opencode/opencode.json(c)`, or `$OPENCODE_CONFIG_DIR` / `$XDG_CONFIG_HOME/opencode`) instead of the current project's `opencode.json(c)`. Providers are shared by all projects. An empty `.jsonc` file next to a populated `.json` is skipped so it does not capture writes.

## [1.1.0] - 2026-12-19

### Added
- **Model `type` support (including decision models):** OpenCode model kinds (`chat` default, `decision`, `image`, `video`, `realtime`, `embedding`, `transcription`) are now first-class metadata alongside the existing persisted fields.
  - Discovery and models.dev enrichment honor a known validated `type` from the endpoint or catalog (unknown/missing types fall back to `chat`); `toNativeModel` writes `type` onto the native model and host model draft so OpenCode routes non-chat kinds correctly (decision models serve decision/classify requests and cannot chat or call tools).
  - The add-model wizard (`Providers+` → Add model IDs, and the underlying `addModel` RPC) asks for the model type with `chat` as the default and persists it under `providers.<id>.models.<modelID>.type`; success messages note non-chat types (`(type: decision)`).
  - `status` `modelDetails` now include `type` (validated by the RPC schema and client guard), and `Providers+` shows the type in each model's metadata line and badges non-chat types on the row.
  - Added focused tests for type propagation through discovery, manual enrichment, native conversion/model drafts, `addModel` persistence/reload, RPC input/output validation and guards, add-model type selection/cancel, and `Providers+` metadata/badges.

## [1.0.3] - 2026-12-18

Republished as 1.0.3 because 1.0.2 was previously staged on npm and could not be published over.

### Added
- Everything listed under [1.0.2] below.

## [1.0.2] - 2026-12-17

### Added
- **`Providers+` TUI under the `opencode_fc_additionals` umbrella** (`/providers` palette command titled "Providers+", grouped under `opencode_fc_additionals`; the dialog top hint shows `opencode_fc_additionals`, plus a clickable `Providers+` entry in the status footer): a dialog listing the configured dynamic providers — always with an "Add provider…" action and "Refresh all providers" — and a per-provider detail view showing its base URL and **all** model IDs (no 20-model truncation) with full metadata (limits, modalities, tools, reasoning/thinking support and saved thinking choice), actions to add model IDs (per provider), reload just that provider, and toggle **auto refresh**.
- **Thinking level / effort selection:** models.dev `reasoning_options` are parsed into toggle/effort support and OpenCode model variants (`reasoningEffort` for OpenAI-compatible, `effort`/`thinking` for Anthropic-style). Choosing a model in `Providers+` asks for its thinking level/effort the first time per provider/model, saves it, and preselects the saved value when reopened so it can be changed later; models without configurable options show an info toast. Persisted under `options.providers.<provider>.models.<modelID>.thinking` (session-only with a notice when the project config does not declare this plugin) and applied to model settings. New RPC method `setModelThinking({ providerID, modelID, enabled, effort? })`; `status` gains `modelDetails` with metadata, thinking support and saved preference.
- **Per-provider auto refresh (default off):** `options.providers.<id>.autoRefresh: true` re-discovers that provider every **5 hours** via a targeted `refresh({ providerID, clearCache: true })`. Each opted-in provider gets its own timer (no global polling); timers are cleared when toggled off, when the provider leaves the config, and on plugin dispose. New RPC method `setAutoRefresh({ providerID, enabled })` toggles it; `status` reports `autoRefresh: true` per provider. The toggle is persisted under the plugin's options in the project config when that config declares the plugin (a string entry is converted in place); otherwise it applies to the session only and the result says so — the plugin never registers itself twice.
- Tests for the `Providers+` model/flows, thinking metadata/variants, `setModelThinking` persistence/session-only/validation, `persistModelThinking`, `setAutoRefresh` persistence and auto refresh timer scheduling, and deprecated-status mapping.

### Changed
- Removed the separate legacy TUI slash commands (`/add-provider`, `/add-model`/`/add-models`, `/reload-models`/`/refresh-models`); those flows now live inside `/providers` (`Providers+`, under the `opencode_fc_additionals` title). Agent tools (`add-provider`, `refresh-models`) and RPC methods are unchanged.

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
