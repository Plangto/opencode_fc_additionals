import { errorMessage, MODEL_TYPES, rpcApi, type Context, type ModelType, type ProvidersApi } from "./client.js"
import type { AddModelResult, AddProviderResult, ManageResult, ModelDetail, RefreshResult, SetSessionContextResult, UpdateProviderInput } from "./rpc.js"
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

  const apiStyle = await ctx.ui.dialog.select<"openai" | "anthropic">({
    title: "API Style - wire protocol the endpoint speaks",
    options: [
      { title: "OpenAI Compatible", value: "openai", description: "GET /v1/models, Bearer auth, chat/completions" },
      { title: "Anthropic Messages", value: "anthropic", description: "x-api-key auth, Anthropic Messages API (e.g. api.anthropic.com/v1)" },
    ],
  })
  if (apiStyle === undefined) return bail("Add provider cancelled.")

  ctx.ui.toast.show({ message: `Discovering models from ${providerID}...`, variant: "info" })
  let result: AddProviderResult
  try {
    const input = { providerID, baseURL, ...(apiKey ? { apiKey } : {}), ...(apiStyle !== "openai" ? { apiStyle } : {}) }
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
    return true
  } catch (error) {
    ctx.ui.toast.show({ title: "Request timeout failed", message: errorMessage(error), variant: "error" })
    return false
  }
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
  const autoCurrent = current.autoCompactAt !== undefined ? `${formatTokens(current.autoCompactAt)} tokens` : "off"
  const autoRaw = await ctx.ui.dialog.prompt({
    title: "Session auto-compact threshold",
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
  try {
    const auto = await client.setSessionAutoCompact({ sessionID: sid, tokens: autoCompactAt })
    if (auto.ok) {
      ctx.ui.toast.show({ message: auto.message, variant: "success", duration: 6000 })
      return true
    }
    ctx.ui.toast.show({ title: "Auto-compact not changed", message: auto.message, variant: "error", duration: 8000 })
    return false
  } catch (error) {
    ctx.ui.toast.show({ title: "Auto-compact not changed", message: errorMessage(error), variant: "error" })
    return false
  }
}
