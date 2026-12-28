import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import { discoverAndEnrich, inferApiStyle } from "./discovery.js"
import { sanitizeErrorMessage, sanitizeUrl } from "./security.js"
import { REFRESH_WORKERS, reloadAllProviders, runWithConcurrency, addProvider, validateAddProviderParams, validateEditProviderParams, persistProviderApiKey } from "./commands.js"
import {
  persistProvidersToLocalConfig,
  removeProviderFromLocalConfig,
  updateModelLimitInLocalConfig,
  updateProviderInLocalConfig,
} from "./persist.js"
import { shouldDiscover, isAutoRefreshEnabled, getApiKey, type ProviderConfig, type OpenCodeConfig } from "./types.js"

export const id = "opencode-fc-additionals"

export type { ProviderConfig, OpenCodeConfig } from "./types.js"
export { getApiKey } from "./types.js"

export const server: Plugin = async ({ client }) => {
  await client.app.log({
    body: {
      level: "info",
      message: "Plugin initialized",
      service: id,
    },
  })

  /** Refreshes providers whose auto refresh is on (default on unless `autoRefresh: false`) every 5 hours. */
  async function autoRefreshTick(): Promise<void> {
    const { data: config } = await client.config.get()
    const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}
    const auto: Record<string, ProviderConfig> = {}
    for (const [providerId, provider] of Object.entries(providers)) {
      if (isAutoRefreshEnabled(provider) && provider.options?.baseURL) auto[providerId] = provider
    }
    if (Object.keys(auto).length === 0) return
    const result = await reloadAllProviders(auto)
    if (result.totalModels > 0) {
      await persistProvidersToLocalConfig(client, auto, result.updatedProviderIds)
    }
    await client.app.log({
      body: {
        level: "info",
        message: `Auto refresh: reloaded ${result.totalModels} model(s) from ${result.providerCount} provider(s).`,
        service: id,
      },
    })
  }

  const autoRefreshTimer = setInterval(() => {
    void autoRefreshTick().catch((error) => {
      void client.app
        .log({
          body: {
            level: "warn",
            message: `Auto refresh failed: ${sanitizeErrorMessage(error)}`,
            service: id,
          },
        })
        .catch(() => undefined)
    })
  }, 5 * 60 * 60 * 1000)
  autoRefreshTimer.unref?.()

  return {
    dispose: async () => {
      clearInterval(autoRefreshTimer)
    },
    config: async (cfg: OpenCodeConfig) => {
      if (!cfg.provider) return

      const discoverable = Object.entries(cfg.provider).filter(([, providerConfig]) => shouldDiscover(providerConfig))
      await runWithConcurrency(discoverable, REFRESH_WORKERS, async ([providerId, providerConfig]) => {
        const baseURL = providerConfig.options!.baseURL!
        const apiKey = getApiKey(providerConfig, providerId)

        try {
          await client.app.log({
            body: {
              level: "info",
              message: `Discovering models from ${providerId} at ${sanitizeUrl(baseURL)}`,
              service: id,
            },
          })

          const displayStyle = providerConfig.displayStyle ?? "name"
          const style = providerConfig.apiStyle ?? inferApiStyle(baseURL)
          const models = await discoverAndEnrich(baseURL, apiKey, displayStyle, style)
          const count = Object.keys(models).length

          if (count === 0) {
            await client.app.log({
              body: {
                level: "warn",
                message: `No models discovered from ${providerId}`,
                service: id,
              },
            })
            return
          }

          // Merge with existing config models instead of replacing them: manually added
          // models (/add-model) survive every discovery, config overrides keep precedence.
          const prefix = providerConfig.modelPrefix
          if (prefix) {
            for (const [modelId, model] of Object.entries(models)) {
              models[modelId] = { ...model, name: `${prefix}: ${model.name}` }
            }
          }
          providerConfig.models = { ...providerConfig.models, ...models }
          providerConfig.npm = providerConfig.npm ?? (style === "anthropic" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible")
          providerConfig.api = providerConfig.api ?? baseURL

          await client.app.log({
            body: {
              level: "info",
              message: `Discovered ${count} model(s) from ${providerId}`,
              service: id,
            },
          })
        } catch (error) {
          await client.app.log({
            body: {
              level: "warn",
              message: `Failed to discover models from ${providerId}: ${sanitizeErrorMessage(error)}`,
              service: id,
            },
          })
        }
      })
    },

    tool: {
      "refresh-models": tool({
        description:
          "Re-discover models from all dynamic providers and update the live config. " +
          "Clears the models.dev metadata cache, fetches /models from every provider " +
          "with a baseURL, enriches them, and persists the updated config.",
        args: {},
        async execute() {
          const { data: config } = await client.config.get()
          const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}

          const result = await reloadAllProviders(providers)

          if (result.providerCount === 0) {
            return "No dynamic providers configured. Add a provider with a baseURL first."
          }

          if (result.totalModels > 0) {
            await persistProvidersToLocalConfig(client, providers, result.updatedProviderIds)
          }

          const lines: string[] = []
          if (result.failures === 0) {
            lines.push(
              `Reloaded ${result.totalModels} model(s) from ${result.providerCount} provider(s).`,
            )
          } else {
            lines.push(
              `Reloaded ${result.totalModels} model(s) with ${result.failures} failure(s).`,
            )
          }
          for (const w of result.warnings) lines.push(`Warning: ${w}`)
          for (const e of result.errors) lines.push(`Error: ${e}`)

          return lines.join("\n")
        },
      }),

      "add-provider": tool({
        description:
          "Add a new OpenAI-compatible provider with dynamic model discovery. " +
          "Validates the endpoint, discovers available models, enriches them with " +
          "models.dev metadata, and persists the provider to the config.",
        args: {
          providerId: tool.schema
            .string()
            .describe("Unique provider ID (alphanumeric, hyphens, underscores only)"),
          baseURL: tool.schema
            .string()
            .describe("Base URL of the OpenAI-compatible API endpoint (e.g. https://api.example.com/v1)"),
          apiKey: tool.schema
            .string()
            .optional()
            .describe("API key for authentication (optional)"),
          displayStyle: tool.schema
            .enum(["slug", "name"])
            .optional()
            .describe("How to display model names: 'name' for friendly name (default), 'slug' for full ID"),
          apiStyle: tool.schema
            .enum(["openai", "anthropic"])
            .optional()
            .describe("Wire protocol override: 'openai' or 'anthropic' (inferred from the base URL when omitted)"),
          modelPrefix: tool.schema
            .string()
            .optional()
            .describe("Prefix for discovered models' display names, e.g. 'myproxy' shows 'myproxy: gpt-4o' (disambiguates duplicate model IDs)"),
          overwrite: tool.schema
            .boolean()
            .optional()
            .describe("Overwrite if a provider with this ID already exists (default: false)"),
        },
        async execute(args) {
          const { data: config } = await client.config.get()
          const providers = (config?.provider as Record<string, ProviderConfig>) ?? {}

          const validationError = validateAddProviderParams(args, providers)
          if (validationError) return validationError

          const result = await addProvider(args)
          if (!result.success || !result.providerEntry) return result.message

          await persistProviderApiKey(
            result.providerEntry,
            args.providerId,
            args.apiKey,
            async (id, key) => {
              await client.auth.set({ path: { id }, body: { type: "api", key } })
              return true
            },
          )

          providers[args.providerId] = result.providerEntry
          await persistProvidersToLocalConfig(client, providers, [args.providerId])

          return result.message
        },
      }),

      "edit-provider": tool({
        description:
          "Edit an existing custom provider in the global OpenCode config: change its display name, " +
          "base URL or provider ID. Renaming moves the whole provider entry to the new ID. " +
          "Restart OpenCode to apply the change.",
        args: {
          providerId: tool.schema.string().describe("Existing provider ID to edit"),
          newProviderId: tool.schema
            .string()
            .optional()
            .describe("New provider ID (alphanumeric, hyphens, underscores only). Omit to keep the current ID"),
          name: tool.schema
            .string()
            .optional()
            .describe("New display name. Pass an empty string to remove the display name and use the ID"),
          baseURL: tool.schema
            .string()
            .optional()
            .describe("New base URL of the API endpoint (e.g. https://api.example.com/v1)"),
        },
        async execute(args) {
          const newProviderId = args.newProviderId?.trim()
          const params = {
            providerId: args.providerId,
            ...(newProviderId && newProviderId !== args.providerId ? { newProviderId } : {}),
            ...(args.name !== undefined ? { name: args.name.trim() } : {}),
            ...(args.baseURL !== undefined ? { baseURL: args.baseURL.trim() } : {}),
          }
          const validationError = validateEditProviderParams(params)
          if (validationError) return validationError

          try {
            let existing: ProviderConfig = {}
            try {
              const { data: config } = await client.config.get()
              existing = ((config?.provider as Record<string, ProviderConfig>) ?? {})[args.providerId] ?? {}
            } catch {
              // The config client is optional for the rename warning.
            }
            const saved = await updateProviderInLocalConfig(args.providerId, {
              ...(params.newProviderId !== undefined ? { newProviderId: params.newProviderId } : {}),
              ...(params.name !== undefined ? { name: params.name } : {}),
              ...(params.baseURL !== undefined ? { baseURL: params.baseURL } : {}),
            })
            if (saved.providerId !== args.providerId) {
              const warning = existing.options?.apiKey
                ? ""
                : " OpenCode stores auth keys per provider ID; if this provider had a key in the auth store, set it again for the new ID."
              return `Provider '${args.providerId}' renamed to '${saved.providerId}' in ${saved.path}. Models and config options were kept.${warning} Restart OpenCode to apply the change.`
            }
            return `Provider '${saved.providerId}' updated in ${saved.path}. Restart OpenCode to apply the change.`
          } catch (error) {
            return `Failed to update provider: ${sanitizeErrorMessage(error)}`
          }
        },
      }),

      "delete-provider": tool({
        description:
          "Delete a provider from the global OpenCode config. Removes provider.<id> and keeps comments " +
          "and other providers. Restart OpenCode to apply the change.",
        args: {
          providerId: tool.schema.string().describe("Provider ID to delete"),
        },
        async execute(args) {
          try {
            const saved = await removeProviderFromLocalConfig(args.providerId.trim())
            return `Provider '${args.providerId.trim()}' deleted from ${saved.path}. Restart OpenCode to apply the change.`
          } catch (error) {
            return `Failed to delete provider: ${sanitizeErrorMessage(error)}`
          }
        },
      }),

      "model-settings": tool({
        description:
          "Set or reset the max input / max output token limits of one model in provider.<id>.models. " +
          "Use 0 to restore the default. Restart OpenCode or reload models to apply.",
        args: {
          providerId: tool.schema.string().describe("Provider ID that owns the model"),
          modelId: tool.schema.string().describe("Model ID as written under provider.<id>.models"),
          input: tool.schema
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Max input tokens (0 restores the default)"),
          output: tool.schema
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Max output tokens (0 restores the default)"),
        },
        async execute(args) {
          if (args.input === undefined && args.output === undefined) {
            return "Nothing to update: provide input and/or output token limits."
          }
          try {
            const saved = await updateModelLimitInLocalConfig(args.providerId.trim(), args.modelId.trim(), {
              ...(args.input !== undefined ? { input: args.input } : {}),
              ...(args.output !== undefined ? { output: args.output } : {}),
            })
            const parts: string[] = []
            if (args.input !== undefined) parts.push(`max input ${args.input === 0 ? "default" : args.input}`)
            if (args.output !== undefined) parts.push(`max output ${args.output === 0 ? "default" : args.output}`)
            return `Model '${args.providerId.trim()}/${args.modelId.trim()}' limits saved (${parts.join(", ")}) in ${saved.path}. Restart OpenCode or reload models to apply.`
          } catch (error) {
            return `Failed to update model limits: ${sanitizeErrorMessage(error)}`
          }
        },
      }),
    },
  }
}

export default { id, server }
