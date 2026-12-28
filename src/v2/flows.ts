import { errorMessage, inferApiStyle, MODEL_TYPES, rpcApi, type Context, type ModelType, type ProvidersApi } from "./client.js"
import type { AddModelResult, AddProviderResult, ManageResult, ModelDetail, ProviderStatus, RefreshResult, SetSessionContextResult, UpdateProviderInput } from "./rpc.js"
import { SESSION_CONTEXT_MIN, formatTokens, parseTokenCount } from "./session-context.js"

/** User-facing wizard flows (prompts, selects, toasts). No filesystem or JSX here. */

const PROVIDER_ID = /^[a-zA-Z0-9_-]+$/
const DEFAULT_MANUAL_INPUT_TOKENS = 128_000
const DEFAULT_MANUAL_OUTPUT_TOKENS = 4_096

const MODEL_TYPE_OPTIONS: Record<ModelType, { readonly title: string; readonly description: string }> = {
  chat: { title: "Chat (default)", description: "Chat models for sessions; shown in model pickers and can call tools" },
  decision: { title: "Decision", description: "Classifier models for decision/classify requests; cannot chat or call tools" },
  image: { title: "Image", description: "Image models; not offered for chat sessions or tools" },
  video: { title: "Video", description: "Video models; not offered for chat sessions or tools" },
  realtime: { title: "Realtime", description: "Realtime models; not offered as chat sessions" },
  embedding: { title: "Embedding", description: "Embedding models; no chat or tools" },
  transcription: { title: "Transcription", description: "Speech-to-text transcription models" },
}

function api(ctx: Context): ProvidersApi {
  return rpcApi(ctx)
}

export async function runReload(ctx: Context): Promise<void> {
  ctx.ui.toast.show({ message: "Reloading models from dynamic providers...", variant: "info" })
  let result: RefreshResult
  try {
    result = await api(ctx).refresh({})
  } catch (error) {
    ctx.ui.toast.show({ title: "Reload failed", message: errorMessage(error), variant: "error" })
    return
  }
  if (result.cancelled) {
    ctx.ui.toast.show({ message: result.errors.join("\n"), variant: "warning" })
    return
  }
  if (!result.providerCount && !result.errors.length) {
    ctx.ui.toast.show({
      message: "No dynamic providers configured. Open Providers+ (/providers) to add one.",
      variant: "warning",
    })
    return
  }
  const failures = result.failures
  const lines = [
    failures === 0
      ? `Reloaded ${result.totalModels} model(s) from ${result.updatedProviderIds.length} provider(s).`
      : `Reloaded ${result.totalModels} model(s) with ${failures} failure(s).`,
    ...result.warnings,
    ...result.errors,
  ]
  ctx.ui.toast.show({
    message: lines.join("\n"),
    variant: failures > 0 ? "warning" : "success",
    duration: failures > 0 ? 8000 : 4000,
  })
}

export async function runAddProvider(ctx: Context): Promise<boolean> {
  const bail = (message: string): false => {
    ctx.ui.toast.show({ message, variant: "info" })
    return false
  }

  const rawID = await ctx.ui.dialog.prompt({
    title: "Provider ID",
    description: "Alphanumeric, hyphens or underscores",
    placeholder: "my-proxy",
  })
  if (rawID === undefined) return bail("Add provider cancelled.")
  const providerID = rawID.trim()
  if (!PROVIDER_ID.test(providerID)) {
    ctx.ui.toast.show({ message: "Invalid Provider ID. Use alphanumeric, hyphens, or underscores only.", variant: "error" })
    return false
  }

  const rawURL = await ctx.ui.dialog.prompt({
    title: "Base URL",
    description: "OpenAI-compatible endpoint, e.g. https://api.example.com/v1",
    placeholder: "https://api.example.com/v1",
  })
  if (rawURL === undefined) return bail("Add provider cancelled.")
  const baseURL = rawURL.trim()
  if (!/^https?:\/\//i.test(baseURL)) {
    ctx.ui.toast.show({ message: "Invalid Base URL. Please enter a full URL (including https://).", variant: "error" })
    return false
  }

  // OpenCode 2.0.21's dialog.prompt has no masking option: say so before the key is typed.
  const rawKey = await ctx.ui.dialog.prompt({
    title: "API Key (optional) - NOT masked, visible as you type",
    description:
      "Warning: this field shows the key in plain text on screen. Leave empty to skip and use /connect or an " +
      "environment variable instead. A key entered here is stored with OpenCode credentials on the server, never in config.",
    placeholder: "leave empty for none",
  })
  if (rawKey === undefined) return bail("Add provider cancelled.")
  const apiKey = rawKey.trim() || undefined

  // API style is inferred from the pasted URL; only non-default Anthropic is sent explicitly.
  const apiStyle = inferApiStyle(baseURL)

  ctx.ui.toast.show({ message: `Discovering models from ${providerID}...`, variant: "info" })
  let result: AddProviderResult
  try {
    const input = { providerID, baseURL, ...(apiKey ? { apiKey } : {}), ...(apiStyle === "anthropic" ? { apiStyle } : {}) }
    result = await api(ctx).addProvider(input)
    if (!result.ok && result.code === "duplicate") {
      const overwrite = await ctx.ui.dialog.confirm({
        title: "Provider exists",
        message: `A provider with ID '${providerID}' already exists. Update its base URL?`,
        label: { confirm: "Update", cancel: "Cancel" },
      })
      if (overwrite !== true) return bail("Add provider cancelled.")
      result = await api(ctx).addProvider({ ...input, overwrite: true })
    }
  } catch (error) {
    ctx.ui.toast.show({ title: "Add provider failed", message: errorMessage(error), variant: "error" })
    return false
  }

  if (!result.ok) {
    ctx.ui.toast.show({ title: "Add provider failed", message: result.message, variant: "error", duration: 8000 })
    return false
  }
  ctx.ui.toast.show({
    message: [result.message, ...result.warnings].join("\n"),
    variant: result.warnings.length ? "warning" : "success",
    duration: 6000,
  })
  return true
}

