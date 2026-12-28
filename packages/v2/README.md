# @plangto/opencode_fc_additionals_v2

Dynamic model discovery for OpenAI-compatible and Anthropic-style providers in **OpenCode V2**, enriched with
[models.dev](https://models.dev) metadata (including configurable thinking/effort choices). This is the V2 companion of
[`@plangto/opencode_fc_additionals`](https://github.com/Plangto/opencode_fc_additionals#readme), which keeps serving OpenCode V1.

> Status: `1.7.x`, targeting `@opencode/plugin@2.6.4` / `@opencode/cli@2.6.4`. It ships the
> server, TUI, RPC and the OpenCode Desktop GUI part (`./gui-experimental`, GUI contract `1.22`).
> The V2 plugin API is still evolving; pin this package.

## Which package do I need?

| OpenCode | Package | Plugin config key | Provider config | Install |
|---|---|---|---|---|
| V1 (`>=1.14`) | `@plangto/opencode_fc_additionals` `2.x` | `"plugin": [...]` | `provider.<id>.options.baseURL` | `opencode plugin add @plangto/opencode_fc_additionals` |
| V2 (`2.6.4`) | `@plangto/opencode_fc_additionals_v2` `1.7.x` | `"plugins": [...]` | `providers.<id>.settings.baseURL` | add to `plugins` (below) or `opencode plugin add @plangto/opencode_fc_additionals_v2` |

The two packages are independent; install exactly one per OpenCode installation. Do not
configure `@plangto/opencode_fc_additionals` (or a subpath of it) in OpenCode V2: its default
export is a V1 `{ id, server }` plugin, which the V2 loader rejects. Their plugin IDs differ
(`@plangto/opencode_fc_additionals` vs `@plangto/opencode_fc_additionals_v2`), so an accidental
double install cannot register the same ID twice.

## Install

Global `~/.config/opencode/opencode.json(c)` (recommended; one entry loads the server, TUI and
Desktop GUI parts):

```jsonc
{
  "plugins": [
    "@plangto/opencode_fc_additionals_v2@1.7.47"
    // or with options:
    // { "package": "@plangto/opencode_fc_additionals_v2@1.7.47", "options": { "displayStyle": "name" } }
  ]
}
```

Project configs still work, but providers and plugin options are written to the global config so
all projects share them. OpenCode installs the package itself (production dependencies only,
install scripts disabled). The only runtime dependency is `jsonc-parser`; the TUI's OpenTUI/Solid
modules (`@opentui/solid`, `solid-js`, `@opentui/core`) are provided by OpenCode and declared as
optional peer dependencies.

## Configure a provider

Any provider with a compatible package, a `settings.baseURL` and **no explicit `models`** is
discovered automatically:

```jsonc
{
  "providers": {
    "my-proxy": {
      "name": "My Proxy",
      "package": "@opencode/ai/providers/openai-compatible", // optional; set when empty
      "settings": { "baseURL": "https://api.proxy.example/v1" }
    }
  }
}
```

Eligibility rules (evaluated after every provider transform, including OpenCode's own config):

- `settings.baseURL` is a valid `http(s)` URL;
- `package` is empty, `@opencode/ai/providers/openai-compatible`, `@opencode/ai/providers/anthropic`,
  `@ai-sdk/openai-compatible`, `aisdk:@ai-sdk/openai-compatible`, `@ai-sdk/anthropic` or
  `aisdk:@ai-sdk/anthropic` (other packages are skipped);
- the provider has no explicit/catalog models, and is not one with native OpenCode discovery
  (`ollama`, `lmstudio`, `vllm`, `llama.cpp`) — unless explicitly opted in (below).

Explicit models count from every config layer OpenCode merges, including models whose IDs equal
ones this plugin discovered (e.g. you pin `models.beta` to rename it): the provider is then yours
and its discovered inventory is retired. Because the merged result of config and the plugin's
own injection cannot be told apart by model ID, the plugin re-checks ownership by folding once
**without** its injections to see what config alone defines, then restoring them. It does so after
every config reload OpenCode folds, on every `config.updated` event (and once more a second later,
in case OpenCode's reload interleaved with one of the plugin's own reloads), and at the start of
every explicit refresh. Between those two reloads (a few milliseconds) managed models are briefly
absent from OpenCode's model lists.

### Plugin options

```jsonc
{
  "plugins": [{
    "package": "@plangto/opencode_fc_additionals_v2@1.7.47",
    "options": {
      "displayStyle": "slug",                 // "slug" (model ID, default) or "name" (friendly name)
      "requestTimeoutSeconds": 180,           // whole-request timeout for managed providers (default 180; 5-86400)
      "providers": {
        "pinned-proxy": { "discover": true },  // opt in despite explicit models / native provider
        "other": { "discover": false },        // never discover this provider
        "named": { "displayStyle": "name" },
        "anthropic-upstream": { "apiStyle": "anthropic" },  // discovery speaks the Anthropic Messages wire protocol
        "dupes": { "modelPrefix": "dupes" },   // inject "dupes-gpt-4o" instead of "gpt-4o"
        "quiet": { "autoRefresh": false },     // disable startup discovery and the 5h timer (default on)
        "deepseek": {                          // usually written by Providers+ model Settings
          "models": {
            "deepseek-v4.1-flash": {
              "thinking": { "enabled": true, "effort": "high" }, // model default variant for new chats; per-chat choices live in the session
              "limit": { "context": 128000, "input": 64000, "output": 8192 }
            }
          }
        }
      },
      // Extra origins the agent `add-provider` tool may probe (see Security model). Exact
      // origins only: scheme://host[:port], no path, query or credentials.
      "agentOrigins": ["http://127.0.0.1:8080"]
    }
  }]
}
```

With `discover: true`, discovered models are added **alongside** explicit `models`. Explicit
model entries always win: OpenCode applies config model overrides (name, limits, capabilities,
`disabled`, …) after this plugin, so you can correct or hide any discovered model.

`apiStyle` (`"openai"` default or `"anthropic"`) forces the wire protocol discovery uses:
requesting `<baseURL>/models` with `x-api-key` + `anthropic-version` headers instead of
`Authorization: Bearer`. The add-provider flows no longer ask: they infer it from the pasted URL
or endpoint (`anthropic` hostnames, `/anthropic` path segments and `/messages` endpoints use the
Anthropic protocol), and `modelsURL` strips a trailing `/messages` or `/chat/completions` before
appending `/models`. It is otherwise derived from the provider's package (packages containing
`anthropic` default to the Anthropic protocol). The RPC `addProvider` input still accepts an
explicit `apiStyle` override.

`modelPrefix` fixes providers whose model IDs collide with another provider's (so duplicates do
not show up or are ambiguous in the model picker): models are injected under
`<prefix>-<modelID>` — unique per provider — while requests still send the real upstream model
ID (`modelID` is kept). Prefixes are 1–32 chars of letters, digits, `-` and `_`.

`autoRefresh` (`true`/`false`, default **on** when absent) controls per-provider periodic
re-discovery every **5 hours** and startup discovery. `autoRefresh: false` disables both the 5h
timer and unattempted startup/reconcile discovery for that provider (explicit refreshes still
fetch it). It never polls other providers: each enabled provider gets its own timer, a fired timer
re-arms itself, and disabling the toggle (or removing the provider) clears it. Newly added
providers persist `autoRefresh: false` so they start off, while existing providers without the
option stay default-on. Toggle it in the provider settings (Providers+ detail view / Desktop GUI
provider window) or over RPC (`setAutoRefresh`); the setting is persisted per provider under this
plugin's `options.providers.<id>.autoRefresh`. The global config is preferred when it declares
this plugin (otherwise the project config is used if it declares it). When neither declares this
plugin as an object entry, the toggle applies to the current session only and says so — the
plugin never invents a second registration of itself.

`requestTimeoutSeconds` (default `180`, whole seconds from `5` to `86400`) is the whole-request
timeout applied at provider fold as OpenCode's `settings.timeout` (`seconds * 1000`) to every
managed provider whose config does not already set `settings.timeout`. Providers with an explicit
timeout keep their own value, and unmanaged/config-owned providers are left untouched. Change it
in **opencode_fc_additionals settings** (`/settings-plus` in the TUI, alias `/fc-settings`; the
**opencode_fc_additionals settings** page or `/settings-plus` in the Desktop GUI) or over RPC
(`getSettings` / `setRequestTimeout({ seconds })`);
`status` also reports `requestTimeoutSeconds`. It is saved under the plugin's global
`options.requestTimeoutSeconds` and takes effect immediately (session-only when no object plugin
entry exists).

### Session context and auto-compact

`/session-context` (TUI) and the **Auto-compact** button above the chat composer in OpenCode
Desktop (`composer.before`, hidden on the new-session draft route) set one per-session value; it is
not in Providers+ and not in the Context panel:

- **Auto-compact threshold and queue mode:** when the session reaches this many tokens, the plugin
  triggers a native compaction (`host.session.compact`). The modal has a threshold field and a
  **Queue** toggle: off by default, it compacts immediately without `delivery`; on, it waits for
  the current turn to finish (`delivery: "queue"`). Leave the threshold empty and save to disable
  auto-compact for that session; turning it off removes a still-queued auto-compaction from
  OpenCode's inbox. Usage is tracked from session step/compaction events,
  the optional experimental step/idle hooks (which re-read the current transcript every time),
  and a session transcript fallback. The setting is stored under `sessionAutoCompact/` and
  managed by `setSessionAutoCompact({ sessionID, tokens, queue? })`; `getSessionContext` also
  returns `autoCompactAt`, `autoCompactQueue` and `usedTokens`.

### Model metadata and per-session thinking level / effort

Selected models show their full `provider/model` ID and metadata from models.dev: context and
output limits, input modalities, tool calling, and reasoning support. When models.dev advertises
`reasoning_options`, the plugin parses them into selectable efforts (e.g. `low`, `high`, `max`)
and/or an on/off toggle and generates OpenCode model `variants` for them (`reasoningEffort` for
OpenAI-compatible providers; `effort`/`thinking` for Anthropic-style providers). A toggle combined
with effort levels also gets an explicit `off` variant so reasoning can be disabled per chat.

Thinking level/effort is **per session**, never a global default written by the picker. When you
choose a model with configurable thinking in `Providers+` while a chat is open, the picker
preselects this session's saved choice and saves the new choice for this session only through
`setSessionThinking({ sessionID, providerID, modelID, enabled, effort? })`. The plugin stores that
choice under `sessionThinking/<sessionID>` and applies it as OpenCode's native session variant
(`host.session.switchModel({ sessionID, model: { providerID, id, variant } })`), so other sessions
using the same provider/model keep their own effort. Native thinking changes made in OpenCode's
model picker are synced into that session's stored choice on the next prompt, and a stored choice
is re-applied when a prompt re-sends the base model without a variant. With no open chat the
picker explains that thinking is per chat instead of writing a global setting. The `thinking`
entries in plugin options (and legacy `setModelThinking`) remain model defaults for new chats,
e.g. custom models that default to thinking off. The global config is preferred when it declares
this plugin (otherwise the project config is used if it declares it). Models without configurable
thinking options show an info message instead.

In the Desktop GUI, each model row has an icon-only gear settings button for this chat's thinking
level and the max input and max output. Enter `0` (or leave the prompt empty) to restore the
model default for that field. Limit overrides are saved under
`options.providers.<provider>.models.<modelID>.limit` and can also be set over RPC with
`setModelLimit({ providerID, modelID, context?, input?, output? })`. `status` reports the
effective `context`, `inputLimit` and `output` on `modelDetails`.

### Model types

Every model has an OpenCode `type`: `chat` (default), `decision`, `image`, `video`, `realtime`,
`embedding` or `transcription`. Only `chat` models appear in session pickers; `decision` models
are classifiers for decision/classify requests and cannot chat or call tools, and image, video,
realtime, embedding and transcription models are not offered as chat sessions. The plugin keeps
the type as first-class model metadata:

- Discovered models use a known type reported by the endpoint or models.dev; an unknown or missing
  type falls back to `chat`.
- `Providers+` shows every model's type in its metadata line and badges non-chat types on the row.
- Adding model IDs through `Providers+` (or `addModel` RPC) asks for the type, defaulting to
  `chat`, requires max input and max output tokens (defaults `128000` and `4096`; the server
  fills either when omitted), and persists them on the provider's config model entry
  (`providers.<id>.models.<modelID>.type` / `.limit`). Existing config entries keep their own
  values. Newly added custom models that support disabling thinking default to thinking off
  (`{ "enabled": false }`, the picker lists `off` first).
- Config-defined custom models are marked `source: "custom"` in `status.modelDetails`, take
  precedence over discovered metadata, are counted in `status.models`/`modelIDs`, and are never
  deleted or refreshed by endpoint discovery; discovered models are marked
  `source: "discovered"`.
- `status` reports `modelDetails[].type`, and `addModel({ providerID, modelIDs, type?, limit? })`
  accepts only the known types above.

Non-chat routing takes effect on OpenCode runtimes that support model `type` (verified on 2.5.1);
on older runtimes the field is ignored and `chat` remains the safe default.

### Credentials

Discovery authenticates with **the same credential OpenCode 2.0.21 uses to run the provider's
models**, so the model list always belongs to the account that will serve it:

1. the integration's active connection — the newest stored credential (`/connect`,
   `opencode auth login`, or the key entered in the Providers+ add-provider flow), otherwise an env
   method whose variable is set, such as the legacy `OPENCODE_LOCAL_<ID>_API_KEY`
   (upper-cased, non-alphanumerics → `_`);
