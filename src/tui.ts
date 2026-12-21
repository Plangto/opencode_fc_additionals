import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { ApiStyle, DisplayStyle } from "./discovery.js"
import type { ProviderConfig } from "./types.js"
import {
  reloadAllProviders,
  addProvider,
  validateAddProviderParams,
  validateEditProviderParams,
  validateProviderId,
  validateModelIds,
  persistProviderApiKey,
} from "./commands.js"
import { enrichManualModel } from "./discovery.js"
import { persistProvidersToLocalConfig, updateProviderInLocalConfig } from "./persist.js"

export const id = "opencode-fc-additionals"

function showPrompt(api: TuiPluginApi, title: string, placeholder?: string, initial?: string): Promise<string | null> {
  return new Promise((resolve) => {
    api.ui.dialog.replace(
      () =>
        api.ui.DialogPrompt({
          title,
          placeholder,
          ...(initial !== undefined ? { value: initial } : {}),
          onConfirm: (value: string) => resolve(value),
          onCancel: () => resolve(null),
        }),
      () => resolve(null),
    )
  })
}

function showConfirm(api: TuiPluginApi, title: string, message: string): Promise<boolean> {
  return new Promise((resolve) => {
    api.ui.dialog.replace(
      () =>
        api.ui.DialogConfirm({
          title,
          message,
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false),
        }),
      () => resolve(false),
    )
  })
}

function showSelect<V>(
  api: TuiPluginApi,
  title: string,
  options: Array<{ title: string; value: V; description?: string }>,
): Promise<V | null> {
  return new Promise((resolve) => {
    api.ui.dialog.replace(
      () =>
        api.ui.DialogSelect({
          title,
          options: options.map((o) => ({
            ...o,
            onSelect: () => resolve(o.value),
          })),
        }),
      () => resolve(null),
    )
  })
}

