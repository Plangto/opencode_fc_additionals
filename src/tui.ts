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
import {
  persistProvidersToLocalConfig,
  removeModelFromLocalConfig,
  removeProviderFromLocalConfig,
  setProviderAutoRefreshInLocalConfig,
  updateModelLimitInLocalConfig,
  updateProviderInLocalConfig,
} from "./persist.js"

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

async function loadProviders(api: TuiPluginApi): Promise<Record<string, ProviderConfig>> {
  const { data: config } = await api.client.config.get()
  return (config?.provider as Record<string, ProviderConfig>) ?? {}
}

function parseLimit(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === "0") return 0
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(trimmed)
  if (!match) return null
  const unit = match[2]?.toLowerCase()
  const value = Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1)
  return Number.isInteger(value) && value >= 0 ? value : null
}

async function reloadProviders(api: TuiPluginApi, onlyProviderId?: string): Promise<void> {
  const all = await loadProviders(api)
  const providers =
    onlyProviderId !== undefined
      ? all[onlyProviderId] !== undefined
        ? { [onlyProviderId]: all[onlyProviderId] }
        : {}
      : all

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
    await persistProvidersToLocalConfig(api.client, all, result.updatedProviderIds)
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
}

async function addProviderFlow(api: TuiPluginApi): Promise<void> {
  const rawProviderId = await showPrompt(api, "Provider ID", "e.g., my-proxy (alphanumeric only)")
  if (!rawProviderId) return

  const providerId = rawProviderId.trim()
  const idError = validateProviderId(providerId)
  if (idError) {
    api.ui.toast({ message: idError, variant: "error" })
    return
  }

  const providers = await loadProviders(api)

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
      title: "Friendly Name",
      value: "name",
      description: "Gemini 3.1 Pro (default; may be ambiguous)",
    },
    {
      title: "Full Slug",
      value: "slug",
      description: "vertex/gemini-3.1-pro (best for proxies)",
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

  const rawModelPrefix = await showPrompt(
    api,
    "Model Name Prefix (Optional)",
    "e.g. myproxy - disambiguates duplicate model IDs; leave empty for none",
  )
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
}

/** Returns the provider's final ID when saved/unchanged, or null when cancelled or failed. */
async function editProviderFlow(api: TuiPluginApi, presetProviderId?: string): Promise<string | null> {
  const providers = await loadProviders(api)
  const ids = Object.keys(providers)
  if (ids.length === 0) {
    api.ui.toast({ message: "No providers configured. Use /add-provider first.", variant: "warning" })
    return null
  }

  let providerId = presetProviderId
  if (!providerId || !providers[providerId]) {
    const picked = await showSelect<string>(
      api,
      "Edit provider - which provider?",
      ids.map((pid) => ({
        title: providers[pid]?.name && providers[pid].name !== pid ? `${pid} — ${providers[pid].name}` : pid,
        value: pid,
        description: `${providers[pid]?.options?.baseURL ?? providers[pid]?.api ?? ""}`,
      })),
    )
    if (!picked) return null
    providerId = picked
  }

  const provider = providers[providerId] ?? {}
  const currentURL = provider.options?.baseURL ?? provider.api ?? ""

  const rawId = await showPrompt(
    api,
    `Provider ID (current: ${providerId})`,
    "Alphanumeric, hyphens, underscores only",
    providerId,
  )
  if (rawId === null) return null
  const newProviderId = rawId.trim() || providerId

  const rawName = await showPrompt(
    api,
    `Display name (current: ${provider.name ?? providerId}) - leave empty to use the ID`,
    "e.g. My Proxy",
    provider.name ?? "",
  )
  if (rawName === null) return null
  const name = rawName.trim()

  const rawURL = await showPrompt(
    api,
    `Base URL (current: ${currentURL})`,
    "https://api.example.com/v1",
    currentURL,
  )
  if (rawURL === null) return null
  const baseURL = rawURL.trim()

  const changes = {
    ...(newProviderId !== providerId ? { newProviderId } : {}),
    ...(name !== (provider.name ?? "") ? { name } : {}),
    ...(baseURL !== currentURL ? { baseURL } : {}),
  }
  if (Object.keys(changes).length === 0) {
    api.ui.toast({ message: "Provider not changed. Nothing to save.", variant: "info" })
    return providerId
  }

  const validationError = validateEditProviderParams({ providerId, ...changes })
  if (validationError) {
    api.ui.toast({ message: validationError, variant: "error" })
    return null
  }

  try {
    const saved = await updateProviderInLocalConfig(providerId, changes)
    const renamed = saved.providerId !== providerId
    const message = renamed
      ? `Provider '${providerId}' renamed to '${saved.providerId}' in ${saved.path}. Restart OpenCode to apply the change.`
      : `Provider '${saved.providerId}' updated in ${saved.path}. Restart OpenCode to apply the change.`
    api.ui.toast({ message, variant: "success" })
    if (renamed && !provider.options?.apiKey) {
      api.ui.toast({
        message:
          `OpenCode stores API keys per provider ID. If '${providerId}' had a key in the auth store, ` +
          `set the key again for '${saved.providerId}' with /connect or add it as options.apiKey. Models were kept.`,
        variant: "warning",
      })
    }
    return saved.providerId
  } catch (error) {
    api.ui.toast({
      message: `Provider not updated: ${error instanceof Error ? error.message : String(error)}`,
      variant: "error",
    })
    return null
  }
}