2. only when there is no active connection: `providers.<id>.settings.apiKey`.

OAuth connections are rejected for discovery (the provider then shows no discovered models)
rather than falling back to a different credential. For every managed provider the plugin
registers a key method and (unless your config already defines `env`) an env method for
`OPENCODE_LOCAL_<ID>_API_KEY`.

Discovered models are bound to the connection that produced them. When OpenCode reports a
credential change (`credential.updated`/`credential.switched`), or a refresh resolves a different
connection, the plugin schedules fresh discovery with the new connection. The previous models
stay visible until a later successful refresh replaces them; a failed discovery never clears
model IDs, so an outage or bad key for the new account does not empty the model list.

## Providers+ Desktop GUI (OpenCode 2.6.4)

The package exports `./gui-experimental` → `gui/plugin.toml` (GUI contract `1.22`). OpenCode Desktop
2.6.x loads the GUI part from the same `plugins` entry as the server and TUI parts; there is no
separate GUI install step. The GUI talks to the server over the same RPC methods as the TUI and
requests only the `server-rpc` capability.

`Providers+` shows up as:

- a **session side panel** (`Providers+`, also offered in a narrow window's tabs),
- a **Settings page** (`Providers+`),
- a separate **Settings page** (`opencode_fc_additionals settings`, id `settings-plus`) for shared plugin settings such as the provider request timeout,
- a **titlebar button** (`Providers+`),
- an **Auto-compact** button above the chat composer (`composer.before`, with a per-session threshold and queue modal),
- **command palette entries** (`Providers+: providers & models` and `opencode_fc_additionals settings`, group `opencode_fc_additionals`) and
  the `/providers` and `/settings-plus` slash commands in the Desktop GUI (`/fc-settings` is also a TUI alias).

It lists all configured dynamic providers (model count, active account, pending/error/
auto-refresh badges, no base URL row). Each row has a small refresh icon, icon-only Edit/Delete
buttons and an icon-only `chevron-right` Open button whose action row wraps to fit narrow windows;
provider settings live in the opened provider window. **Refresh all** refreshes every provider and
reloads the status (there is no separate reload-status button). Deleting a provider removes it from
the list immediately and stale status reloads cannot resurrect it. Opening a provider shows every
model with metadata, named accounts (**Add account** with a name and API key, **Use** to switch, and
icon-only Edit/Delete buttons), **Add model IDs** with a type, an icon-only gear settings button and
a trash delete button on every model row (custom models are removed from config; discovered models
are hidden until an explicit refresh rediscovers them), **Refresh models**, the 5-hour auto refresh
toggle (default on; off also skips startup discovery), and icon-only **Edit provider** /
**Delete provider** buttons in the top action row above the accounts and model list (there is no
delete button after the model list). All row controls are icon buttons (`chevron-right` /
`settings-gear` / `edit` / `trash`), never text buttons. The opened provider stays open after
a setting changes: the auto refresh switch flips immediately in place, and status updates
during the config-save plugin hot reload keep the selected provider and its models painted
instead of returning to the provider list. Setting saves also run independently of endpoint
discovery or status waits, retry across the plugin hot reload, and the reloaded plugin reuses
the cached model inventory instead of re-fetching every provider endpoint immediately.
Provider and model changes are saved to the global config. Auto-compact lives in a small button
above the chat composer; its modal edits the per-session threshold and **Queue** toggle (off by
default), and an empty threshold turns auto-compact off. The separate **opencode_fc_additionals settings** page holds the
**Provider request timeout** card (default 180s). Thinking choices are saved per chat via
`setSessionThinking` and applied as the session's native variant (never a global write). Custom
models are badged in model rows. Add-model asks for required max input/output tokens (default
128000/4096) and this chat's thinking level (off first; explained as per-chat when no chat is open).
The auto refresh switch queues rapid toggles and keeps its optimistic state across stale reloads,
and reverts only when a save genuinely fails. Deleting an active account first
switches to another account; OpenCode 2.6.4 cannot remove the last active credential from a plugin,
and removed keys remain in OpenCode's `/connect` credential store until removed there.

> The Desktop GUI plugin API is experimental and may change between OpenCode releases. Legacy
> Electron `@opencode/plugin/gui` bundles are not used; this package ships the 2.6.x
> `plugin.toml` + `init.ts` form.

## Commands, tools and RPC

| Surface | Name | What it does |
|---|---|---|
| TUI | `/providers` (`Providers+`, palette: "Providers+ - providers & models", grouped under `opencode_fc_additionals`) + the clickable `Providers+` status-bar entry | Opens the `Providers+` dialog under the top `opencode_fc_additionals` header (the umbrella where future tools can be added). List view: always offers "Add provider" and "Refresh all providers", then every configured provider (display name, model count, error/pending/auto badges, no base URL row). Provider detail view: "Edit provider" (Provider ID, display name and Base URL prefilled; only changed fields are saved through `updateProvider`), "Add model IDs", "Delete model…" (custom and discovered models are offered; confirms and calls `removeModel`; discovered models stay hidden until a future refresh rediscovers them), "Auto refresh (5h)" toggle (default on; off also skips startup discovery), "Reload models", Back, and **every** model row (no truncation) with its full `provider/model` ID, metadata (including model `type` and custom badge) and this chat's thinking badge; non-chat types get a type badge. The provider list shows the display name when it differs from the ID. Selecting a model with thinking options opens the session thinking/effort picker for the current chat (current choice preselected; `off` listed first; saved per chat via `setSessionThinking` and applied as the session's native variant, never a global default; with no open chat it explains thinking is per chat); models without options show an info message. The add-provider wizard infers the API style from the pasted URL (no manual selector). The add-model wizard asks for the model type (`chat` default; `decision`, `image`, `video`, `realtime`, `embedding`, `transcription`), required max input/output tokens (defaults 128000/4096), and this chat's thinking level (skipped with an explanation when no chat is open). `/session-context` asks for the auto-compact token threshold, then its delivery mode (queue off by default). Keyboard: `enter` open/select, `a` add provider, `e` edit provider, `m` add model IDs, `x` delete model, `t` auto refresh, `r` refresh all / reload provider, `←` back, `esc` close. The old separate `/add-provider`, `/add-model`/`/add-models` and `/reload-models`/`/refresh-models` TUI slash commands were removed; everything is in `Providers+`. |
| TUI | `/settings-plus` (aliases `/fc-settings`, palette: "opencode_fc_additionals settings", group `opencode_fc_additionals`) | Shared settings surface for `opencode_fc_additionals` and future additions. Currently edits the **Provider request timeout** (5-86400 seconds, default 180; providers with their own `settings.timeout` keep it). |
| Agent tool | `refresh-models` | Re-discovers every dynamic provider; optional `providerID`. |
| Agent tool | `add-provider` | Restricted add on already approved origins (see Security model): new-provider adds are credential-free; updates of an existing provider on its same approved origin use its active credential. Accepts `apiStyle` (`"openai"`/`"anthropic"`). Anything else returns `approval_required` without contacting the endpoint. |
| GUI (OpenCode 2.6.4 Desktop) | `Providers+` panel, `opencode_fc_additionals settings` page, titlebar button, `/providers`, `/settings-plus` | Same provider/model/refresh UI as the TUI, built on the server RPC, plus an icon-only gear settings button and a trash delete button on every model row (per-chat thinking level, max input, max output; custom models are removed from config, discovered models are hidden until a future refresh rediscovers them), named accounts (add, switch, plus icon-only edit/delete buttons on each account row), icon-only Edit, trash Delete and `chevron-right` Open buttons on every provider list row (no base URL row; action row wraps for narrow windows; provider settings live in the opened provider window), icon-only Edit provider and Delete provider buttons in the provider detail view's top action row above the accounts and model list (the old bottom Delete provider text button was removed; deleting removes the provider from the list immediately and stale reloads are filtered), and a per-provider refresh icon button. All row controls are icon buttons (`chevron-right` / `settings-gear` / `edit` / `trash`), not text buttons. The auto refresh switch defaults on (`autoRefresh: false` disables the 5h timer and startup discovery; new providers start off), flips immediately, queues rapid toggles and reverts only on genuine failure. The add-provider modal infers API style from the pasted URL (no manual selector). Auto-compact is a small neutral button above the chat composer (`composer.before`) that opens a modal with the per-session threshold and a **Queue** toggle (off by default; on waits for the current turn to finish, off compacts immediately); an empty threshold turns it off, and it is not in Providers+ and not in the Context panel. Shared plugin settings live in **opencode_fc_additionals settings**, which holds the **Provider request timeout** card (the old refresh-on-add setting was removed). Changing a setting keeps the provider open. |
| RPC | `@plangto/opencode_fc_additionals_v2` → `status`, `refresh`, `addProvider`, `addModel`, `setAutoRefresh`, `setModelThinking`, `setModelLimit`, `getSessionContext`, `setSessionContext`, `setSessionThinking`, `setSessionAutoCompact`, `getSettings`, `setRequestTimeout`, `addAccount`, `editAccount`, `getAccountKey`, `switchAccount`, `removeAccount`, `removeProvider`, `removeModel`, `updateProvider` | Shared server contract used by the TUI and Desktop GUI (exported from `@plangto/opencode_fc_additionals_v2/rpc`). `status` includes root `requestTimeoutSeconds`, and providers include `modelDetails` (name, `type`, `source` `"custom"`/`"discovered"`, effective limits including `inputLimit`, modalities, tools, reasoning, thinking support and saved preference), `autoRefresh: true` when on (default on; omitted when explicitly off), and secret-free `accounts` (`id`, `label`, `method`, `active`). `addModel({ providerID, modelIDs, type?, limit? })` accepts the known model types (`chat` default); missing limits default to input `128000` / output `4096`. `getSessionContext` reports `context`, `defaultContext`, `autoCompactAt`, `autoCompactQueue`, `usedTokens` and this session's `thinkingPreferences`; `setSessionAutoCompact({ sessionID, tokens, queue? })` sets/clears (`0`) the threshold and selects queue mode (default `false`, sends without `delivery`). `setSessionThinking({ sessionID, providerID, modelID, enabled, effort? })` saves that chat's thinking choice under `sessionThinking/<sessionID>` and applies it as the session's native variant (`applied`, `persisted` reported). `getSettings` reports `requestTimeoutSeconds`; `setRequestTimeout({ seconds })` saves it (5-86400). `addAccount({ providerID, label, apiKey })` stores and selects an account; `switchAccount({ providerID, accountID })` activates one; `removeAccount({ providerID, accountID })` switches away if needed and removes it from Providers+; `removeProvider({ providerID })` deletes `providers.<id>` from the global config. `removeModel({ providerID, modelID })` deletes a config-defined custom model from `providers.<id>.models` (clearing matching model overrides) or hides a discovered model from the current inventory and cache until an explicit refresh rediscovers it; unknown and missing-provider IDs are rejected as `invalid`. `setModelLimit({ providerID, modelID, context?, input?, output? })` saves limit overrides; 0 restores the default. `setModelThinking({ providerID, modelID, enabled, effort? })` saves a model default variant for new chats (kept for compatibility/custom-model defaults; UI pickers use `setSessionThinking`). Settings writes that touch config (`setAutoRefresh`, `setModelThinking`, `setModelLimit`, `setRequestTimeout`) report `persisted: false` when the config does not declare the plugin (session-only). |