/**
 * Edits a provider's ID, display name and base URL. Without `providerID` the provider is
 * picked first; with it, the picker is skipped (Providers+ detail view). Returns the
 * provider's final ID when saved (or unchanged), or `undefined` when cancelled or failed.
 */
export async function runEditProvider(ctx: Context, providerID?: string): Promise<string | undefined> {
  const cancel = (message = "Edit provider cancelled."): undefined => {
    ctx.ui.toast.show({ message, variant: "info" })
    return undefined
  }
  const client = api(ctx)
  let providers: Awaited<ReturnType<typeof client.status>>
  try {
    providers = await client.status()
  } catch (error) {
    ctx.ui.toast.show({ title: "Edit provider failed", message: errorMessage(error), variant: "error" })
    return undefined
  }

  let selected = providerID
  if (selected === undefined) {
    if (providers.length === 0) {
      ctx.ui.toast.show({
        message: "No providers configured. Add a provider from Providers+ (/providers) first.",
        variant: "warning",
      })
      return undefined
    }
    selected = await ctx.ui.dialog.select<string>({
      title: "Edit provider - which provider?",
      options: providers.map((provider) => ({
        title: provider.name && provider.name !== provider.id ? `${provider.id} — ${provider.name}` : provider.id,
        value: provider.id,
        description: `${provider.baseURL} - ${provider.models} model(s)`,
      })),
    })
    if (selected === undefined) return cancel()
  }
  const current = providers.find((provider) => provider.id === selected)
  if (current === undefined) {
    ctx.ui.toast.show({
      title: "Edit provider failed",
      message: `Provider '${selected}' was not found in the current status.`,
      variant: "error",
    })
    return undefined
  }

  const rawID = await ctx.ui.dialog.prompt({
    title: `Edit provider — Provider ID (${current.id})`,
    description:
      "Alphanumeric, hyphens or underscores. Changing the ID renames providers.<id> in your global OpenCode config.",
    placeholder: current.id,
    value: current.id,
  })
  if (rawID === undefined) return cancel()
  const newProviderID = rawID.trim() || current.id
  if (!PROVIDER_ID.test(newProviderID)) {
    ctx.ui.toast.show({ message: "Invalid Provider ID. Use alphanumeric, hyphens, or underscores only.", variant: "error" })
    return undefined
  }

  const rawName = await ctx.ui.dialog.prompt({
    title: `Edit provider — Display name (${current.id})`,
    description: "Optional. Leave empty to use the ID.",
    placeholder: current.id,
    value: current.name ?? "",
  })
  if (rawName === undefined) return cancel()
  const name = rawName.trim()

  const rawURL = await ctx.ui.dialog.prompt({
    title: `Edit provider — Base URL (${current.id})`,
    description: "API endpoint shared by all projects.",
    placeholder: "https://api.example.com/v1",
    value: current.baseURL,
  })
  if (rawURL === undefined) return cancel()
  const baseURL = rawURL.trim()
  if (!/^https?:\/\//i.test(baseURL)) {
    ctx.ui.toast.show({ message: "Invalid Base URL. Please enter a full URL (including https://).", variant: "error" })
    return undefined
  }

  const input: UpdateProviderInput = { providerID: current.id }
  const changes: { newProviderID?: string; name?: string; baseURL?: string } = {}
  if (newProviderID !== current.id) changes.newProviderID = newProviderID
  if (name !== (current.name ?? "")) changes.name = name
  if (baseURL !== current.baseURL) changes.baseURL = baseURL
  if (Object.keys(changes).length === 0) {
    ctx.ui.toast.show({ message: "Provider not changed. Nothing to save.", variant: "info" })
    return current.id
  }

  ctx.ui.toast.show({ message: `Updating provider '${current.id}'...`, variant: "info" })
  let result: ManageResult
  try {
    result = await client.updateProvider({ ...input, ...changes })
  } catch (error) {
    ctx.ui.toast.show({ title: "Edit provider failed", message: errorMessage(error), variant: "error" })
    return undefined
  }
  if (!result.ok) {
    ctx.ui.toast.show({ title: "Edit provider failed", message: result.message, variant: "error", duration: 8000 })
    return undefined
  }
  ctx.ui.toast.show({ message: result.message, variant: "success", duration: 6000 })
  return result.providerID ?? newProviderID
}

/**
 * Adds model IDs to one provider. Without `providerID` the provider is picked first;
 * with it, the picker is skipped (Providers+ detail view).
 */