async function addModelFlow(api: TuiPluginApi, presetProviderId?: string): Promise<void> {
  const providers = await loadProviders(api)
  const eligible = Object.entries(providers).filter(([, p]) => Boolean(p.options?.baseURL))
  if (eligible.length === 0) {
    api.ui.toast({ message: "No providers with a baseURL configured. Use /add-provider first.", variant: "warning" })
    return
  }

  let providerId = presetProviderId && eligible.some(([pid]) => pid === presetProviderId) ? presetProviderId : undefined
  if (!providerId) {
    const picked = await showSelect<string>(
      api,
      "Provider",
      eligible.map(([pid, p]) => ({
        title: pid,
        value: pid,
        description: `${p.options?.baseURL ?? ""}${p.models ? ` - ${Object.keys(p.models).length} model(s)` : ""}`,
      })),
    )
    if (!picked) return
    providerId = picked
  }
  const pid = providerId

  const rawIDs = await showPrompt(api, "Model IDs", "Comma or space separated, e.g. claude-sonnet-4-5, gpt-5.2")
  if (!rawIDs) return

  const { valid, invalid } = validateModelIds(rawIDs.split(/[\s,]+/))
  if (invalid.length > 0) {
    api.ui.toast({ message: `Skipped invalid model ID(s): ${invalid.join(", ")}`, variant: "warning" })
  }
  if (valid.length === 0) return

  const provider = providers[pid]
  const existing = provider.models && typeof provider.models === "object" ? (provider.models as Record<string, unknown>) : {}
  const added: string[] = []
  const skipped: string[] = []
  for (const modelId of valid) {
    if (modelId in existing) {
      skipped.push(modelId)
      continue
    }
    const result = await enrichManualModel(modelId)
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
  await persistProvidersToLocalConfig(api.client, providers, [pid])

  const lines = [`Added ${added.length} model(s) to '${pid}'.`]
  if (skipped.length > 0) lines.push(`Skipped: ${skipped.join(", ")}.`)
  lines.push("Run /reload-models (or restart) to see them in the model picker.")
  api.ui.toast({ message: lines.join(" "), variant: "success" })
}

async function deleteProviderFlow(api: TuiPluginApi, presetProviderId?: string): Promise<boolean> {
  const providers = await loadProviders(api)
  const ids = Object.keys(providers)
  if (ids.length === 0) {
    api.ui.toast({ message: "No providers configured.", variant: "warning" })
    return false
  }
  let providerId = presetProviderId
  if (!providerId || !providers[providerId]) {
    const picked = await showSelect<string>(
      api,
      "Delete provider - which provider?",
      ids.map((pid) => ({
        title: providers[pid]?.name && providers[pid].name !== pid ? `${pid} — ${providers[pid].name}` : pid,
        value: pid,
        description: `${providers[pid]?.options?.baseURL ?? providers[pid]?.api ?? ""}`,
      })),
    )
    if (!picked) return false
    providerId = picked
  }
  const confirmed = await showConfirm(
    api,
    `Delete provider — ${providerId}`,
    `Remove '${providerId}' from your global OpenCode config? This cannot be undone.`,
  )
  if (!confirmed) return false
  try {
    const saved = await removeProviderFromLocalConfig(providerId)
    try {
      await api.client.auth.remove({ providerID: providerId })
    } catch {
      // The auth entry may not exist or the host may not expose auth removal.
    }
    api.ui.toast({
      message: `Provider '${providerId}' deleted from ${saved.path}. Restart OpenCode to apply the change.`,
      variant: "success",
    })
    return true
  } catch (error) {
    api.ui.toast({
      message: `Provider not deleted: ${error instanceof Error ? error.message : String(error)}`,
      variant: "error",
    })
    return false
  }
}

async function deleteModelFlow(
  api: TuiPluginApi,
  presetProviderId?: string,
  presetModelId?: string,
): Promise<boolean> {
  const providers = await loadProviders(api)
  const withModels = Object.entries(providers).filter(
    ([, p]) => p.models !== undefined && typeof p.models === "object" && Object.keys(p.models).length > 0,
  )
  if (withModels.length === 0) {
    api.ui.toast({ message: "No provider models configured yet. Run /reload-models or /add-model first.", variant: "warning" })
    return false
  }
  let providerId =
    presetProviderId && withModels.some(([pid]) => pid === presetProviderId) ? presetProviderId : undefined
  if (!providerId) {
    const picked = await showSelect<string>(
      api,
      "Delete model - which provider?",
      withModels.map(([pid, p]) => ({
        title: pid,
        value: pid,
        description: `${Object.keys(p.models ?? {}).length} model(s) · ${p.options?.baseURL ?? p.api ?? ""}`,
      })),
    )
    if (!picked) return false
    providerId = picked
  }
  const provider = providers[providerId]
  const models =
    provider?.models && typeof provider.models === "object"
      ? (provider.models as Record<string, Record<string, unknown>>)
      : {}
  const modelIds = Object.keys(models)
  if (modelIds.length === 0) {
    api.ui.toast({ message: `Provider '${providerId}' has no models to delete.`, variant: "warning" })
    return false
  }
  let modelId = presetModelId && modelIds.includes(presetModelId) ? presetModelId : undefined
  if (!modelId) {
    const picked = await showSelect<string>(
      api,
      `Delete model - ${providerId}`,
      modelIds.map((mid) => {
        const model = models[mid] ?? {}
        const bits: string[] = []
        if (typeof model.name === "string" && model.name !== mid) bits.push(model.name)
        return { title: mid, value: mid, description: bits.join(" · ") || "Model in config" }
      }),
    )
    if (!picked) return false
    modelId = picked
  }
  const confirmed = await showConfirm(
    api,
    `Delete model - ${providerId}/${modelId}`,
    `Remove model '${modelId}' from provider '${providerId}' in your global OpenCode config? Dynamic discovery may re-add discovered models on the next reload.`,
  )
  if (!confirmed) return false
  try {
    const saved = await removeModelFromLocalConfig(providerId, modelId)
    api.ui.toast({
      message: `Model '${modelId}' deleted from provider '${providerId}' in ${saved.path}. Run /reload-models or restart to apply.`,
      variant: "success",
    })
    return true
  } catch (error) {
    api.ui.toast({
      message: `Model not deleted: ${error instanceof Error ? error.message : String(error)}`,
      variant: "error",
    })
    return false
  }
}

async function modelSettingsFlow(
  api: TuiPluginApi,
  presetProviderId?: string,
  presetModelId?: string,
): Promise<void> {
  const providers = await loadProviders(api)
  let providerId = presetProviderId && providers[presetProviderId] ? presetProviderId : undefined
  if (!providerId) {
    const eligible = Object.entries(providers).filter(
      ([, p]) => p.models !== undefined && typeof p.models === "object" && Object.keys(p.models).length > 0,
    )
    if (eligible.length === 0) {
      api.ui.toast({ message: "No provider models configured yet. Run /reload-models or /add-model first.", variant: "warning" })
      return
    }
    const picked = await showSelect<string>(
      api,
      "Model settings - which provider?",
      eligible.map(([pid, p]) => ({
        title: pid,
        value: pid,
        description: `${Object.keys(p.models ?? {}).length} model(s)`,
      })),
    )
    if (!picked) return
    providerId = picked
  }
  const provider = providers[providerId]
  const models = provider?.models && typeof provider.models === "object" ? (provider.models as Record<string, Record<string, unknown>>) : {}
  const modelIds = Object.keys(models)
  if (modelIds.length === 0) {
    api.ui.toast({ message: `Provider '${providerId}' has no models to configure.`, variant: "warning" })
    return
  }
  let modelId = presetModelId && modelIds.includes(presetModelId) ? presetModelId : undefined
  if (!modelId) {
    const picked = await showSelect<string>(
      api,
      `Model settings — ${providerId}`,
      modelIds.map((mid) => {
        const model = models[mid] ?? {}
        const limit = (typeof model.limit === "object" && model.limit !== null ? model.limit : {}) as Record<string, unknown>
        const bits: string[] = []
        if (typeof limit.input === "number") bits.push(`${limit.input} in`)
        else if (typeof limit.context === "number") bits.push(`${limit.context} ctx`)
        if (typeof limit.output === "number") bits.push(`${limit.output} out`)
        return {
          title: mid,
          value: mid,
          description: [typeof model.name === "string" && model.name !== mid ? model.name : "", ...bits].filter(Boolean).join(" · ") || "Model",
        }
      }),
    )
    if (!picked) return
    modelId = picked
  }
  const model = models[modelId] ?? {}
  const limit = (typeof model.limit === "object" && model.limit !== null ? model.limit : {}) as Record<string, unknown>
  const inputCurrent = typeof limit.input === "number" ? limit.input : typeof limit.context === "number" ? limit.context : undefined
  const outputCurrent = typeof limit.output === "number" ? limit.output : undefined

  const field = await showSelect<"input" | "output">(api, `Model settings — ${providerId}/${modelId}`, [
    {
      title: `Max input: ${inputCurrent ?? "default"}`,
      value: "input",
      description: "Change max input tokens",
    },
    {
      title: `Max output: ${outputCurrent ?? "default"}`,
      value: "output",
      description: "Change max output tokens",
    },
  ])
  if (!field) return
  const current = field === "input" ? inputCurrent : outputCurrent
  const label = field === "input" ? "Max input" : "Max output"
  const raw = await showPrompt(
    api,
    `${label} — ${providerId}/${modelId} (0 for default)`,
    "e.g. 128000 or 128k",
    current !== undefined ? String(current) : "",
  )
  if (raw === null) return
  const value = parseLimit(raw)
  if (value === null) {
    api.ui.toast({ message: "Invalid limit. Enter a whole number (e.g. 128000 or 128k), or 0 for the default.", variant: "error" })
    return
  }
  try {
    const saved = await updateModelLimitInLocalConfig(providerId, modelId, { [field]: value })
    api.ui.toast({
      message: `${label} for '${providerId}/${modelId}' ${value === 0 ? "reset to default" : `set to ${value}`} in ${saved.path}. Run /reload-models or restart to apply.`,
      variant: "success",
    })
  } catch (error) {
    api.ui.toast({
      message: `Model limit not saved: ${error instanceof Error ? error.message : String(error)}`,
      variant: "error",
    })
  }
}

async function toggleAutoRefreshFlow(api: TuiPluginApi, providerId: string): Promise<void> {
  const providers = await loadProviders(api)
  const provider = providers[providerId]
  if (!provider) {
    api.ui.toast({ message: `Provider '${providerId}' was not found.`, variant: "warning" })
    return
  }
  const enabled = provider.autoRefresh !== true
  try {
    const saved = await setProviderAutoRefreshInLocalConfig(providerId, enabled)
    api.ui.toast({
      message: `Auto refresh (5h) ${enabled ? "enabled" : "disabled"} for '${providerId}' in ${saved.path}.`,
      variant: "success",
    })
  } catch (error) {
    api.ui.toast({
      message: `Auto refresh not changed: ${error instanceof Error ? error.message : String(error)}`,
      variant: "error",
    })
  }
}

async function providerMenu(api: TuiPluginApi, startProviderId: string): Promise<void> {
  let providerId = startProviderId
  for (;;) {
    const providers = await loadProviders(api)
    const provider = providers[providerId]
    if (!provider) return
    const models = provider.models && typeof provider.models === "object" ? (provider.models as Record<string, Record<string, unknown>>) : {}
    const modelIds = Object.keys(models)
    const options: Array<{ title: string; value: string; description?: string }> = [
      { title: "Edit provider (ID, name, base URL)…", value: "edit", description: "Rename keeps models and config API key" },
      { title: "Add model IDs…", value: "add-model", description: "Add model IDs with models.dev metadata" },
      { title: "Delete model…", value: "delete-model", description: "Remove one model from this provider in the global config" },
      { title: "Reload models", value: "reload", description: "Re-discover models from this provider" },
      { title: `Auto refresh (5h): ${provider.autoRefresh === true ? "ON" : "OFF"}`, value: "auto", description: "Refresh models every 5 hours" },
      { title: "Delete provider…", value: "delete", description: "Remove this provider from the global config" },
      { title: "← Back", value: "back" },
      ...modelIds.map((mid) => {
        const model = models[mid] ?? {}
        const limit = (typeof model.limit === "object" && model.limit !== null ? model.limit : {}) as Record<string, unknown>
        const bits: string[] = []
        if (typeof limit.input === "number") bits.push(`${limit.input} in`)
        else if (typeof limit.context === "number") bits.push(`${limit.context} ctx`)
        if (typeof limit.output === "number") bits.push(`${limit.output} out`)
        return {
          title: `${providerId}/${mid}`,
          value: `model:${mid}`,
          description: [typeof model.name === "string" && model.name !== mid ? model.name : "", ...bits].filter(Boolean).join(" · ") || "Model settings",
        }
      }),
    ]
    const picked = await showSelect<string>(
      api,
      `Providers+ — ${providerId}`,
      options,
    )
    if (picked === null || picked === "back") return
    if (picked === "edit") {
      const next = await editProviderFlow(api, providerId)
      if (next === null) continue
      providerId = next
      continue
    }
    if (picked === "add-model") {
      await addModelFlow(api, providerId)
      continue
    }
    if (picked === "delete-model") {
      await deleteModelFlow(api, providerId)
      continue
    }
    if (picked === "reload") {
      await reloadProviders(api, providerId)
      continue
    }
    if (picked === "auto") {
      await toggleAutoRefreshFlow(api, providerId)
      continue
    }
    if (picked === "delete") {
      await deleteProviderFlow(api, providerId)
      return
    }
    if (picked.startsWith("model:")) {
      await modelSettingsFlow(api, providerId, picked.slice(6))
      continue
    }
  }
}

async function providersMenu(api: TuiPluginApi): Promise<void> {
  for (;;) {
    const providers = await loadProviders(api)
    const entries = Object.entries(providers)
    const options: Array<{ title: string; value: string; description?: string }> = [
      { title: "+ Add provider…", value: "add", description: "OpenAI-compatible or Anthropic Messages endpoint" },
      { title: "Refresh all models", value: "refresh", description: "Re-discover models from every configured provider" },
      ...entries.map(([pid, p]) => {
        const count = p.models && typeof p.models === "object" ? Object.keys(p.models).length : 0
        const bits = [`${count} model${count === 1 ? "" : "s"}`]
        if (p.autoRefresh === true) bits.push("auto 5h")
        return {
          title: p.name && p.name !== pid ? `${pid} — ${p.name}` : pid,
          value: `provider:${pid}`,
          description: `${p.options?.baseURL ?? p.api ?? ""} · ${bits.join(" · ")}`,
        }
      }),
      { title: "Close", value: "close" },
    ]
    const picked = await showSelect<string>(api, "Providers+", options)
    if (picked === null || picked === "close") return
    if (picked === "add") {
      await addProviderFlow(api)
      continue
    }
    if (picked === "refresh") {
      await reloadProviders(api)
      continue
    }
    if (picked.startsWith("provider:")) {
      await providerMenu(api, picked.slice(9))
    }
  }
}

export const tui: TuiPlugin = async (api: TuiPluginApi) => {
  // Legacy v1 command API; the latest v1 hosts mark it optional but still provide it.
  api.command?.register(() => [
    {
      title: "Providers+ - providers & models",
      value: "providers",
      description: "Manage providers and models: add, edit, delete, reload, model limits, auto refresh",
      slash: {
        name: "providers",
      },
      onSelect: async () => {
        await providersMenu(api)
      },
    },
    {
      title: "Reload Models",
      value: "reload-models",
      description: "Re-discover models from all dynamic providers without restarting",
      slash: {
        name: "reload-models",
        aliases: ["refresh-models"],
      },
      onSelect: async () => {
        await reloadProviders(api)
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
        await addProviderFlow(api)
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
        await editProviderFlow(api)
      },
    },
    {
      title: "Delete Provider",
      value: "delete-provider",
      description: "Remove an existing provider from the global OpenCode config",
      slash: {
        name: "delete-provider",
      },
      onSelect: async () => {
        await deleteProviderFlow(api)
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
        await addModelFlow(api)
      },
    },
    {
      title: "Delete Model",
      value: "delete-model",
      description: "Remove one model from an existing provider in the global OpenCode config",
      slash: {
        name: "delete-model",
      },
      onSelect: async () => {
        await deleteModelFlow(api)
      },
    },
    {
      title: "Model Settings",
      value: "model-settings",
      description: "Change the max input or max output token limit of one model",
      slash: {
        name: "model-settings",
      },
      onSelect: async () => {
        await modelSettingsFlow(api)
      },
    },
  ])
}

export default { id, tui }
