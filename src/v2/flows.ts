import { errorMessage, MODEL_TYPES, rpcApi, type Context, type ModelType, type ProvidersApi } from "./client.js"
import type { AddModelResult, AddProviderResult, RefreshResult } from "./rpc.js"

/** User-facing wizard flows (prompts, selects, toasts). No filesystem or JSX here. */

const PROVIDER_ID = /^[a-zA-Z0-9_-]+$/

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

  ctx.ui.toast.show({ message: `Adding ${modelIDs.length} model(s) to ${selected}...`, variant: "info" })
  let result: AddModelResult
  try {
    result = await client.addModel({ providerID: selected, modelIDs, type })
  } catch (error) {
    ctx.ui.toast.show({ title: "Add model failed", message: errorMessage(error), variant: "error" })
    return false
  }

  if (!result.ok) {
    ctx.ui.toast.show({ title: "Add model failed", message: result.message, variant: "error", duration: 8000 })
    return false
  }
  ctx.ui.toast.show({ message: result.message, variant: result.discoveryKept ? "success" : "warning", duration: 8000 })
  return true
}