export async function runAddModel(ctx: Context, providerID?: string): Promise<boolean> {
  const bail = (message: string): false => {
    ctx.ui.toast.show({ message, variant: "info" })
    return false
  }
  const client = api(ctx)

  let selected = providerID
  if (selected === undefined) {
    let providers: Awaited<ReturnType<typeof client.status>>
    try {
      providers = await client.status()
    } catch (error) {
      ctx.ui.toast.show({ title: "Add model failed", message: errorMessage(error), variant: "error" })
      return false
    }
    const listed = providers.filter((provider) => provider.baseURL.length > 0)
    if (listed.length === 0) {
      ctx.ui.toast.show({ message: "No providers with a base URL configured. Add a provider from Providers+ (/providers) first.", variant: "warning" })
      return false
    }
    selected = await ctx.ui.dialog.select<string>({
      title: "Provider - add model IDs to which provider?",
      options: listed.map((provider) => ({
        title: provider.id,
        value: provider.id,
        description: `${provider.baseURL} - ${provider.models} discovered model(s)`,
        ...(provider.models > 0 ? { footer: provider.modelIDs.slice(0, 3).join(", ") } : {}),
      })),
    })
    if (selected === undefined) return bail("Add model cancelled.")
  }

  const rawIDs = await ctx.ui.dialog.prompt({
    title: "Model IDs",
    description: "One or more model IDs, separated by commas or spaces. Saved to config with models.dev metadata.",
    placeholder: "e.g. claude-sonnet-4-5, gpt-5.2",
  })
  if (rawIDs === undefined) return bail("Add model cancelled.")
  const modelIDs = rawIDs.split(/[\s,]+/).map((value) => value.trim()).filter((value) => value.length > 0)
  if (modelIDs.length === 0) return bail("Add model cancelled.")

  const type = await ctx.ui.dialog.select<ModelType>({
    title: "Model type - only chat models appear in session pickers",
    options: MODEL_TYPES.map((value) => ({ value, ...MODEL_TYPE_OPTIONS[value] })),
  })
  if (type === undefined) return bail("Add model cancelled.")

  const inputRaw = await ctx.ui.dialog.prompt({
    title: "Max input tokens (required)",
    description: `Maximum input tokens for these models. Default: ${DEFAULT_MANUAL_INPUT_TOKENS}.`,
    placeholder: String(DEFAULT_MANUAL_INPUT_TOKENS),
    value: String(DEFAULT_MANUAL_INPUT_TOKENS),
  })
  if (inputRaw === undefined) return bail("Add model cancelled.")
  const parsedInput = inputRaw.trim() === "" ? DEFAULT_MANUAL_INPUT_TOKENS : parseTokenCount(inputRaw)
  if (parsedInput === null || parsedInput === undefined || parsedInput < 1) {
    ctx.ui.toast.show({ message: "Invalid max input tokens. Enter a whole number (e.g. 128000 or 128k).", variant: "error" })
    return false
  }

  const outputRaw = await ctx.ui.dialog.prompt({
    title: "Max output tokens (required)",
    description: `Maximum output tokens for these models. Default: ${DEFAULT_MANUAL_OUTPUT_TOKENS}.`,
    placeholder: String(DEFAULT_MANUAL_OUTPUT_TOKENS),
    value: String(DEFAULT_MANUAL_OUTPUT_TOKENS),
  })
  if (outputRaw === undefined) return bail("Add model cancelled.")
  const parsedOutput = outputRaw.trim() === "" ? DEFAULT_MANUAL_OUTPUT_TOKENS : parseTokenCount(outputRaw)
  if (parsedOutput === null || parsedOutput === undefined || parsedOutput < 1) {
    ctx.ui.toast.show({ message: "Invalid max output tokens. Enter a whole number (e.g. 8192 or 8k).", variant: "error" })
    return false
  }
  const limit = { input: parsedInput, output: parsedOutput }

  ctx.ui.toast.show({ message: `Adding ${modelIDs.length} model(s) to ${selected}...`, variant: "info" })
  let result: AddModelResult
  try {
    result = await client.addModel({
      providerID: selected,
      modelIDs,
      type,
      ...(Object.keys(limit).length > 0 ? { limit } : {}),
    })
  } catch (error) {
    ctx.ui.toast.show({ title: "Add model failed", message: errorMessage(error), variant: "error" })
    return false
  }

  if (!result.ok) {
    ctx.ui.toast.show({ title: "Add model failed", message: result.message, variant: "error", duration: 8000 })
    return false
  }
  const route = ctx.ui.router?.current?.()
  const sessionID = route?.type === "session" ? route.sessionID : undefined
  ctx.ui.toast.show({ message: result.message, variant: result.discoveryKept ? "success" : "warning", duration: 8000 })
  return true
}

