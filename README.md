# OpenCode FC Additionals

This plugin extends OpenCode with dynamic model discovery for OpenAI-compatible **and Anthropic-style** providers, enriched with metadata from [models.dev](https://models.dev).

npm: [`@plangto/opencode_fc_additionals`](https://www.npmjs.com/package/@plangto/opencode_fc_additionals) (OpenCode V1) · [`@plangto/opencode_fc_additionals_v2`](https://www.npmjs.com/package/@plangto/opencode_fc_additionals_v2) (OpenCode V2)

> **OpenCode V2:** this package targets OpenCode V1. For OpenCode V2 (`2.6.4`, with Desktop GUI support) install
> [`@plangto/opencode_fc_additionals_v2`](https://github.com/Plangto/opencode_fc_additionals/blob/main/packages/v2/README.md) instead:
>
> | OpenCode | Package | Config |
> |---|---|---|
> | V1 (`>=1.14`) | `@plangto/opencode_fc_additionals` (this package) | `"plugin"`, `provider.<id>.options.baseURL` |
> | V2 (`2.6.4`) | `@plangto/opencode_fc_additionals_v2` (`1.7.x`) | `"plugins"`, `providers.<id>.settings.baseURL` |
>
> **Global config:** both tracks save providers (and V2 plugin options) in your global
> `~/.config/opencode/opencode.json(c)` so every project shares them. Nothing is written to a
> project's `opencode.json(c)`.

## Features

### 1. Automatic Model Discovery at Startup
The server plugin's `config` hook discovers models from any provider with a `baseURL` on every OpenCode startup (unless the provider sets `autoRefresh: false`; per-provider 5h auto refresh is also on by default and newly added providers start with it off). Models are always up-to-date without manual intervention.

### 2. OpenAI-compatible **and** Anthropic Message Style APIs
Pick the wire protocol per provider — `openai` (OpenAI-compatible, Bearer auth) or `anthropic` (Anthropic Messages API, `x-api-key` + `anthropic-version` headers). The V1 `/add-provider` wizard and V2 `Providers+` add-provider flows infer it from the pasted URL or endpoint (Anthropic hosts, `/anthropic` paths and `/messages` endpoints, with `/messages` or `/chat/completions` stripped before `/models`); you can still force it with `"apiStyle": "anthropic"` in the provider config. Discovery adapts its request style (auth headers, `display_name` field) automatically.

### 3. models.dev Metadata Enrichment
Discovered models are cross-referenced against the [models.dev](https://models.dev) catalog (the same source OpenCode uses natively) to enrich them with accurate context windows, output limits, costs, capabilities (tool calling, reasoning, temperature), input/output modalities, and configurable `reasoning_options` (thinking toggle / effort levels) used by the V2 `Providers+` UI.

### 4. `/add-provider` and `/edit-provider` Slash Commands (V1 TUI)
An interactive TUI wizard for adding new providers:
- Prompts for Provider ID, Base URL, API Key and an optional display-name prefix; the API style is inferred from the pasted URL/endpoint (OpenAI-compatible or Anthropic Messages)
- Validates inputs and checks for duplicates
- Discovers models to confirm the endpoint works before saving
- Writes `dynamic: true` so models are re-discovered on each startup

`/edit-provider` edits an existing provider: pick it, then change Provider ID, display name or Base URL (the current values are prefilled). Only changed fields are written to the global config; renaming moves the whole `provider.<id>` entry. Restart OpenCode to apply provider changes.

`/providers` opens the interactive Providers+ menu (add, refresh all, edit provider, add model IDs, delete model, reload one provider, per-provider auto refresh — on by default, off also skips startup discovery, model settings, delete provider). `/delete-provider` removes a provider after confirmation, and `/delete-model` removes one model from a provider's `models` in the global config (comments and other entries are kept).

### 5. `Providers+` TUI (V2, under `opencode_fc_additionals`)
Open `/providers` (palette: "Providers+ - providers & models", grouped under `opencode_fc_additionals`) or click the `Providers+` entry in the status footer. The dialog shows a top `opencode_fc_additionals` header as the umbrella for future additions, with `Providers+` as the screen title:
- Lists your configured providers (always with "Add provider…" and "Refresh all providers") with their display names, model counts and status badges (no base URL row)
- Opens a provider detail view showing **all** model IDs (no truncation) with full metadata (model type, limits, modalities, tools, reasoning/thinking support and this chat's saved thinking choice), with actions to **edit the provider** (Provider ID, display name and Base URL with current values prefilled; only changed fields are saved), add model IDs to that provider, delete any model from that provider (custom models are removed from config; discovered models are hidden until a later refresh rediscovers them), reload just that provider, and toggle **auto refresh** (re-discovery every 5 hours and startup discovery; default on, `autoRefresh: false` disables both for that provider; newly added providers start off, persisted per provider under the V2 plugin options). The list shows the display name when it differs from the ID
- Adding model IDs asks for the OpenCode model type (`chat` default, or `decision`, `image`, `video`, `realtime`, `embedding`, `transcription`), required max input and max output tokens (defaults 128000 and 4096), and then the thinking level for the current chat when the model supports thinking (`off` is the default for new custom models); the type and limits are persisted on the config model entry, custom models are protected from discovery refresh, and non-chat types are badged in the detail view
- Choosing a model with configurable thinking opens a **per-chat** thinking level/effort picker and preselects what this session already uses; the choice is saved per session (never globally) and applied through OpenCode's native session variant. Changes made in OpenCode's own model picker stay in sync with that session. Models without thinking options show an info message; with no open chat, thinking is explained as a per-chat choice
- Auto-compact lives in a small button above the chat composer (`composer.before`) that opens a modal with the per-session token threshold and a **Queue** toggle (off by default; on waits for the current turn to finish, off compacts immediately). Leave the threshold empty and save to turn it off; it is not in Providers+ and not in the Context panel
- Shared plugin settings live in **opencode_fc_additionals settings** (`/settings-plus`), not in Providers+: the **Provider request timeout** configures the whole-request timeout for managed providers, defaulting to 180 seconds (`requestTimeoutSeconds`, applied as OpenCode `settings.timeout` unless the provider sets its own)
- Keyboard: `enter` open/select, `a` add provider, `e` edit provider, `m` add model IDs, `x` delete model, `t` auto refresh, `r` refresh all / reload provider, `u` accounts, `d` delete provider, `←` back, `esc` close

#### 5b. `opencode_fc_additionals settings` TUI (V2, under `opencode_fc_additionals`)
`/settings-plus` (alias `/fc-settings`) is the shared settings surface for `opencode_fc_additionals` and future additions. It currently edits the **Provider request timeout** (5-86400 seconds, default 180; providers with their own `settings.timeout` keep it).

#### 5c. `Providers+` Desktop GUI (V2, OpenCode 2.6.4)
The V2 package also ships an OpenCode Desktop GUI part (`./gui-experimental`, contract `1.22`). It loads from the same `plugins` entry as the server and TUI — no extra install step. `Providers+` appears as a session side panel, a Settings page, a titlebar button, a command palette entry and the `/providers` slash command. It offers the provider list with a per-provider refresh icon, model count and status badges (no base URL on the row), model metadata, add-provider/add-model flows (API style is inferred from the pasted URL, no manual selector), named accounts (add, switch, and icon-only Edit/Delete buttons), icon-only Edit, trash Delete and chevron-right Open buttons on every provider list row (provider settings live in the opened provider window), icon-only Edit provider and Delete provider buttons in the provider detail view's top action row above the accounts and model list (Edit opens one modal dialog for Provider ID, display name and Base URL with errors inside the dialog), a trash delete icon button on every model row (custom models are removed from config; discovered models are hidden until a later refresh rediscovers them), an icon-only gear settings button on every model row (change per-chat thinking level, max input and max output), refresh and 5-hour auto refresh over the server RPC. Deleting a provider removes it from the list immediately (stale status reloads cannot bring it back), **Refresh all** also reloads status, and the auto refresh switch flips immediately and queues rapid toggles to save only the latest value, reverting only on a genuine failure; auto refresh defaults on (`autoRefresh: false` disables the timer and startup discovery) and newly added providers persist `false`. Setting saves are not queued behind discovery/status work, are retried across the config-save plugin hot reload, and the reloaded plugin reuses the cached model inventory instead of re-fetching every endpoint right away. Auto-compact is shown as a small neutral button above the chat composer (`composer.before`) that opens a modal with the per-session threshold and a **Queue** toggle (off by default); leave the threshold empty and save to turn it off. It is not in Providers+ and not in the Context panel. Shared plugin settings live in a separate **opencode_fc_additionals settings** Settings page (also `/settings-plus`), which holds the **Provider request timeout** card (default 180s); the global refresh-on-add setting was removed. Thinking levels are chosen in OpenCode's own model picker (native per-chat model variants) and are not shown in Providers+. Add-model asks for required max input/output tokens (default 128000/4096). Failed refreshes keep previous model IDs until a successful refresh, and custom models are protected from discovery refresh. All row controls are icon buttons (`chevron-right` / `settings-gear` / `edit` / `trash`), not text buttons; the action row wraps to fit narrow windows and the detail view no longer has a Delete provider button below the model list. The UI gates each action or button separately, so one running refresh or save does not lock the whole panel.

### 6. `/add-model` Slash Command (V1 TUI) - Manual Model IDs
Add model IDs **per provider** by hand, for endpoints that do not list every model they serve:
- Pick a provider, enter one or more model IDs (comma or space separated)
- Each ID is validated and enriched with models.dev metadata (limits, cost, capabilities)
- Saved to the provider's `models` in your config; discovery keeps running alongside them

### 7. `/reload-models` Slash Command (V1 TUI)
A TUI slash command (also available as `/refresh-models`) that re-discovers models from all providers with a `baseURL` without restarting OpenCode. Clears the models.dev cache and updates the live config in one step. Manually added models are kept.

### 8. `add-provider` and `edit-provider` Agent Tools (Web / Desktop / TUI)
A server-side tool the AI agent can call to add a new provider programmatically. Works in all interfaces (web, desktop, and TUI). Accepts provider ID, base URL, API key, display style, an optional API style override (inferred from the URL when omitted), and name prefix as arguments, validates the endpoint, discovers models, and persists the provider config.

The `edit-provider` tool edits an existing provider in the global config: the provider ID to edit, an optional new provider ID, display name (empty clears it) and base URL. Restart OpenCode to apply provider changes.

### 9. `refresh-models` Agent Tool (Web / Desktop / TUI)
A server-side tool the AI agent can call to re-discover models from all dynamic providers and update the live config. Clears the models.dev metadata cache, fetches `/models` from every provider with a baseURL, enriches them, and persists the updated config. Works in all interfaces without restarting.

### 10. Duplicate Model ID Disambiguation
When two providers expose the same model IDs and they collide in the model picker, give one provider a `modelPrefix` (config key on V1, plugin option on V2): its models are listed with a prefixed display name (V1) or a prefixed, provider-unique model ID (V2 — requests still send the real upstream model ID).

## Installation

Install exactly one track, matching your OpenCode version. The V1 and V2 plugins have different
package names and config keys (`"plugin"` vs `"plugins"`).

### OpenCode V1 (`>=1.14`): `@plangto/opencode_fc_additionals`

```bash
opencode plugin add @plangto/opencode_fc_additionals
```

or add it to the `plugin` array of `opencode.json(c)`:

```jsonc
{
  "plugin": ["@plangto/opencode_fc_additionals"]
}
```

### OpenCode V2 (`2.6.4`): `@plangto/opencode_fc_additionals_v2`

```bash
opencode plugin add @plangto/opencode_fc_additionals_v2
```

or add it to the `plugins` array of `opencode.json(c)`:

```jsonc
{
  "plugins": ["@plangto/opencode_fc_additionals_v2"]
}
```

#### Alternative: Local Clone (for Development)

```bash
git clone https://github.com/Plangto/opencode_fc_additionals
cd opencode_fc_additionals/packages/v2
npm ci --ignore-scripts
npm run build
```

Then point `plugins` at the `packages/v2` package directory using its absolute path (a directory,
not a file): OpenCode V2 loads the server, TUI and RPC parts from `dist/v2` plus the Desktop GUI
part from `gui/plugin.toml` through the package's exports. Pointing directly at `dist/v2` loads
only the server/TUI/RPC parts, not the GUI.

```jsonc
{
  "plugins": ["file:///absolute/path/to/opencode_fc_additionals/packages/v2"]
}
```

See the [V2 README](https://github.com/Plangto/opencode_fc_additionals/blob/main/packages/v2/README.md) for V2 configuration (`providers.<id>.settings.baseURL`).

## Configuration

> Provider entries from the TUI, GUI and agent tools are saved to the global config
> `~/.config/opencode/opencode.json(c)` (`$OPENCODE_CONFIG_DIR` overrides the directory). V1 writes
> `provider.<id>`; V2 writes `providers.<id>` and plugin options under its `plugins` entry.

### Adding a Provider via TUI (V1)
Run `/add-provider` in the OpenCode TUI and follow the interactive prompts. The API style is inferred from the pasted URL/endpoint (Anthropic hosts, `/anthropic` paths or `/messages` endpoints use Anthropic Messages; otherwise OpenAI-compatible). The provider will be added with `dynamic: true` so models are discovered automatically on each startup.

### Adding Model IDs Manually via TUI (V1)
Run `/add-model` in the OpenCode TUI, pick a provider, and enter one or more model IDs. They are validated, enriched with models.dev metadata, and saved to that provider's `models` in your config. `/reload-models` (or a restart) brings them into the model picker; dynamic discovery keeps running for that provider.

To remove one model from a provider, run `/delete-model` (or choose **Delete model…** in the `/providers` provider menu). Only models defined in `provider.<id>.models` are removed; comments and other config entries are kept. Dynamic discovery may re-add a discovered model on the next reload.

### Editing a Provider via TUI (V1)
Run `/edit-provider` in the OpenCode TUI, pick the provider, then change its Provider ID, display name or Base URL. The current values are prefilled; only changed fields are written to the global config. Renaming moves the whole `provider.<id>` entry to the new ID. Restart OpenCode to apply provider changes.

### Adding a Provider via the Agent (Web / Desktop)
Ask the AI agent to add a provider. The agent will use the `add-provider` tool with the parameters you provide. For example: *"Add an Anthropic-style provider called my-proxy at https://api.proxy.com/v1 with API key sk-..."*

### Adding a Provider Manually
Add a provider to `opencode.json` with a `baseURL`. Models will be discovered automatically:

```json
{
  "provider": {
    "my-proxy": {
      "name": "My Proxy",
      "options": {
        "baseURL": "https://api.proxy.com/v1"
      }
    }
  }
}
```

For an Anthropic Messages-style endpoint, set the API style:

```json
{
  "provider": {
    "my-proxy": {
      "name": "My Proxy",
      "apiStyle": "anthropic",
      "options": {
        "baseURL": "https://api.anthropic.com/v1"
      }
    }
  }
}
```

For explicit opt-in, set `"dynamic": true`.

### Duplicate Model IDs Across Providers

If two providers expose the same model IDs and they collide in the model picker, set a display-name
prefix on one of them:

```json
{
  "provider": {
    "my-proxy": {
      "modelPrefix": "myproxy",
      "options": { "baseURL": "https://api.proxy.com/v1" }
    }
  }
}
```

Its models are then listed as `myproxy: <model name>` (V2 additionally gives them provider-unique
model IDs while still sending the real upstream ID to the endpoint).

### API Key Authentication

API keys can be set in three ways:

1. **Via the `/add-provider` TUI command** (stored securely via OpenCode's auth system)
2. **In config** under `options.apiKey`:
   ```json
   {
     "provider": {
       "my-proxy": {
         "options": {
           "baseURL": "https://api.proxy.com/v1",
           "apiKey": "sk-..."
         }
       }
     }
   }
   ```
3. **Via environment variable** using the pattern `OPENCODE_LOCAL_<PROVIDER_ID>_API_KEY`:
   ```bash
   export OPENCODE_LOCAL_MY_PROXY_API_KEY=sk-...
   ```

## How It Works

1. On startup, the server plugin's `config` hook iterates all providers with a `baseURL`
2. For each eligible provider (no models defined, or `dynamic: true`), it fetches `<baseURL>/models` with the auth style matching the provider's API style
3. Each discovered model ID is cross-referenced against the models.dev catalog
4. Matching models get enriched metadata (context window, costs, capabilities, modalities)
5. Enriched models are merged into the live config before OpenCode loads providers; manually added models are preserved
6. The provider uses `@ai-sdk/openai-compatible` (or `@ai-sdk/anthropic` for Anthropic-style endpoints) as the SDK package

## Discovery Trigger

A provider is eligible for discovery when it has `options.baseURL` and either:
- Has `dynamic: true` set in config, **or**
- Has no `models` key (or empty models) in config

Providers that already have models defined in config are left unchanged unless `dynamic: true` is set.

## Troubleshooting

### Built-in Providers Appear Alongside a Proxy

Some OpenAI-compatible proxies return model IDs that overlap with OpenCode's built-in provider namespaces. If OpenCode auto-displays built-in providers you do not intend to use, suppress them with the `disabled_providers` config key. After changing config, restart OpenCode so the provider list is rebuilt. If a model from your provider is hidden because another provider lists the same ID, set `modelPrefix` (see above).

## Limitations
- **Startup latency**: Each dynamic provider adds a network request at startup (endpoint discovery capped at 15s, plus models.dev fetch on first run); providers with cached models show them immediately and refresh in the background
- **models.dev coverage**: Models not in the models.dev catalog get sensible defaults (128k context window, 4096 output limit, text-only modalities)
- **Capabilities detection**: Endpoint-reported capabilities (`supported_parameters`, `capabilities`) are merged with models.dev data; neither source alone is complete for all proxies

## Development

```bash
git clone https://github.com/Plangto/opencode_fc_additionals
cd opencode_fc_additionals
npm ci
npm run build
```

CI and the tag-driven npm release process for both packages are described in [RELEASING.md](https://github.com/Plangto/opencode_fc_additionals/blob/main/RELEASING.md).

## Credits

This project is a continuation of [b3nw/opencode-dynamic-custom-providers](https://github.com/b3nw/opencode-dynamic-custom-providers) by [b3nw](https://github.com/b3nw), which this fork is based on.

Used [Freebuff](https://freebuff.com/?ref=ref-5b2729c6-5b6e-4981-b0f8-9778f57b0878&via=rewards_link) for development.

## Support

If you want to support me, you can donate **TON/GRAM**:

`UQAz9mcfJ5qlba97SPbrCw-Yt8OhhT58yG9PzARyu1Muz0jV`