In OpenCode 2.x agent tools from plugins are exposed through Code Mode
(`tools["refresh-models"]({})` inside `execute`), not as top-level function tools.

All discovery, credential storage and config writes happen on the **server** for the TUI's
location; the TUI never touches the local filesystem (important for remote-attached TUIs).

## Security model

The two ways to add a provider have different trust:

| | TUI wizard / RPC `addProvider` (interactive user) | Agent tool `add-provider` (model input, may be prompt-injected) |
|---|---|---|
| Endpoint | any `http(s)` URL the user types, including loopback/private hosts | only an origin already configured for a dynamic provider, or listed in plugin option `agentOrigins` |
| New provider ID | key typed in the wizard; otherwise the credential execution would use for that ID (e.g. its own `OPENCODE_LOCAL_<ID>_API_KEY`) | never any credential; refused (`approval_required`) if a stored or env credential already exists for the ID |
| Existing provider, same origin | the provider's active credential (no need to re-enter the key) | the provider's active credential (already sent to that origin by execution) |
| Existing provider, new origin | existing credentials are **not** sent to the new origin: re-enter the key (else `approval_required` when a credential exists) | refused (`approval_required`) |
| API key input | stored with OpenCode credentials, never in config | not accepted |

Refusals happen before any network request or config write. Other rules, for every caller:

- **Base URLs** added through the plugin must not contain user info, a query string or a
  fragment (query parameters often carry keys and would be saved to config, which is often
  committed). Put keys in the credential store. Query parameters you write into your own config
  are passed to discovery as configured but never shown in status output.
- **Redirects**: only same-origin redirects are followed (at most 3, credential kept). A redirect
  to another origin fails without requesting it; update the base URL instead.
- **Diagnostics** never include remote response bodies — only fixed messages such as
  `HTTP 401 Unauthorized`, `connection refused` or `request timed out` — and are redacted for
  every secret the operation knew (raw, trimmed, case-insensitive, URL-, JSON- and
  base64-encoded). Model IDs/names that echo a known secret are dropped.
- `refresh-models` (tool) and `Providers+` refresh/reload actions only contact configured providers' endpoints.

OpenCode itself sends a provider's active credential to whatever `settings.baseURL` your config
contains; the plugin cannot change that. Review base URL changes in config like any other
credential-bearing setting.

## Refresh semantics

- One discovery per eligible provider when the plugin starts, and once more whenever a provider
  newly becomes eligible or its source changes — base URL, package, integration, or the active
  connection (see Credentials). Providers explicitly set to `autoRefresh: false` are skipped by
  this startup/reconcile discovery; explicit refreshes still fetch them.