/** Asks for the thinking level of each newly added model for the current chat only. */
async function askAddedModelThinking(
  ctx: Context,
  client: ProvidersApi,
  providerID: string,
  added: readonly string[],
  sessionID?: string,
): Promise<void> {
  if (added.length === 0) return
  let providers: Awaited<ReturnType<ProvidersApi["status"]>>
  try {
    providers = await client.status()
  } catch {
    return
  }
  const provider = providers.find((entry) => entry.id === providerID)
  if (!provider) return
  let informed = false
  for (const modelID of added) {
    const detail = (provider.modelDetails ?? []).find((entry): entry is ModelDetail => entry.id === modelID)
    const support = detail?.thinking
    if (!support) continue
    if (!sessionID) {
      if (!informed) {
        ctx.ui.toast.show({
          title: "Thinking per chat",
          message: "Models added. Open a chat to choose its thinking level; each chat keeps its own choice.",
          variant: "info",
          duration: 6000,
        })
        informed = true
      }
      continue
    }
    const options: Array<{ readonly title: string; readonly value: string; readonly description: string }> = []
    const canDisable = support.toggle || support.efforts.includes("none") || support.efforts.length === 0
    if (canDisable) options.push({ title: "Session thinking: off", value: "off", description: "This chat disables reasoning for this model" })
    const levels = support.efforts.filter((effort) => effort !== "none")
    for (const effort of levels) {
      options.push({ title: `Session thinking: ${effort}`, value: `on:${effort}`, description: `This chat uses reasoning effort ${effort}` })
    }
    if (levels.length === 0 && support.toggle) options.push({ title: "Session thinking: on", value: "on", description: "This chat enables reasoning for this model" })
    if (options.length === 0) continue
    const pick = await ctx.ui.dialog.select<string>({
      title: `Session thinking - ${providerID}/${modelID}`,
      options,
    })
    if (pick === undefined) continue
    try {
      const res = await client.setSessionThinking({
        sessionID,
        providerID,
        modelID,
        enabled: pick !== "off",
        ...(pick.startsWith("on:") ? { effort: pick.slice(3) } : {}),
      })
      if (!res.ok) ctx.ui.toast.show({ title: "Session thinking not saved", message: res.message, variant: "warning", duration: 6000 })
    } catch (error) {
      ctx.ui.toast.show({ title: "Session thinking not saved", message: errorMessage(error), variant: "warning", duration: 6000 })
    }
  }
}

/**
 * Deletes a provider from the global config. Without `providerID` the provider is picked first.
 * Returns true when the provider was deleted.
 */
export async function runRemoveProvider(ctx: Context, providerID?: string): Promise<boolean> {
  const client = api(ctx)
  let selected = providerID
  if (selected === undefined) {
    let providers: Awaited<ReturnType<typeof client.status>>
    try {
      providers = await client.status()
    } catch (error) {
      ctx.ui.toast.show({ title: "Delete provider failed", message: errorMessage(error), variant: "error" })
      return false
    }
    if (providers.length === 0) {
      ctx.ui.toast.show({ message: "No providers configured.", variant: "warning" })
      return false
    }
    selected = await ctx.ui.dialog.select<string>({
      title: "Delete provider - which provider?",
      options: providers.map((provider) => ({
        title: provider.name && provider.name !== provider.id ? `${provider.id} — ${provider.name}` : provider.id,
        value: provider.id,
        description: `${provider.baseURL} - ${provider.models} model(s)`,
      })),
    })
    if (selected === undefined) {
      ctx.ui.toast.show({ message: "Delete provider cancelled.", variant: "info" })
      return false
    }
  }
  const confirmed = await ctx.ui.dialog.confirm({
    title: `Delete provider — ${selected}`,
    message: `Remove '${selected}' from your global OpenCode config? This cannot be undone.`,
    label: { confirm: "Delete provider", cancel: "Cancel" },
  })
  if (confirmed !== true) {
    ctx.ui.toast.show({ message: "Delete provider cancelled.", variant: "info" })
    return false
  }
  ctx.ui.toast.show({ message: `Deleting provider '${selected}'...`, variant: "info" })
  try {
    const result = await client.removeProvider({ providerID: selected })
    if (!result.ok) {
      ctx.ui.toast.show({ title: "Delete provider failed", message: result.message, variant: "error", duration: 8000 })
      return false
    }
    ctx.ui.toast.show({ message: result.message, variant: "success", duration: 6000 })
    return true
  } catch (error) {
    ctx.ui.toast.show({ title: "Delete provider failed", message: errorMessage(error), variant: "error" })
    return false
  }
}

/**
 * Deletes a model from one provider: custom config-defined models are removed from the global
 * config, while discovered models are hidden from the current inventory until a later refresh
 * rediscovers them. Without providerID / modelID they are picked first. Returns true when the
 * model was deleted.
 */
