import { discoverAndEnrich, clearModelsDevCache, inferApiStyle, type DisplayStyle } from "./discovery.js"
import { isValidUrl, sanitizeErrorMessage } from "./security.js"
import { getApiKey, type ProviderConfig } from "./types.js"

export const REFRESH_WORKERS = 3

/** Runs `worker` over `items` with at most `limit` tasks in flight; others wait in order. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const size = Math.max(1, Math.min(limit, items.length))
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        results[index] = await worker(items[index], index)
      }
    }),
  )
  return results
}

export interface ReloadResult {
  totalModels: number
  failures: number
  providerCount: number
  updatedProviderIds: string[]
  warnings: string[]
  errors: string[]
}

interface ProviderReloadOutcome {
  providerId: string
  models: Record<string, unknown> | null
  warning?: string
  error?: string
}

async function reloadOneProvider(
  providerId: string,
  providerConfig: ProviderConfig,
): Promise<ProviderReloadOutcome> {
  const baseURL = providerConfig.options!.baseURL!
  const apiKey = getApiKey(providerConfig, providerId)
  const displayStyle: DisplayStyle = providerConfig.displayStyle ?? "name"
  const style = providerConfig.apiStyle ?? inferApiStyle(baseURL)

  try {
    const models = await discoverAndEnrich(baseURL, apiKey, displayStyle, style)
    const count = Object.keys(models).length

    if (count > 0) {
      // Merge, never replace: manually added models (/add-model) survive every reload.
      const prefix = providerConfig.modelPrefix
      if (prefix) {
        for (const [modelId, model] of Object.entries(models)) {
          models[modelId] = { ...model, name: `${prefix}: ${model.name}` }
        }
      }
      providerConfig.models = { ...providerConfig.models, ...models }
      return { providerId, models: providerConfig.models as Record<string, unknown> }
    }

    if (providerConfig.models && Object.keys(providerConfig.models).length > 0) {
      return {
        providerId,
        models: null,
        warning: `${providerId} returned 0 models (keeping previous models). Check endpoint status.`,
      }
    }

    return { providerId, models: null }
  } catch (error) {
    return {
      providerId,
      models: null,
      error: `Failed to reload ${providerId}: ${sanitizeErrorMessage(error)}`,
    }
  }
}

export async function reloadAllProviders(
  providers: Record<string, ProviderConfig>,
): Promise<ReloadResult> {
  const dynamicProviders = Object.entries(providers).filter(
    ([, p]) => Boolean(p.options?.baseURL && isValidUrl(p.options.baseURL)),
  )

  const result: ReloadResult = {
    totalModels: 0,
    failures: 0,
    providerCount: dynamicProviders.length,
    updatedProviderIds: [],
    warnings: [],
    errors: [],
  }

  if (dynamicProviders.length === 0) return result

  clearModelsDevCache()

  const outcomes = await runWithConcurrency(dynamicProviders, REFRESH_WORKERS, async ([id, cfg]) => {
    try {
      return await reloadOneProvider(id, cfg)
    } catch (error) {
      return {
        providerId: id,
        models: null,
        error: `Unexpected error: ${sanitizeErrorMessage(error)}`,
      } satisfies ProviderReloadOutcome
    }
  })

  for (const outcome of outcomes) {
    const { providerId, models, warning, error } = outcome

    if (error) {
      result.failures++
      result.errors.push(error)
    } else if (warning) {
      result.warnings.push(warning)
    }

    if (models) {
      const providerConfig = providers[providerId]
      providerConfig.models = models
      result.updatedProviderIds.push(providerId)
      result.totalModels += Object.keys(models).length
    }
  }

  return result
}

export interface AddProviderParams {
  providerId: string
  baseURL: string
  apiKey?: string
  displayStyle?: DisplayStyle
  /** Wire protocol override; inferred from the pasted URL when omitted. */
  apiStyle?: "openai" | "anthropic"
  /** Prefix for discovered models' display names (disambiguates duplicate model IDs). */
  modelPrefix?: string
  overwrite?: boolean
}

export interface AddProviderResult {
  success: boolean
  modelCount: number
  message: string
  providerEntry?: ProviderConfig
}

export function validateProviderId(providerId: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(providerId)) {
    return "Invalid Provider ID. Use alphanumeric, hyphens, or underscores only."
  }
  return null
}