export const tui: TuiPlugin = async (api: TuiPluginApi) => {
  api.command.register(() => [
    {
      title: "Reload Models",
      value: "reload-models",
      description: "Re-discover models from all dynamic providers without restarting",
      slash: {
        name: "reload-models",
        aliases: ["refresh-models"],
      },
      onSelect: async () => {
        const { data: config } = await api.client.config.get()
        const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}

        const result = await reloadAllProviders(providers)

        if (result.providerCount === 0) {
          api.ui.toast({ message: "No dynamic providers configured.", variant: "warning" })
          return
        }

        api.ui.toast({
          message: `Reloading models from ${result.providerCount} provider(s)...`,
          variant: "info",
        })

        for (const w of result.warnings) {
          api.ui.toast({ message: w, variant: "warning" })
        }
        for (const e of result.errors) {
          api.ui.toast({ message: e, variant: "error" })
        }

        if (result.totalModels > 0) {
          await persistProvidersToLocalConfig(api.client, providers, result.updatedProviderIds)
        }

        if (result.failures === 0) {
          api.ui.toast({
            message: `Reloaded ${result.totalModels} model(s) from ${result.providerCount} provider(s).`,
            variant: "success",
          })
        } else if (result.totalModels > 0) {
          api.ui.toast({
            message: `Reloaded ${result.totalModels} model(s) with ${result.failures} failure(s). Check provider URLs/keys.`,
            variant: "warning",
          })
        }
      },
    },
    {
      title: "Add Provider",
      value: "add-provider",
      description: "Add a new OpenAI-compatible custom provider with dynamic model discovery",
      slash: {
        name: "add-provider",
      },
      onSelect: async () => {
        const rawProviderId = await showPrompt(api, "Provider ID", "e.g., my-proxy (alphanumeric only)")
        if (!rawProviderId) return

        const providerId = rawProviderId.trim()
        const idError = validateProviderId(providerId)
        if (idError) {
          api.ui.toast({ message: idError, variant: "error" })
          return
        }

        const { data: config } = await api.client.config.get()
        const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}

        let overwrite = false
        if (providers[providerId]) {
          overwrite = await showConfirm(
            api,
            "Provider already exists",
            `A provider with ID '${providerId}' already exists. Overwrite it?`,
          )
          if (!overwrite) return
        }

        const rawBaseURL = await showPrompt(api, "Base URL", "https://api.example.com/v1")
        if (!rawBaseURL) return

        const baseURL = rawBaseURL.trim()

        const rawApiKey = await showPrompt(api, "API Key (Optional)", "sk-...")
        const apiKey = rawApiKey?.trim() || undefined

        const displayStyle = await showSelect<DisplayStyle>(api, "Model Display Names", [
          {
            title: "Full Slug",
            value: "slug",
            description: "vertex/gemini-3.1-pro (best for proxies)",
          },
          {
            title: "Friendly Name",
            value: "name",
            description: "Gemini 3.1 Pro (may be ambiguous)",
          },
        ])
        if (!displayStyle) return

        const apiStyle = await showSelect<ApiStyle>(api, "API Style", [
          {
            title: "OpenAI Compatible",
            value: "openai",
            description: "GET /v1/models, Bearer auth, chat/completions",
          },
          {
            title: "Anthropic Messages",
            value: "anthropic",
            description: "x-api-key auth, Anthropic Messages API (e.g. api.anthropic.com/v1)",
          },
        ])
        if (!apiStyle) return

        const rawModelPrefix = await showPrompt(api, "Model Name Prefix (Optional)", "e.g. myproxy - disambiguates duplicate model IDs; leave empty for none")
        const modelPrefix = rawModelPrefix?.trim() || undefined

        const params = { providerId, baseURL, apiKey, displayStyle, apiStyle, modelPrefix, overwrite }
        const validationError = validateAddProviderParams(params, providers)
        if (validationError) {
          api.ui.toast({ message: validationError, variant: "error" })
          return
        }

        api.ui.toast({ message: `Discovering models from ${baseURL}...`, variant: "info" })

        const result = await addProvider(params)

        if (!result.success || !result.providerEntry) {
          api.ui.toast({ message: result.message, variant: "warning" })
          return
        }

        await persistProviderApiKey(
          result.providerEntry,
          providerId,
          apiKey,
          async (id, key) => {
            await api.client.auth.set({ providerID: id, auth: { type: "api", key } })
            return true
          },
        )

        providers[providerId] = result.providerEntry
        await persistProvidersToLocalConfig(api.client, providers, [providerId])

        api.ui.toast({ message: result.message, variant: "success" })
      },
    },
    {
      title: "Edit Provider",
      value: "edit-provider",
      description: "Change an existing provider's display name, base URL or provider ID",
      slash: {
        name: "edit-provider",
      },
      onSelect: async () => {
        const { data: config } = await api.client.config.get()
        const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}
        const ids = Object.keys(providers)
        if (ids.length === 0) {
          api.ui.toast({ message: "No providers configured. Use /add-provider first.", variant: "warning" })
          return
        }

        const providerId = await showSelect<string>(
          api,
          "Edit provider - which provider?",
          ids.map((pid) => ({
            title: providers[pid]?.name && providers[pid].name !== pid ? `${pid} — ${providers[pid].name}` : pid,
            value: pid,
            description: `${providers[pid]?.options?.baseURL ?? providers[pid]?.api ?? ""}`,
          })),
        )
        if (!providerId) return

        const provider = providers[providerId] ?? {}
        const currentURL = provider.options?.baseURL ?? provider.api ?? ""

        const rawId = await showPrompt(
          api,
          `Provider ID (current: ${providerId})`,
          "Alphanumeric, hyphens, underscores only",
          providerId,
        )
        if (rawId === null) return
        const newProviderId = rawId.trim() || providerId

        const rawName = await showPrompt(
          api,
          `Display name (current: ${provider.name ?? providerId}) - leave empty to use the ID`,
          "e.g. My Proxy",
          provider.name ?? "",
        )
        if (rawName === null) return
        const name = rawName.trim()

        const rawURL = await showPrompt(
          api,
          `Base URL (current: ${currentURL})`,
          "https://api.example.com/v1",
          currentURL,
        )
        if (rawURL === null) return
        const baseURL = rawURL.trim()

        const changes = {
          ...(newProviderId !== providerId ? { newProviderId } : {}),
          ...(name !== (provider.name ?? "") ? { name } : {}),
          ...(baseURL !== currentURL ? { baseURL } : {}),
        }
        if (Object.keys(changes).length === 0) {
          api.ui.toast({ message: "Provider not changed. Nothing to save.", variant: "info" })
          return
        }

        const validationError = validateEditProviderParams({ providerId, ...changes })
        if (validationError) {
          api.ui.toast({ message: validationError, variant: "error" })
          return
        }

        try {
          const saved = await updateProviderInLocalConfig(providerId, changes)
          const message =
            saved.providerId !== providerId
              ? `Provider '${providerId}' renamed to '${saved.providerId}' in ${saved.path}. Restart OpenCode to apply the change.`
              : `Provider '${saved.providerId}' updated in ${saved.path}. Restart OpenCode to apply the change.`
          api.ui.toast({ message, variant: "success" })
        } catch (error) {
          api.ui.toast({
            message: `Provider not updated: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          })
        }
      },
    },
    {
      title: "Add Model IDs",
      value: "add-model",
      description: "Manually add model IDs to an existing provider (saved to config, per provider)",
      slash: {
        name: "add-model",
        aliases: ["add-models"],
      },
      onSelect: async () => {
        const { data: config } = await api.client.config.get()
        const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}

        const eligible = Object.entries(providers).filter(([, p]) => Boolean(p.options?.baseURL))
        if (eligible.length === 0) {
          api.ui.toast({ message: "No providers with a baseURL configured. Use /add-provider first.", variant: "warning" })
          return
        }

        const providerId = await showSelect<string>(
          api,
          "Provider",
          eligible.map(([pid, p]) => ({
            title: pid,
            value: pid,
            description: `${p.options?.baseURL ?? ""}${p.models ? ` - ${Object.keys(p.models).length} model(s)` : ""}`,
          })),
        )
        if (!providerId) return

        const rawIDs = await showPrompt(api, "Model IDs", "Comma or space separated, e.g. claude-sonnet-4-5, gpt-5.2")
        if (!rawIDs) return

        const { valid, invalid } = validateModelIds(rawIDs.split(/[\s,]+/))
        if (invalid.length > 0) {
          api.ui.toast({ message: `Skipped invalid model ID(s): ${invalid.join(", ")}`, variant: "warning" })
        }
        if (valid.length === 0) return

        const provider = providers[providerId]
        const existing = provider.models && typeof provider.models === "object" ? (provider.models as Record<string, unknown>) : {}
        const added: string[] = []
        const skipped: string[] = []
        for (const id of valid) {
          if (id in existing) {
            skipped.push(id)
            continue
          }
          const result = await enrichManualModel(id)
          if ("error" in result) {
            skipped.push(`${result.id} (${result.error})`)
            continue
          }
          existing[result.id] = result.model
          added.push(result.id)
        }

        if (added.length === 0) {
          api.ui.toast({ message: `No model was added. Skipped: ${skipped.join(", ") || "all already defined"}`, variant: "warning" })
          return
        }

        // Manual models are config-owned: keep discovery running alongside them.
        provider.models = existing
        provider.dynamic = true
        await persistProvidersToLocalConfig(api.client, providers, [providerId])

        const lines = [`Added ${added.length} model(s) to '${providerId}'.`]
        if (skipped.length > 0) lines.push(`Skipped: ${skipped.join(", ")}.`)
        lines.push("Run /reload-models (or restart) to see them in the model picker.")
        api.ui.toast({ message: lines.join(" "), variant: "success" })
      },
    },
  ])
}

export default { id, tui }