export async function runRemoveModel(ctx: Context, providerID?: string, modelID?: string): Promise<boolean> {
  const client = api(ctx)
  let providers: readonly ProviderStatus[]
  try {
    providers = await client.status()
  } catch (error) {
    ctx.ui.toast.show({ title: "Delete model failed", message: errorMessage(error), variant: "error" })
    return false
  }
  const modelsOf = (provider: ProviderStatus | undefined): readonly ModelDetail[] => {
    if (provider === undefined) return []
    if (provider.modelDetails !== undefined && provider.modelDetails.length > 0) return provider.modelDetails
    return provider.modelIDs.map((id) => ({ id, name: id }))
  }
  const describe = (detail: ModelDetail): string => {
    const bits: string[] = []
    if (detail.name.length > 0 && detail.name !== detail.id) bits.push(detail.name)
    if (detail.type !== undefined && detail.type.length > 0) bits.push(detail.type)
    const inputTokens = detail.inputLimit ?? detail.context
    if (inputTokens !== undefined) bits.push(`${inputTokens} in`)
    if (detail.output !== undefined) bits.push(`${detail.output} out`)
    const kind = detail.source === "custom" ? "Custom model" : detail.source === "discovered" ? "Discovered model" : "Model"
    return bits.join(" - ") || kind
  }

  let selected = providerID
  if (selected === undefined) {
    const eligible = providers.filter((provider) => modelsOf(provider).length > 0)
    if (eligible.length === 0) {
      ctx.ui.toast.show({ message: "No models available to delete.", variant: "warning" })
      return false
    }
    selected = await ctx.ui.dialog.select<string>({
      title: "Delete model - which provider?",
      options: eligible.map((provider) => ({
        title: provider.name && provider.name !== provider.id ? `${provider.id} - ${provider.name}` : provider.id,
        value: provider.id,
        description: `${provider.baseURL} - ${modelsOf(provider).length} model(s)`,
      })),
    })
    if (selected === undefined) {
      ctx.ui.toast.show({ message: "Delete model cancelled.", variant: "info" })
      return false
    }
  }
  const provider = providers.find((entry) => entry.id === selected)
  const models = modelsOf(provider)
  if (models.length === 0) {
    ctx.ui.toast.show({
      message: `No models available for '${selected}'.`,
      variant: "warning",
    })
    return false
  }
  let chosenModel = modelID !== undefined && models.some((detail) => detail.id === modelID) ? modelID : undefined
  if (chosenModel === undefined) {
    if (modelID !== undefined) {
      ctx.ui.toast.show({ message: `Model '${modelID}' is not available for '${selected}'.`, variant: "warning" })
      return false
    }
    chosenModel = await ctx.ui.dialog.select<string>({
      title: `Delete model - ${selected}`,
      options: models.map((detail) => ({ title: detail.id, value: detail.id, description: describe(detail) })),
    })
    if (chosenModel === undefined) {
      ctx.ui.toast.show({ message: "Delete model cancelled.", variant: "info" })
      return false
    }
  }
  const chosenDetail = models.find((detail) => detail.id === chosenModel)
  const custom = chosenDetail?.source === "custom"
  const confirmed = await ctx.ui.dialog.confirm({
    title: `Delete model - ${selected}/${chosenModel}`,
    message: custom
      ? `Remove custom model '${chosenModel}' from provider '${selected}' in your global OpenCode config? This cannot be undone.`
      : `Remove model '${chosenModel}' from provider '${selected}'? It stays hidden until a future refresh rediscovers it.`,
    label: { confirm: "Delete model", cancel: "Cancel" },
  })
  if (confirmed !== true) {
    ctx.ui.toast.show({ message: "Delete model cancelled.", variant: "info" })
    return false
  }
  ctx.ui.toast.show({ message: `Deleting model '${chosenModel}' from '${selected}'...`, variant: "info" })
  try {
    const result = await client.removeModel({ providerID: selected, modelID: chosenModel })
    if (!result.ok) {
      ctx.ui.toast.show({ title: "Delete model failed", message: result.message, variant: "error", duration: 8000 })
      return false
    }
    ctx.ui.toast.show({ message: result.message, variant: "success", duration: 6000 })
    return true
  } catch (error) {
    ctx.ui.toast.show({ title: "Delete model failed", message: errorMessage(error), variant: "error", duration: 8000 })
    return false
  }
}

/** Model Settings: changes the max input / max output token limit of one model. */
export async function runModelSettings(
  ctx: Context,
  providerID: string,
  modelID: string,
  detail?: ModelDetail,
): Promise<boolean> {
  const client = api(ctx)
  let model = detail
  if (model === undefined) {
    try {
      const providers = await client.status()
      model = providers.find((provider) => provider.id === providerID)?.modelDetails?.find((entry) => entry.id === modelID)
    } catch (error) {
      ctx.ui.toast.show({ title: "Model settings failed", message: errorMessage(error), variant: "error" })
      return false
    }
  }
  if (model === undefined) {
    ctx.ui.toast.show({ title: "Model settings failed", message: `Model '${providerID}/${modelID}' was not found.`, variant: "error" })
    return false
  }
  const field = await ctx.ui.dialog.select<"input" | "output">({
    title: `Model settings — ${providerID}/${modelID} (thinking is set in the model picker)`,
    options: [
      { value: "input", title: `Max input: ${model.inputLimit ?? model.context ?? "default"}`, description: "Change max input tokens" },
      { value: "output", title: `Max output: ${model.output ?? "default"}`, description: "Change max output tokens" },
    ],
  })
  if (field === undefined) {
    ctx.ui.toast.show({ message: "Model settings unchanged.", variant: "info" })
    return false
  }
  const current = field === "input" ? (model.inputLimit ?? model.context) : model.output
  const label = field === "input" ? "Max input" : "Max output"
  const raw = await ctx.ui.dialog.prompt({
    title: `${label} — ${providerID}/${modelID}`,
    description: "Enter a token limit (e.g. 128000 or 128k). Enter 0 for the default.",
    placeholder: "default",
    ...(current !== undefined ? { value: String(current) } : {}),
  })
  if (raw === undefined) {
    ctx.ui.toast.show({ message: "Model settings unchanged.", variant: "info" })
    return false
  }
  const trimmed = raw.trim()
  const value = trimmed === "" || trimmed === "0" ? 0 : parseTokenCount(trimmed)
  if (value === null || value === undefined || value < 0) {
    ctx.ui.toast.show({ message: "Invalid limit. Enter a whole number (e.g. 128000 or 128k), or 0 for the default.", variant: "error" })
    return false
  }
  try {
    const result = await client.setModelLimit({ providerID, modelID, [field]: value })
    if (!result.ok) {
      ctx.ui.toast.show({ title: "Setting not saved", message: result.message, variant: "error", duration: 8000 })
      return false
    }
    ctx.ui.toast.show({
      message: result.message,
      variant: result.persisted ? "success" : "warning",
      duration: result.persisted ? 4000 : 8000,
    })
    return true
  } catch (error) {
    ctx.ui.toast.show({ title: "Setting not saved", message: errorMessage(error), variant: "error" })
    return false
  }
}