export function validateAddProviderParams(
  params: AddProviderParams,
  existingProviders: Record<string, ProviderConfig>,
): string | null {
  const idError = validateProviderId(params.providerId)
  if (idError) return idError
  if (!isValidUrl(params.baseURL)) {
    return "Invalid Base URL. Please enter a full URL (including https://)."
  }
  if (existingProviders[params.providerId] && !params.overwrite) {
    return `A provider with ID '${params.providerId}' already exists. Set overwrite to true to replace it.`
  }
  return null
}

export interface EditProviderParams {
  providerId: string
  newProviderId?: string
  /** Empty string removes the display name. */
  name?: string
  baseURL?: string
}

export function validateEditProviderParams(params: EditProviderParams): string | null {
  const idError = validateProviderId(params.providerId)
  if (idError) return idError
  const newProviderId = params.newProviderId?.trim()
  const renamed = newProviderId !== undefined && newProviderId.length > 0 && newProviderId !== params.providerId
  if (renamed) {
    const newError = validateProviderId(newProviderId)
    if (newError) return newError
  }
  if (params.baseURL !== undefined && !isValidUrl(params.baseURL.trim())) {
    return "Invalid Base URL. Please enter a full URL (including https://)."
  }
  if (params.name !== undefined && params.name.trim().length > 256) {
    return "Display name must be 256 characters or fewer."
  }
  if (!renamed && params.name === undefined && params.baseURL === undefined) {
    return "Nothing to update: provide a new provider ID, display name or base URL."
  }
  return null
}

export async function addProvider(
  params: AddProviderParams,
): Promise<AddProviderResult> {
  const displayStyle = params.displayStyle ?? "name"
  const baseURL = params.baseURL.trim().replace(/\/+$/, "")
  const apiStyle = params.apiStyle ?? inferApiStyle(baseURL)

  try {
    const models = await discoverAndEnrich(baseURL, params.apiKey, displayStyle, apiStyle)
    const modelCount = Object.keys(models).length

    if (modelCount === 0) {
      return {
        success: false,
        modelCount: 0,
        message: "No models found at the given endpoint. Provider not added.",
      }
    }

    if (params.modelPrefix) {
      for (const [modelId, model] of Object.entries(models)) {
        models[modelId] = { ...model, name: `${params.modelPrefix}: ${model.name}` }
      }
    }

    const providerEntry: ProviderConfig = {
      name: params.providerId,
      npm: apiStyle === "anthropic" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
      api: baseURL,
      options: { baseURL },
      dynamic: true,
      ...(params.overwrite ? {} : { autoRefresh: false }),
      displayStyle,
      ...(params.apiStyle || apiStyle === "anthropic" ? { apiStyle } : {}),
      ...(params.modelPrefix ? { modelPrefix: params.modelPrefix } : {}),
      models,
    }

    return {
      success: true,
      modelCount,
      message: `Provider '${params.providerId}' added with ${modelCount} model(s).`,
      providerEntry,
    }
  } catch (error) {
    return {
      success: false,
      modelCount: 0,
      message: `Failed to discover models: ${sanitizeErrorMessage(error)}`,
    }
  }
}

/** Validates manually specified model IDs (shared by the TUI /add-model flow). */
export function validateModelIds(rawIDs: string[]): { valid: string[]; invalid: string[] } {
  const valid: string[] = []
  const invalid: string[] = []
  for (const raw of rawIDs) {
    const trimmed = raw.trim()
    if (!trimmed || /[^a-zA-Z0-9/_\-:.]/.test(trimmed) || trimmed.includes("#")) invalid.push(trimmed || String(raw))
    else valid.push(trimmed)
  }
  return { valid: [...new Set(valid)], invalid: [...new Set(invalid)] }
}

export type StoreApiKeyFn = (providerId: string, apiKey: string) => Promise<boolean>

export async function persistProviderApiKey(
  providerEntry: ProviderConfig,
  providerId: string,
  apiKey: string | undefined,
  storeApiKey: StoreApiKeyFn,
): Promise<void> {
  if (!apiKey) return

  let storedInAuthStore = false
  try {
    storedInAuthStore = await storeApiKey(providerId, apiKey)
  } catch {
    // Auth store unavailable — fall back to config
  }
  if (!storedInAuthStore) {
    providerEntry.options!.apiKey = apiKey
  }
}
