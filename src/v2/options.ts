import type { ApiStyle, DisplayStyle } from "./discover.js"
import type { ModelLimitOverride, ThinkingPreference } from "./model.js"

/** Default whole-request timeout for managed providers (OpenCode `settings.timeout`). */
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 180
export const MIN_REQUEST_TIMEOUT_SECONDS = 5
export const MAX_REQUEST_TIMEOUT_SECONDS = 86_400

/** Per-model plugin-owned options, configured under `options.providers.<provider>.models.<modelID>`. */
export interface ModelOptions {
  /** Saved default thinking/effort choice for new chats with this provider/model. */
  readonly thinking?: ThinkingPreference
  /** Saved max context/input/output overrides for this provider/model. */
  readonly limit?: ModelLimitOverride
}

/** Per-provider plugin-owned options, configured under the plugin entry's `options.providers`. */
export interface ProviderOptions {
  /** `true` opts a provider in even if it has explicit models; `false` opts it out entirely. */
  readonly discover?: boolean
  readonly displayStyle?: DisplayStyle
  /** Wire protocol used for discovery (default: derived from the provider package, else `openai`). */
  readonly apiStyle?: ApiStyle
  /**
   * Prefix for injected model IDs, e.g. `"myproxy"` injects `myproxy-gpt-4o` while requests
   * still send the real upstream ID. Use it when two providers expose the same model IDs and
   * the duplicates do not all show up in the model picker.
   */
  readonly modelPrefix?: string
  /**
   * Per-provider auto refresh and startup discovery: default on when absent. Newly added
   * providers persist `false`; toggled from the provider settings in Providers+ / the GUI.
   * Stored under this plugin's `options.providers.<id>.autoRefresh`.
   */
  readonly autoRefresh?: boolean
  /** Per-model settings chosen in Providers+ (default thinking level for new chats, limits). */
  readonly models?: Readonly<Record<string, ModelOptions>>
}

export interface PluginOptions {
  readonly displayStyle: DisplayStyle
  readonly providers: Readonly<Record<string, ProviderOptions>>
  /** Whole-request timeout applied to managed providers when their config leaves `settings.timeout` unset. */
  readonly requestTimeoutSeconds: number
  /**
   * Extra origins (`scheme://host[:port]`) the agent `add-provider` tool may probe, in
   * addition to origins of already configured dynamic providers. User-owned approval;
   * new-provider adds by the tool are still credential-free.
   */
  readonly agentOrigins: readonly string[]
}

function displayStyle(value: unknown): DisplayStyle | undefined {
  return value === "slug" || value === "name" ? value : undefined
}

function apiStyle(value: unknown): ApiStyle | undefined {
  return value === "openai" || value === "anthropic" ? value : undefined
}

/** Model-ID prefix: short, safe for model references, and clearly separated. */
function modelPrefix(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return /^[a-zA-Z0-9_-]{1,32}$/.test(trimmed) ? trimmed : undefined
}

function thinkingPreference(value: unknown): ThinkingPreference | undefined {
  if (!isRecord(value) || typeof value.enabled !== "boolean") return undefined
  const effort = typeof value.effort === "string" && value.effort.trim().length > 0 ? value.effort.trim() : undefined
  return { enabled: value.enabled, ...(effort ? { effort } : {}) }
}

function limitOverride(value: unknown): ModelLimitOverride | undefined {
  if (!isRecord(value)) return undefined
  const valid = (item: unknown): item is number => typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= 100_000_000
  const context = valid(value.context) ? value.context : undefined
  const input = valid(value.input) ? value.input : undefined
  const output = valid(value.output) ? value.output : undefined
  if (context === undefined && input === undefined && output === undefined) return undefined
  return {
    ...(context !== undefined ? { context } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
  }
}

function modelOptions(value: unknown): Record<string, ModelOptions> {
  const result: Record<string, ModelOptions> = {}
  if (!isRecord(value)) return result
  for (const [modelID, raw] of Object.entries(value)) {
    if (modelID.length === 0 || !isRecord(raw)) continue
    const thinking = thinkingPreference(raw.thinking)
    const limit = limitOverride(raw.limit)
    if (thinking || limit) result[modelID] = { ...(thinking ? { thinking } : {}), ...(limit ? { limit } : {}) }
  }
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Exact http(s) origin of `value`, or undefined if it is anything else (paths, queries, credentials). */
function originOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    if (url.username || url.password || url.search || url.hash) return undefined
    if (url.pathname !== "/" && url.pathname !== "") return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/** Narrows untrusted `ctx.options`; unknown keys and malformed values are ignored. */
export function parseOptions(raw: unknown): PluginOptions {
  const input = isRecord(raw) ? raw : {}
  const providers: Record<string, ProviderOptions> = {}
  if (isRecord(input.providers)) {
    for (const [id, value] of Object.entries(input.providers)) {
      if (!isRecord(value)) continue
      const models = modelOptions(value.models)
      providers[id] = {
        ...(typeof value.discover === "boolean" ? { discover: value.discover } : {}),
        ...(displayStyle(value.displayStyle) ? { displayStyle: displayStyle(value.displayStyle) } : {}),
        ...(apiStyle(value.apiStyle) ? { apiStyle: apiStyle(value.apiStyle) } : {}),
        ...(modelPrefix(value.modelPrefix) ? { modelPrefix: modelPrefix(value.modelPrefix) } : {}),
        ...(typeof value.autoRefresh === "boolean" ? { autoRefresh: value.autoRefresh } : {}),
        ...(Object.keys(models).length > 0 ? { models } : {}),
      }
    }
  }
  const agentOrigins = Array.isArray(input.agentOrigins)
    ? [...new Set(input.agentOrigins.map(originOf).filter((value): value is string => value !== undefined))]
    : []
  return {
    displayStyle: displayStyle(input.displayStyle) ?? "name",
    providers,
    requestTimeoutSeconds: validRequestTimeoutSeconds(input.requestTimeoutSeconds),
    agentOrigins,
  }
}

/** Narrows an untrusted timeout setting to whole seconds, falling back to the 180s default. */
export function validRequestTimeoutSeconds(value: unknown): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_REQUEST_TIMEOUT_SECONDS &&
    value <= MAX_REQUEST_TIMEOUT_SECONDS
    ? value
    : DEFAULT_REQUEST_TIMEOUT_SECONDS
}