/** Accounts menu: add, switch and remove stored accounts for one provider. */
export async function runAccounts(ctx: Context, providerID: string): Promise<boolean> {
  const client = api(ctx)
  let changed = false
  for (;;) {
    let providers: Awaited<ReturnType<ProvidersApi["status"]>>
    try {
      providers = await client.status()
    } catch (error) {
      ctx.ui.toast.show({ title: "Accounts failed", message: errorMessage(error), variant: "error" })
      return changed
    }
    const provider = providers.find((entry) => entry.id === providerID)
    if (provider === undefined) {
      ctx.ui.toast.show({ message: `Provider '${providerID}' was not found.`, variant: "warning" })
      return changed
    }
    const accounts = provider.accounts ?? []
    const stored = accounts.filter((account) => account.method !== "env")
    const editable = accounts.filter((account) => account.method === "key")
    const options: Array<{ readonly title: string; readonly value: string; readonly description: string }> = [
      { title: "+ Add account…", value: "add", description: "Store a named API key in OpenCode credentials" },
    ]
    for (const account of accounts) {
      if (account.method === "env") {
        options.push({ title: `Environment: ${account.label.replace(/^Environment:\s*/, "")}${account.active ? " ✓" : ""}`, value: "noop", description: "Set by environment variables" })
      } else if (account.active) {
        options.push({ title: `Active: ${account.label}`, value: "noop", description: "Current account" })
      } else {
        options.push({ title: `Switch to: ${account.label}`, value: `use:${account.id}`, description: "Make this the active account" })
      }
    }
    if (editable.length > 0) {
      options.push({ title: "Edit account…", value: "edit", description: "Change an account name or API key" })
    }
    if (stored.length > 0) {
      options.push({ title: "Remove account…", value: "remove", description: "Delete a stored account" })
    }
    options.push({ title: "Done", value: "done", description: "Close the accounts menu" })
    const pick = await ctx.ui.dialog.select<string>({
      title: `Accounts — ${providerID} (${accounts.length > 0 ? `${accounts.length} account(s)` : "no accounts yet"})`,
      options,
    })
    if (pick === undefined || pick === "done") return changed
    if (pick === "add") {
      const labelRaw = await ctx.ui.dialog.prompt({
        title: `Add account — ${providerID}`,
        description: "Enter a name for this account.",
        placeholder: "Personal",
      })
      if (labelRaw === undefined) continue
      const label = labelRaw.trim()
      if (!label) {
        ctx.ui.toast.show({ message: "Account name is required.", variant: "warning" })
        continue
      }
      const keyRaw = await ctx.ui.dialog.prompt({
        title: `Add account — API key (${label}) - NOT masked, visible as you type`,
        description:
          "Warning: this field shows the key in plain text on screen. The key is stored with OpenCode credentials on the server, never in config.",
        placeholder: "sk-...",
      })
      if (keyRaw === undefined) continue
      const apiKey = keyRaw.trim()
      if (!apiKey) {
        ctx.ui.toast.show({ message: "API key is required.", variant: "warning" })
        continue
      }
      try {
        const result = await client.addAccount({ providerID, label, apiKey })
        if (!result.ok) {
          ctx.ui.toast.show({ title: "Account not added", message: result.message, variant: "error", duration: 8000 })
          continue
        }
        changed = true
        ctx.ui.toast.show({ message: result.message, variant: "success", duration: 5000 })
      } catch (error) {
        ctx.ui.toast.show({ title: "Account not added", message: errorMessage(error), variant: "error" })
      }
      continue
    }
    if (pick.startsWith("use:")) {
      const accountID = pick.slice(4)
      try {
        const result = await client.switchAccount({ providerID, accountID })
        if (!result.ok) {
          ctx.ui.toast.show({ title: "Account not switched", message: result.message, variant: "error", duration: 8000 })
          continue
        }
        changed = true
        ctx.ui.toast.show({ message: result.message, variant: "success", duration: 5000 })
      } catch (error) {
        ctx.ui.toast.show({ title: "Account not switched", message: errorMessage(error), variant: "error" })
      }
      continue
    }
    if (pick === "edit") {
      if (editable.length === 0) continue
      const accountID = await ctx.ui.dialog.select<string>({
        title: `Edit account — ${providerID}`,
        options: editable.map((account) => ({
          title: `${account.label}${account.active ? " (active)" : ""}`,
          value: account.id,
          description: "Change name or API key",
        })),
      })
      if (accountID === undefined) continue
      const account = editable.find((entry) => entry.id === accountID)
      if (account === undefined) continue
      const labelRaw = await ctx.ui.dialog.prompt({
        title: `Edit account — Name (${account.label})`,
        description: "Enter a new name for this account.",
        placeholder: account.label,
        value: account.label,
      })
      if (labelRaw === undefined) continue
      const label = labelRaw.trim()
      if (!label) {
        ctx.ui.toast.show({ message: "Account name is required.", variant: "warning" })
        continue
      }
      const keyRaw = await ctx.ui.dialog.prompt({
        title: `Edit account — New API key (${label}) - NOT masked, visible as you type`,
        description:
          "Leave empty to keep the current key. Warning: this field shows a new key in plain text on screen. The key is stored with OpenCode credentials on the server, never in config.",
        placeholder: "leave empty to keep current key",
      })
      if (keyRaw === undefined) continue
      const apiKey = keyRaw.trim()
      if (label === account.label && !apiKey) {
        ctx.ui.toast.show({ message: "Account not changed. Nothing to save.", variant: "info" })
        continue
      }
      try {
        const result = await client.editAccount({
          providerID,
          accountID,
          label,
          ...(apiKey ? { apiKey } : {}),
        })
        if (!result.ok) {
          ctx.ui.toast.show({ title: "Account not updated", message: result.message, variant: "error", duration: 8000 })
          continue
        }
        changed = true
        ctx.ui.toast.show({ message: result.message, variant: "success", duration: 5000 })
      } catch (error) {
        ctx.ui.toast.show({ title: "Account not updated", message: errorMessage(error), variant: "error" })
      }
      continue
    }
    if (pick === "remove") {
      if (stored.length === 0) continue
      const accountID = await ctx.ui.dialog.select<string>({
        title: `Remove account — ${providerID}`,
        options: stored.map((account) => ({
          title: `${account.label}${account.active ? " (active)" : ""}`,
          value: account.id,
          description: account.active ? "Active account; OpenCode switches to another account" : "Stored credential",
        })),
      })
      if (accountID === undefined) continue
      const account = stored.find((entry) => entry.id === accountID)
      const confirmed = await ctx.ui.dialog.confirm({
        title: `Remove account — ${providerID}`,
        message: `Remove account '${account?.label ?? accountID}'?`,
        label: { confirm: "Remove account", cancel: "Cancel" },
      })
      if (confirmed !== true) continue
      try {
        const result = await client.removeAccount({ providerID, accountID })
        if (!result.ok) {
          ctx.ui.toast.show({ title: "Account not removed", message: result.message, variant: "error", duration: 8000 })
          continue
        }
        changed = true
        ctx.ui.toast.show({ message: result.message, variant: "success", duration: 5000 })
      } catch (error) {
        ctx.ui.toast.show({ title: "Account not removed", message: errorMessage(error), variant: "error" })
      }
    }
  }
}