- **Per-provider auto refresh (default on, opt out with `autoRefresh: false`):** each eligible
  provider without the explicit `false` option (default-on existing provider, or newly added
  provider after its 5h timer is enabled) is re-discovered every **5 hours** with a targeted
  `refresh({ providerID, clearCache: true })` — its own timer only; other providers are never
  contacted on it. The timer survives refreshes (it re-arms after each firing), is cleared when
  the toggle turns off or the provider leaves the config, and is disposed with the plugin.
  Newly added providers persist `autoRefresh: false` in the plugin options, so they start with
  both the timer and startup auto refresh off until toggled on.
- A successful, non-empty refresh replaces the provider's discovered inventory: removed model IDs
  disappear, new ones appear.
- Failed or empty refreshes keep the last good inventory for the same source — including across
  account/connection changes — until a later successful refresh replaces it, and report a
  warning/error. A changed connection triggers fresh discovery without clearing the visible
  models first. Source changes (URL, package, integration) still retire the old source's
  inventory during reconciliation, and `status` stops listing providers that left the config.
- The last successful discovery per provider is cached under `$XDG_CACHE_HOME` (default `~/.cache`) in `opencode-fc-additionals-v2/inventory.json` (model metadata only; no secrets). On startup it is replayed immediately, so new chats keep their models; a warm startup refreshes the endpoint in the background without blocking status or actions (startup endpoint discovery capped at 15s), and a failed or offline refresh keeps the cached models for the same source.
- Manually added (config-defined) models are never deleted or refreshed by discovery; they keep
  their config IDs, limits and default-thinking choice while discovered inventory changes around
  them.