/** Settings+ flow: shared plugin settings outside Providers+ (currently the provider request timeout). */
export async function runSettingsPlus(ctx: Context): Promise<boolean> {
  const client = api(ctx)
  let current = 180
  try {
    current = (await client.getSettings()).requestTimeoutSeconds
  } catch (error) {
    ctx.ui.toast.show({ title: "Settings+ failed", message: errorMessage(error), variant: "error" })
    return false
  }
  const raw = await ctx.ui.dialog.prompt({
    title: "Provider request timeout (seconds)",
    description: `Whole-request timeout for managed providers (OpenCode settings.timeout). Default: 180 seconds. Current: ${current}s. Providers with their own settings.timeout keep it. Range: 5-86400.`,
    placeholder: "180",
    value: String(current),
  })
  if (raw === undefined) {
    ctx.ui.toast.show({ message: "Settings unchanged.", variant: "info" })
    return false
  }
  const trimmed = raw.trim()
  const seconds = trimmed === "" ? 180 : Number(trimmed)
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 86400) {
    ctx.ui.toast.show({ message: "Enter a whole number of seconds between 5 and 86400.", variant: "error", duration: 6000 })
    return false
  }
  try {
    const result = await client.setRequestTimeout({ seconds })
    if (!result.ok) {
      ctx.ui.toast.show({ title: "Request timeout not saved", message: result.message, variant: "error", duration: 8000 })
      return false
    }
    ctx.ui.toast.show({
      message: result.message,
      variant: result.persisted ? "success" : "warning",
      duration: result.persisted ? 4000 : 8000,
    })
  } catch (error) {
    ctx.ui.toast.show({ title: "Request timeout failed", message: errorMessage(error), variant: "error" })
    return false
  }
  return true
}

/** Sets, changes or turns off the auto-compact token threshold of the current session. */
export async function runSessionContext(ctx: Context, sessionID?: string): Promise<boolean> {
  const route = ctx.ui.router?.current?.()
  const sid = sessionID ?? (route?.type === "session" ? route.sessionID : undefined)
  if (!sid) {
    ctx.ui.toast.show({ message: "Open a session first, then set its auto-compact threshold.", variant: "warning", duration: 6000 })
    return false
  }
  const client = api(ctx)
  let current: Awaited<ReturnType<ProvidersApi["getSessionContext"]>>
  try {
    current = await client.getSessionContext({ sessionID: sid })
  } catch (error) {
    ctx.ui.toast.show({ title: "Auto-compact not changed", message: errorMessage(error), variant: "error" })
    return false
  }
  const autoCurrent =
    current.autoCompactAt !== undefined
      ? `${formatTokens(current.autoCompactAt)} tokens${current.autoCompactQueue === true ? " (queued)" : ""}`
      : "off"
  const autoRaw = await ctx.ui.dialog.prompt({
    title: "Current session auto-compact threshold",
    description: `Current: ${autoCurrent}. Leave empty to turn off.`,
    placeholder: "e.g. 100000 or 180k",
    ...(current.autoCompactAt !== undefined ? { value: String(current.autoCompactAt) } : {}),
  })
  if (autoRaw === undefined) {
    ctx.ui.toast.show({ message: "Session settings unchanged.", variant: "info" })
    return false
  }
  const autoTrimmed = autoRaw.trim()
  let autoCompactAt = 0
  if (autoTrimmed !== "" && autoTrimmed !== "0") {
    const parsed = parseTokenCount(autoTrimmed)
    if (parsed === null || parsed === undefined || parsed < SESSION_CONTEXT_MIN) {
      ctx.ui.toast.show({
        message: `Invalid auto-compact threshold. Enter a whole number of at least ${SESSION_CONTEXT_MIN} tokens (e.g. 100000 or 100k), or 0 to turn it off.`,
        variant: "error",
        duration: 6000,
      })
      return false
    }
    autoCompactAt = parsed
  }
  let queue = false
  if (autoCompactAt > 0) {
    const queuePick = await ctx.ui.dialog.select<"direct" | "queue">({
      title: "Current session auto-compact delivery",
      options: [
        { title: "Send without queue", value: "direct", description: "Compact right away when the threshold is reached (default)" },
        { title: "Queue", value: "queue", description: "Queue compaction behind the current turn" },
      ],
    })
    if (queuePick === undefined) {
      ctx.ui.toast.show({ message: "Session settings unchanged.", variant: "info" })
      return false
    }
    queue = queuePick === "queue"
  }
  const subagentCurrent =
    current.subagentAutoCompactAt !== undefined
      ? `${formatTokens(current.subagentAutoCompactAt)} tokens${current.subagentAutoCompactQueue === true ? " (queued)" : ""}`
      : "off"
  const subagentRaw = await ctx.ui.dialog.prompt({
    title: "Subagents auto-compact threshold",
    description: `Applies only to subagents of this session. Current: ${subagentCurrent}. Leave empty to turn off.`,
    placeholder: "e.g. 100000 or 180k",
    ...(current.subagentAutoCompactAt !== undefined ? { value: String(current.subagentAutoCompactAt) } : {}),
  })
  if (subagentRaw === undefined) {
    ctx.ui.toast.show({ message: "Session settings unchanged.", variant: "info" })
    return false
  }
  const subagentTrimmed = subagentRaw.trim()
  let subagentTokens = 0
  if (subagentTrimmed !== "" && subagentTrimmed !== "0") {
    const parsed = parseTokenCount(subagentTrimmed)
    if (parsed === null || parsed === undefined || parsed < SESSION_CONTEXT_MIN) {
      ctx.ui.toast.show({
        message: `Invalid subagents auto-compact threshold. Enter a whole number of at least ${SESSION_CONTEXT_MIN} tokens (e.g. 100000 or 100k), or 0 to turn it off.`,
        variant: "error",
        duration: 6000,
      })
      return false
    }
    subagentTokens = parsed
  }
  let subagentQueue = false
  if (subagentTokens > 0) {
    const queuePick = await ctx.ui.dialog.select<"direct" | "queue">({
      title: "Subagents auto-compact delivery",
      options: [
        { title: "Send without queue", value: "direct", description: "Compact subagents right away (default)" },
        { title: "Queue", value: "queue", description: "Queue subagent compaction behind the active turn" },
      ],
    })
    if (queuePick === undefined) {
      ctx.ui.toast.show({ message: "Session settings unchanged.", variant: "info" })
      return false
    }
    subagentQueue = queuePick === "queue"
  }
  try {
    const auto = await client.setSessionAutoCompact({
      sessionID: sid,
      tokens: autoCompactAt,
      ...(autoCompactAt > 0 ? { queue } : {}),
      subagentTokens,
      ...(subagentTokens > 0 ? { subagentQueue } : {}),
    })
    if (auto.ok) {
      ctx.ui.toast.show({ message: auto.message, variant: "success", duration: 6000 })
      return true
    }
    ctx.ui.toast.show({ title: "Auto-compact not changed", message: auto.message, variant: "error", duration: 8000 })
    return false
  } catch (error) {
    ctx.ui.toast.show({ title: "Auto-compact not changed", message: errorMessage(error), variant: "error", duration: 8000 })
    return false
  }
}