- Cancelling an RPC call or tool call, or unloading the plugin, aborts in-flight discovery; queued
  calls settle as `cancelled`; no further write, key storage or host reload/list is started
  afterwards. OpenCode's host calls (`provider.reload`, `model.reload`, …) take no abort signal, so a
  host call already issued when cancellation arrives runs to completion and cannot be undone; the
  plugin checks cancellation after every awaited host call and starts nothing further. If
  cancellation arrives after the config file was already written, the result says so
  (`code: "cancelled"` with the saved path) and the API key is not stored.
- An add/update is decided against the provider as it was when the call started (config entry,
  OpenCode's folded source, eligibility, session addition). If, while discovery or the config lock
  is pending, the provider is deleted, its URL/package/fields edited, or config takes it over
  (explicit models), the call returns `code: "conflict"` and writes nothing — it never resurrects a
  deleted provider or overwrites your edit. The config entry is compared again inside the locked
  write; after saving, the saved entry and OpenCode's state are checked again before models are
  applied and before an API key is stored (a change in between returns `conflict`; the saved entry
  stays as written). The last check runs right after the post-save ownership fold: the project
  file must still hold exactly the saved URL and package, and OpenCode's folded source must be
  either the one the update started from (config not reloaded yet) or the saved one. This plugin's
  models stay out of OpenCode's fold until that decision, so a config change OpenCode folds during
  the final file read (even explicit models with discovered IDs) is seen before the key is stored.

## What adding a provider writes

Only `providers.<id>` in the **global** OpenCode config — `~/.config/opencode/opencode.jsonc` if
present and non-empty, else `opencode.json` in the same directory, else a new `opencode.jsonc`
(`$OPENCODE_CONFIG_DIR` overrides the directory; `$XDG_CONFIG_HOME/opencode` is also supported):

```jsonc
"my-proxy": { "name": "…", "package": "@opencode/ai/providers/openai-compatible", "settings": { "baseURL": "…" } }
```

When the config declares this plugin, a newly added provider also gets
`plugins[].options.providers.<id>.autoRefresh: false`; existing providers keep their setting
(absent means default-on).

Comments, unknown keys and other providers are preserved (lines touched by the edit may be
re-indented, the same `jsonc-parser` edit mechanism OpenCode uses for its own config). Malformed
files are refused, never replaced. Updating an existing provider only changes
`settings.baseURL` (and `name`/`package` when provided/missing); explicit `models`, `headers`,
`env` etc. are kept. API keys are stored with OpenCode credentials (`integration.connect.key`),
never in config.

Writes are transactional against other writers:

- The target is resolved to its real path (symlinked configs and directory aliases are followed),
  so every alias of one file shares one lock.
- Instances of this plugin in other processes coordinate through an exclusive lock file next to
  the real config (`.opencode.jsonc.lock` / `.opencode.json.lock`, created atomically with its owner
  record and removed afterwards). A lock is broken only when its owner is provably dead on the same
  host and in the same PID namespace: its PID no longer exists, the PID now belongs to a process
  with another start time (Linux), or the host has rebooted since (Linux boot ID). A live owner —
  including another holder in the same process — is never displaced, however old its lock: callers
  wait up to 10 s and then get `busy` naming the lock file. Locks from another host or PID
  namespace (e.g. containers sharing a hostname), or unreadable ones, are never broken
  automatically — remove the file by hand if no writer is running. Breaking is itself exclusive:
  a breaker creates `<lock>.break`, re-reads the lock under it and removes it only if it is still
  the dead owner's record, so a live lock is never removed, even transiently. That marker is never
  broken automatically: if a crash leaves it behind, recovery from a dead owner stops with `busy`
  naming both files until you remove them by hand (it does not block writers while the lock
  itself is free). Release removes only a lock carrying the holder's token. Immediately before
  committing, the holder re-verifies that it still owns the lock (else `busy`, nothing written).
- Just before committing, the config path is resolved again: if the global config was retargeted
  (symlink changed) or a `.jsonc`/`.json` file appeared or vanished, the edit is re-applied to the
  file now selected; the previously resolved file is never written.
- Writers that do not take the lock (your editor, OpenCode itself) are detected if they change the
  file before the final re-read just before the atomic rename: the edit is then re-applied to the
  new content (up to 5 attempts, then a `conflict` error with nothing overwritten). A new file is
  created with `link(2)` so a concurrently created config is never clobbered.
- **Accepted residual race:** a non-cooperating writer that changes the file, or retargets its
  symlink, in the window between that final re-read and `rename(2)` loses its change (or the
  write lands in the previously selected file). POSIX has no compare-and-swap rename, so this
  window cannot be closed against writers that do not take the lock; it is explicitly out of
  scope. Writers that take the lock are fully serialized. Locking is host-local; network
  filesystems and writers on other hosts are not covered.
- The replacement keeps the file mode; ownership is copied where the process is permitted to
  (not verified by tests). Temp files are removed on every failure path.

A provider that is **new** to OpenCode is usable immediately: the plugin injects it until
OpenCode's own config reload provides it, then stops (it checks this by folding once without its
injection). If you delete it from config, change its URL/package, or give it explicit models
before or after that, the injection and its models are retired. An **existing** provider switches
to the new URL when OpenCode reloads the config (2.6.4 does so automatically on file change);
the models discovered by the update are applied at that moment.

## Migrating from the V1 package

| V1 (`@plangto/opencode_fc_additionals`) | V2 (`@plangto/opencode_fc_additionals_v2`) |
|---|---|
| `"plugin": ["@plangto/opencode_fc_additionals"]` | `"plugins": ["@plangto/opencode_fc_additionals_v2@1.0.0"]` |
| `provider.<id>` | `providers.<id>` |
| `npm: "@ai-sdk/openai-compatible"` | `package: "@opencode/ai/providers/openai-compatible"` (or omit) |
| `options.baseURL` | `settings.baseURL` |
| `options.apiKey` / `auth.set` | `/connect`, TUI wizard, or `OPENCODE_LOCAL_<ID>_API_KEY` (`settings.apiKey` still works) |
| `dynamic: true` | plugin option `providers.<id>.discover: true` |
| `displayStyle` on the provider | plugin option `displayStyle` / `providers.<id>.displayStyle` |
| writes `provider.<id>` into the global `opencode.json(c)` | writes `providers.<id>` into the global `opencode.json(c)`; never persists discovered models |

No automatic conversion is performed.

## Limitations

- TUI dialog prompts in 2.0.21 have no masked input: the optional API key is visible while typed,
  and the wizard says so before you type. Leave it empty to skip and configure the key another
  way (e.g. an environment variable); this package does not verify how other OpenCode UIs display
  keys. The Desktop GUI uses a secret prompt for the API key.
- The Desktop GUI part targets OpenCode 2.6.4's experimental GUI contract `1.22`; older Desktop
  versions ignore it and keep the server/TUI parts.
- `refresh-models` / the Providers+ refresh actions clear this package's models.dev cache
  (`$XDG_CACHE_HOME` or `~/.cache`, `opencode-dynamic-providers-v2/models-dev.json`) and re-fetch
  `https://models.dev/api.json`.
- Only `GET <baseURL>/models` OpenAI-style listings are supported; OAuth connections are not used
  for discovery.
- Credential change tracking relies on OpenCode's credential events; if they are not delivered,
  the next refresh still re-resolves the connection and drops the old account's models.

## Development

The source lives in the repository root (`src/v2/`, self-contained: the V1 `src/discovery.ts` and
`src/security.ts` are not used by V2); this directory holds the package manifest, its own
lockfile and TypeScript config.

```bash
cd packages/v2
npm ci
npm test         # tsc build + node --test ../../tests/v2/*.test.mjs
npm pack         # prepack builds dist/
```

Releases are tag-driven (`v2-plugin-v<version>`); see
[RELEASING.md](https://github.com/Plangto/opencode_fc_additionals/blob/main/RELEASING.md).
