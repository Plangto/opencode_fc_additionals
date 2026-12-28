import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { CancelledError, SafeError, containsSecret } from "./secure.js"
import { isModelType, type ModelType } from "./rpc.js"

export { inferApiStyle } from "./rpc.js"

/**
 * V2 endpoint discovery and models.dev enrichment. Mirrors the V1 enrichment
 * rules, but owns its network behaviour: caller AbortSignals, a fixed redirect
 * policy, and diagnostics that never include remote response bodies.
 */

export type DisplayStyle = "name" | "slug"

/** Wire protocol a provider endpoint speaks. */
export type ApiStyle = "openai" | "anthropic"

export const ANTHROPIC_VERSION = "2023-06-01"

export interface ReasoningOption {
  readonly type: "toggle" | "effort" | (string & {})
  readonly values?: readonly string[]
}

export interface EnrichedModel {
  name: string
  /** Known OpenCode model kind when the endpoint or models.dev reports one. */
  type?: ModelType
  family?: string
  release_date?: string
  status?: string
  attachment?: boolean
  reasoning?: boolean
  /** models.dev reasoning_options: toggle (on/off) and/or effort values. */
  reasoning_options?: readonly ReasoningOption[]
  temperature?: boolean
  tool_call?: boolean
  cost?: { input: number; output: number; cache_read?: number; cache_write?: number }
  limit: { context: number; input?: number; output: number }
  modalities?: { input: string[]; output: string[] }
}

interface ModelsDevModel {
  id: string
  name: string
  type?: unknown
  family?: string
  release_date: string
  attachment: boolean
  reasoning: boolean
  reasoning_options?: readonly ReasoningOption[]
  temperature: boolean
  tool_call: boolean
  cost?: { input: number; output: number; cache_read?: number; cache_write?: number }
  limit: { context: number; input?: number; output: number }
  modalities?: { input: string[]; output: string[] }
  status?: string
}

interface ModelsDevProvider {
  id?: string
  api?: string
  name?: string
  models?: Record<string, ModelsDevModel>
}

type ModelsDevCatalog = Record<string, ModelsDevProvider>

interface CatalogLookup {
  /** Provider key (normalized) -> normalized model id -> metadata. */
  readonly providers: Map<string, Map<string, ModelsDevModel>>
  /** Normalized model id -> every provider entry that defines it. */
  readonly byModel: Map<string, Array<{ readonly provider: string; readonly model: ModelsDevModel }>>
  /** Provider key -> hostname of its models.dev API base URL. */
  readonly apis: Map<string, string>
}

interface EndpointModel {
  id: string
  name?: string
  /** Some endpoints expose a model kind (OpenCode types only are honored). */
  type?: unknown
  /** Anthropic-style display name (`display_name` maps onto `name`). */
  display_name?: string
  context_length?: number
  max_completion_tokens?: number
  max_output_tokens?: number
  max_model_len?: number
  context_window?: number
  max_context_length?: number
  context_size?: number
  max_input_tokens?: number
  input_token_limit?: number
  max_output_length?: number
  max_tokens?: number
  top_provider?: { context_length?: number; max_completion_tokens?: number; max_output_tokens?: number }
  input_cost?: number
  output_cost?: number
  pricing?: { prompt?: number; completion?: number; input?: number; output?: number }
  capabilities?: { tool_choice?: boolean; function_calling?: boolean; reasoning?: boolean; temperature?: boolean }
  supported_parameters?: string[]
}

export interface DiscoverOptions {
  readonly apiKey?: string
  readonly signal?: AbortSignal
  readonly displayStyle?: DisplayStyle
  /** Wire protocol of the endpoint (default `openai`). */
  readonly style?: ApiStyle
  /** Secrets that must never appear in returned model IDs/names (e.g. the key, URL query values). */
  readonly secrets?: readonly string[]
  /** Provider ID, used to pick that provider's entry from models.dev when present. */
  readonly providerID?: string
  /** Whole-request timeout for the endpoint /models request (default 15s). */
  readonly timeoutMs?: number
}

const MODELS_DEV_URL = "https://models.dev/api.json"
const LEGACY_CACHE_DIR = "opencode-dynamic-providers-v2"
/** models.dev cache under `$XDG_CACHE_HOME` (default `~/.cache`), resolved per use. */
function cacheFiles(): string[] {
  const root = process.env.XDG_CACHE_HOME || path.join(os.homedir() || os.tmpdir(), ".cache")
  return [
    path.join(root, "opencode-fc-additionals-v2", "models-dev.json"),
    path.join(root, LEGACY_CACHE_DIR, "models-dev.json"),
  ]
}
const CACHE_TTL = 6 * 60 * 60 * 1000
const ENDPOINT_TIMEOUT = 15_000
/** The catalog is large (~7 MB uncompressed); allow a slow connection to finish in the background. */
const CATALOG_TIMEOUT = 60_000
/** How long discovery waits for an uncached catalog before using defaults and refreshing in the background. */
const CATALOG_WAIT = 8_000
/** Backoff after a failed catalog fetch, so discoveries do not each pay the network timeout. */
const CATALOG_RETRY = 5 * 60 * 1000
const MAX_REDIRECTS = 3
const MAX_BODY = 8 * 1024 * 1024

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
}

// ── models.dev catalog ──

let lookup: Promise<CatalogLookup> | null = null
let catalogFetch: Promise<ModelsDevCatalog | null> | null = null
let catalogFetchToken: object | undefined
let catalogFailedAt = 0
let cacheEpoch = 0
let cachedCatalogModels: Map<string, ReadonlySet<string>> | null = null
let cachedCatalogEpoch = -1
let loadedCatalog: ModelsDevCatalog | null = null
let diskCache: { readonly epoch: number; readonly signature: string; readonly value: { timestamp: number; data: ModelsDevCatalog } | null } | null = null
let hasDiskCacheEntries = false

export function clearModelsDevCache(): void {
  cacheEpoch++
  lookup = null
  loadedCatalog = null
  cachedCatalogModels = null
  diskCache = null
  hasDiskCacheEntries = false
  catalogFetch = null
  catalogFetchToken = undefined
  catalogFailedAt = 0
  for (const file of cacheFiles()) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // ignore
    }
  }
}

/**
 * Explicit refresh: start a fresh catalog download in the background while keeping the
 * current in-memory lookup (or disk cache) for this discovery, so a refresh never re-parses
 * the large cache file or waits on models.dev. The new lookup is used once the download lands.
 */
export function refreshModelsDevCatalog(): void {
  catalogFailedAt = 0
  const epoch = cacheEpoch
  void fetchCatalog()
    .then((data) => {
      if (!data || epoch !== cacheEpoch) return
      cachedCatalogModels = null
      loadedCatalog = data
      lookup = Promise.resolve(buildLookup(data))
    })
    .catch(() => undefined)
}

/**
 * Starts warming the models.dev catalog early (no-op when a fresh cache is already present).
 * Resolves true when a non-empty catalog was fetched and is now usable by the sync lookup.
 */
export function warmModelsDevCatalog(): Promise<boolean> {
  const cached = readCache()
  if (cached && Date.now() - cached.timestamp <= CACHE_TTL) return Promise.resolve(false)
  if (Date.now() - catalogFailedAt < CATALOG_RETRY) return Promise.resolve(false)
  return fetchCatalog()
    .then((data) => {
      if (!data) return false
      cachedCatalogModels = null
      loadedCatalog = data
      lookup = Promise.resolve(buildLookup(data))
      return Object.keys(data).length > 0
    })
    .catch(() => false)
}

export function normalizeModelId(id: string): string {
  let normalized = id.toLowerCase()
  if (normalized.startsWith("models/")) normalized = normalized.slice(7)
  const slash = normalized.lastIndexOf("/")
  if (slash !== -1) normalized = normalized.slice(slash + 1)
  return normalized.replaceAll(":", "-")
}

/** Model IDs the cached models.dev catalog lists for a provider, if the cache exists. */
export function catalogProviderModelIDs(providerID: string): ReadonlySet<string> | undefined {
  if (cachedCatalogEpoch !== cacheEpoch) {
    cachedCatalogModels = null
    cachedCatalogEpoch = cacheEpoch
  }
  if (cachedCatalogModels === null) {
    const data = loadedCatalog ?? readCache()?.data
    if (!data) return undefined
    const built = buildLookup(data)
    const map = new Map<string, ReadonlySet<string>>()
    for (const [id, models] of built.providers) map.set(id, new Set(models.keys()))
    cachedCatalogModels = map
  }
  return cachedCatalogModels.get(normalizeModelId(providerID))
}

export function sanitizeModelId(id: string): string {
  return id.trim().replaceAll(/[^a-zA-Z0-9/_\-:.]/g, "_")
}

function readCache(): { timestamp: number; data: ModelsDevCatalog } | null {
  const files = cacheFiles()
  const signature = files
    .map((file) => {
      try {
        const stat = fs.statSync(file)
        return `${file}:${stat.mtimeMs}:${stat.size}`
      } catch {
        return `${file}:none`
      }
    })
    .join("|")
  if (diskCache && diskCache.epoch === cacheEpoch && diskCache.signature === signature) return diskCache.value
  // Most startups have no cache yet: skip parsing work when no file exists.
  if (!hasDiskCacheEntries && signature.endsWith(":none") && files.every((file) => signature.includes(`${file}:none`))) {
    diskCache = { epoch: cacheEpoch, signature, value: null }
    return null
  }
  let best: { timestamp: number; data: ModelsDevCatalog } | null = null
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { timestamp?: unknown; data?: unknown }
      if (!parsed || typeof parsed !== "object" || !parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) continue
      hasDiskCacheEntries = true
      const timestamp = typeof parsed.timestamp === "number" ? parsed.timestamp : 0
      // Prefer the newest usable catalog; the legacy cache is only a fallback.
      if (!best || timestamp > best.timestamp) best = { timestamp, data: parsed.data as ModelsDevCatalog }
    } catch {
      // missing or corrupt cache
    }
  }
  diskCache = { epoch: cacheEpoch, signature, value: best }
  return best
}

function writeCache(data: ModelsDevCatalog): void {
  // Asynchronous best-effort write (temp file + rename): a ~7 MB catalog never blocks
  // discovery or the event loop, and a crash cannot leave a half-written cache.
  const epoch = cacheEpoch
  try {
    const file = cacheFiles()[0]
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    const discard = () => fs.promises.rm(temp, { force: true }).catch(() => undefined)
    void fs.promises
      .writeFile(temp, JSON.stringify({ timestamp: Date.now(), data }), { mode: 0o600 })
      .then(() => {
        // A cache clear can happen while the catalog is still downloading/writing; never
        // resurrect files from the cleared generation (or tests see stale catalogs).
        if (epoch !== cacheEpoch) return discard()
        return fs.promises.rename(temp, file)
      })
      .catch(discard)
  } catch {
    // ignore
  }
}

/** Fetches models.dev once; concurrent callers share the same request. */
function fetchCatalog(): Promise<ModelsDevCatalog | null> {
  if (catalogFetch) return catalogFetch
  const token = {}
  const epoch = cacheEpoch
  const run = (async () => {
    try {
      const res = await fetch(MODELS_DEV_URL, {
        headers: { "User-Agent": "opencode-fc-additionals-v2" },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT),
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined)
        catalogFailedAt = Date.now()
        return null
      }
      const data = (await res.json()) as unknown
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        catalogFailedAt = Date.now()
        return null
      }
      // A cache clear can happen while this download is in flight; never restore that generation.
      if (epoch !== cacheEpoch) return null
      cachedCatalogModels = null
      loadedCatalog = data as ModelsDevCatalog
      writeCache(data as ModelsDevCatalog)
      catalogFailedAt = 0
      return data as ModelsDevCatalog
    } catch {
      catalogFailedAt = Date.now()
      return null
    } finally {
      if (catalogFetchToken === token) {
        catalogFetch = null
        catalogFetchToken = undefined
      }
    }
  })()
  catalogFetch = run
  catalogFetchToken = token
  return run
}

/**
 * Loads the models.dev catalog. A fresh cache is used directly. A stale cache is
 * used immediately while a refresh runs in the background, so enrichment never
 * blocks on the (large, sometimes slow) catalog download. Only the first run,
 * with no cache at all, waits briefly before falling back to defaults.
 */
async function loadCatalog(signal?: AbortSignal): Promise<ModelsDevCatalog> {
  const cached = readCache()
  if (cached && Date.now() - cached.timestamp <= CACHE_TTL) return cached.data
  if (cached) {
    if (Date.now() - catalogFailedAt >= CATALOG_RETRY) void fetchCatalog()
    return cached.data
  }
  if (Date.now() - catalogFailedAt < CATALOG_RETRY) return {}
  const pending = fetchCatalog()
  return new Promise<ModelsDevCatalog>((resolve, reject) => {
    let settled = false
    const finish = (value: ModelsDevCatalog | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(value ?? {})
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(new CancelledError())
    }
    const timer = setTimeout(() => finish(null), CATALOG_WAIT)
    timer.unref?.()
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    pending.then(finish, () => finish(null))
  })
}

/** Lower-cases a host and drops `www.`, so api.example.com matches www.api.example.com. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "")
  } catch {
    return undefined
  }
}

function buildLookup(catalog: ModelsDevCatalog): CatalogLookup {
  const providers = new Map<string, Map<string, ModelsDevModel>>()
  const byModel = new Map<string, Array<{ provider: string; model: ModelsDevModel }>>()
  const apis = new Map<string, string>()
  for (const [rawProviderKey, provider] of Object.entries(catalog)) {
    if (!provider || typeof provider !== "object") continue
    const providerKey = normalizeModelId(typeof provider.id === "string" && provider.id.length > 0 ? provider.id : rawProviderKey)
    if (!providerKey) continue
    const models = new Map<string, ModelsDevModel>()
    for (const [rawModelKey, value] of Object.entries(provider.models ?? {})) {
      if (!value || typeof value !== "object") continue
      const id = typeof value.id === "string" && value.id.length > 0 ? value.id : rawModelKey
      const key = normalizeModelId(id)
      if (!key || models.has(key)) continue
      models.set(key, { ...value, id })
    }
    providers.set(providerKey, models)
    for (const [key, model] of models) {
      const entry = { provider: providerKey, model }
      const list = byModel.get(key)
      if (list) list.push(entry)
      else byModel.set(key, [entry])
    }
    const apiHost = typeof provider.api === "string" ? hostOf(provider.api) : undefined
    if (apiHost && !apis.has(providerKey)) apis.set(providerKey, apiHost)
  }
  return { providers, byModel, apis }
}

function getLookup(signal?: AbortSignal): Promise<CatalogLookup> {
  if (!lookup) {
    const pending = loadCatalog(signal).then(buildLookup)
    lookup = pending
    // A cancelled load must not poison later callers.
    pending.catch(() => {
      if (lookup === pending) lookup = null
    })
  }
  return lookup
}

/** Vendor prefix of a model ID, mapped onto the models.dev provider that publishes it. */
const FIRST_PARTY: Record<string, string> = {
  claude: "anthropic",
  gpt: "openai",
  chatgpt: "openai",
  o1: "openai",
  o3: "openai",
  o4: "openai",
  gemini: "google",
  gemma: "google",
  deepseek: "deepseek",
  grok: "xai",
  kimi: "moonshotai",
  moonshot: "moonshotai",
  glm: "zhipuai",
  zhipu: "zhipuai",
  qwen: "alibaba",
  minimax: "minimax",
  mistral: "mistral",
  codestral: "mistral",
  devstral: "mistral",
  llama: "meta",
}

function firstPartyOf(rawID: string, normalized: string): string | undefined {
  const vendor = rawID.includes("/") ? normalizeModelId(rawID.slice(0, rawID.lastIndexOf("/"))) : normalized.split("-")[0]
  return vendor ? FIRST_PARTY[vendor] : undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

/** Most frequent value, with ties broken toward the larger number. */
function consensusNumber(values: readonly unknown[]): number | undefined {
  const counts = new Map<number, number>()
  for (const value of values) {
    const number = positiveNumber(value)
    if (number !== undefined) counts.set(number, (counts.get(number) ?? 0) + 1)
  }
  let best: number | undefined
  let bestCount = 0
  for (const [value, count] of counts) {
    if (count > bestCount || (count === bestCount && (best === undefined || value > best))) {
      best = value
      bestCount = count
    }
  }
  return best
}

/** Most common cleaned reasoning option set, preferring richer sets on ties. */
function consensusOptions(values: readonly unknown[]): ReasoningOption[] | undefined {
  const counts = new Map<string, { options: ReasoningOption[]; count: number; efforts: number }>()
  for (const value of values) {
    const options = reasoningOptions(value)
    if (!options) continue
    const key = JSON.stringify(options)
    const efforts = options.reduce((total, option) => total + (option.type === "effort" ? option.values?.length ?? 0 : 0), 0)
    const existing = counts.get(key)
    if (existing) existing.count++
    else counts.set(key, { options, count: 1, efforts })
  }
  let best: { options: ReasoningOption[]; count: number; efforts: number } | undefined
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count || (entry.count === best.count && entry.efforts > best.efforts)) best = entry
  }
  return best?.options
}

interface ResolvedModel extends ModelsDevModel {
  readonly limit: { context: number; input?: number; output: number }
}

/**
 * Picks models.dev metadata for a model ID with provider awareness. A provider-specific
 * entry (same provider ID or same API host) always wins. Otherwise the entry is chosen
 * by vendor hint and agreement with the catalog consensus, and missing limits/thinking
 * options are filled from that consensus instead of an arbitrary first match.
 */
function resolveModelMetadata(
  table: CatalogLookup,
  rawID: string,
  context: { readonly providerID?: string; readonly baseURL?: string } = {},
): ResolvedModel | undefined {
  const key = normalizeModelId(rawID)
  const candidates = table.byModel.get(key)
  if (!candidates || candidates.length === 0) return undefined

  const host = context.baseURL ? hostOf(context.baseURL) : undefined
  const preferred = new Set<string>()
  const providerKey = context.providerID ? normalizeModelId(context.providerID) : ""
  if (providerKey) preferred.add(providerKey)
  if (host) for (const [provider, apiHost] of table.apis) if (apiHost === host) preferred.add(provider)
  const vendor = firstPartyOf(rawID, key)

  const scored = candidates.map((candidate) => {
    let score = 0
    if (preferred.has(candidate.provider)) score += 1000
    if (vendor !== undefined && candidate.provider === vendor) score += 100
    if (candidate.model.id.toLowerCase() === rawID.trim().toLowerCase()) score += 10
    return { ...candidate, score }
  })
  const specific = scored.some((candidate) => preferred.has(candidate.provider))

  const limits = {
    context: consensusNumber(candidates.map((candidate) => candidate.model.limit?.context)),
    input: consensusNumber(candidates.map((candidate) => candidate.model.limit?.input)),
    output: consensusNumber(candidates.map((candidate) => candidate.model.limit?.output)),
  }
  const options = consensusOptions(candidates.map((candidate) => candidate.model.reasoning_options))

  const best = [...scored].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const aMatches = (positiveNumber(a.model.limit?.context) === limits.context ? 1 : 0) + (JSON.stringify(reasoningOptions(a.model.reasoning_options)) === JSON.stringify(options) ? 1 : 0)
    const bMatches = (positiveNumber(b.model.limit?.context) === limits.context ? 1 : 0) + (JSON.stringify(reasoningOptions(b.model.reasoning_options)) === JSON.stringify(options) ? 1 : 0)
    if (bMatches !== aMatches) return bMatches - aMatches
    return a.provider.localeCompare(b.provider)
  })[0]
  if (!best) return undefined

  // A provider-specific entry is authoritative; only its missing fields fall back to consensus.
  const contextLimit = positiveNumber(best.model.limit?.context) ?? (specific ? limits.context : undefined)
  const outputLimit = positiveNumber(best.model.limit?.output) ?? (specific ? limits.output : undefined)
  const inputLimit = positiveNumber(best.model.limit?.input) ?? (specific ? limits.input : undefined)
  const modelOptions = reasoningOptions(best.model.reasoning_options) ?? options
  const reasoning = best.model.reasoning === true || modelOptions !== undefined

  return {
    ...best.model,
    reasoning,
    ...(modelOptions ? { reasoning_options: modelOptions } : {}),
    limit: {
      context: contextLimit ?? 128_000,
      ...(inputLimit !== undefined ? { input: inputLimit } : {}),
      output: outputLimit ?? 4096,
    },
  }
}

// ── endpoint ──

/**
 * `<baseURL>/models` with the base query. The path is set on the parsed URL, never
 * re-parsed as a relative reference: a base path such as `//other.host/v1` must stay
 * a path on the base origin, not become a new authority.
 */
export function modelsURL(baseURL: string): URL {
  const url = new URL(baseURL)
  const target = new URL(url.href)
  target.username = ""
  target.password = ""
  target.hash = ""
  const clean = url.pathname.replace(/\/+$/, "")
  // A pasted endpoint (`.../messages`, `.../chat/completions`) shares the models path prefix.
  const basePath = clean.replace(/\/(?:messages|chat\/completions)$/i, "")
  target.pathname = basePath.endsWith("/models") ? basePath : `${basePath}/models`
  if (target.origin !== url.origin) throw new SafeError("models URL does not match the base URL origin", "invalid")
  return target
}

function networkCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } })?.cause
  return typeof cause?.code === "string" ? cause.code : typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : ""
}

function networkMessage(error: unknown): string {
  const code = networkCode(error)
  const text = error instanceof Error ? error.message : ""
  if (code === "ECONNREFUSED") return "connection refused"
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /host not found/i.test(text)) return "host not found"
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return "connection reset"
  if (code.startsWith("ERR_TLS") || code.includes("CERT")) return "TLS error"
  return "network error"
}

/** Transient network failures (DNS hiccups, dropped sockets, refused races) are retried. */
const RETRYABLE_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_CLOSED",
])
const ENDPOINT_RETRY_DELAYS = [250, 750] as const

function retryableNetworkError(error: unknown): boolean {
  const code = networkCode(error)
  if (code.startsWith("ERR_TLS") || code.includes("CERT")) return false
  if (RETRYABLE_NETWORK_CODES.has(code)) return true
  const text = error instanceof Error ? error.message : ""
  return /fetch failed|host not found|network|socket|timed out|timeout/i.test(text)
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CancelledError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(new CancelledError())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * GET <baseURL>/models. Credentials are only sent to the base URL's origin:
 * same-origin redirects are followed (at most 3, credentials kept); a redirect
 * to any other origin is rejected without being requested.
 */
export async function fetchEndpointModels(baseURL: string, options: DiscoverOptions = {}): Promise<EndpointModel[]> {
  const start = modelsURL(baseURL)
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 1000
      ? Math.floor(options.timeoutMs)
      : ENDPOINT_TIMEOUT
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const headers: Record<string, string> = { Accept: "application/json" }
  if (options.style === "anthropic") {
    // Anthropic Messages-style authentication: key header plus a pinned API version.
    if (options.apiKey) headers["x-api-key"] = options.apiKey
    headers["anthropic-version"] = ANTHROPIC_VERSION
  } else if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`
  }

  let target = start
  let res: Response | undefined
  for (let hop = 0; ; hop++) {
    if (options.signal?.aborted) throw new CancelledError()
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(target, { headers, signal, redirect: "manual" })
        break
      } catch (error) {
        if (options.signal?.aborted) throw new CancelledError()
        if (timeout.aborted) throw new SafeError("request timed out", "timeout")
        if (attempt < ENDPOINT_RETRY_DELAYS.length && retryableNetworkError(error)) {
          try {
            await wait(ENDPOINT_RETRY_DELAYS[attempt], options.signal)
          } catch {
            throw new CancelledError()
          }
          if (timeout.aborted) throw new SafeError("request timed out", "timeout")
          continue
        }
        throw new SafeError(networkMessage(error), "network")
      }
    }
    if (res.status < 300 || res.status >= 400 || res.status === 304) break
    await res.body?.cancel().catch(() => undefined)
    const location = res.headers.get("location")
    if (!location) throw new SafeError(`HTTP ${res.status} redirect without a location`, "redirect")
    let next: URL
    try {
      next = new URL(location, target)
    } catch {
      throw new SafeError(`HTTP ${res.status} redirect to an invalid location`, "redirect")
    }
    if (next.origin !== start.origin) {
      throw new SafeError(
        `HTTP ${res.status} redirect to a different origin was not followed (credentials are only sent to ${start.origin}). Update the provider base URL instead.`,
        "redirect",
      )
    }
    if (hop + 1 >= MAX_REDIRECTS) throw new SafeError("too many redirects", "redirect")
    target = next
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    const phrase = STATUS_TEXT[res.status]
    throw new SafeError(`HTTP ${res.status}${phrase ? ` ${phrase}` : ""}`, "http")
  }
  let raw: unknown
  try {
    const text = await res.text()
    if (text.length > MAX_BODY) throw new SafeError("response too large", "format")
    raw = JSON.parse(text)
  } catch (error) {
    if (error instanceof SafeError) throw error
    if (options.signal?.aborted) throw new CancelledError()
    if (timeout.aborted) throw new SafeError("request timed out", "timeout")
    throw new SafeError("endpoint did not return valid JSON", "format")
  }
  const data = Array.isArray(raw) ? raw : Array.isArray((raw as { data?: unknown })?.data) ? (raw as { data: unknown[] }).data : null
  if (!data) throw new SafeError("unexpected response format from /models", "format")
  return data.filter((item): item is EndpointModel => typeof (item as { id?: unknown })?.id === "string")
}

function capabilities(item: EndpointModel) {
  let toolCall = false
  let reasoning = false
  let temperature = false
  if (item.capabilities) {
    if (item.capabilities.function_calling || item.capabilities.tool_choice) toolCall = true
    if (item.capabilities.reasoning) reasoning = true
    if (item.capabilities.temperature) temperature = true
  }
  if (Array.isArray(item.supported_parameters)) {
    if (item.supported_parameters.includes("tools") || item.supported_parameters.includes("tool_choice")) toolCall = true
    if (item.supported_parameters.includes("reasoning") || item.supported_parameters.includes("include_reasoning")) reasoning = true
    if (item.supported_parameters.includes("temperature")) temperature = true
  }
  return { toolCall, reasoning, temperature }
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function endpointContext(item: EndpointModel): number | undefined {
  return positiveNumber(
    item.context_window ??
      item.max_model_len ??
      item.context_length ??
      item.context_size ??
      item.max_context_length ??
      item.max_input_tokens ??
      item.input_token_limit ??
      item.top_provider?.context_length,
  )
}

function endpointOutput(item: EndpointModel): number | undefined {
  return positiveNumber(
    item.max_completion_tokens ??
      item.max_output_tokens ??
      item.max_output_length ??
      item.max_tokens ??
      item.top_provider?.max_completion_tokens ??
      item.top_provider?.max_output_tokens,
  )
}

function endpointCost(item: EndpointModel): { input: number; output: number } | undefined {
  const input = num(item.pricing?.prompt) ?? num(item.pricing?.input) ?? num(item.input_cost)
  const output = num(item.pricing?.completion) ?? num(item.pricing?.output) ?? num(item.output_cost)
  if (input === undefined && output === undefined) return undefined
  return { input: input ?? 0, output: output ?? 0 }
}

function reasoningOptions(value: unknown): ReasoningOption[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: ReasoningOption[] = []
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue
    const record = item as { type?: unknown; values?: unknown }
    if (record.type === "toggle") {
      if (!result.some((entry) => entry.type === "toggle")) result.push({ type: "toggle" })
      continue
    }
    if (record.type === "effort" && Array.isArray(record.values)) {
      const values = [
        ...new Set(
          record.values
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
        ),
      ]
      if (values.length > 0) result.push({ type: "effort", values })
    }
  }
  return result.length > 0 ? result : undefined
}

/**
 * Discovers and enriches models. Model IDs/names that echo a known secret are
 * dropped so a hostile endpoint cannot reflect a credential into the model list.
 */
export async function discoverAndEnrich(baseURL: string, options: DiscoverOptions = {}): Promise<Record<string, EnrichedModel>> {
  // Load the catalog in parallel with the endpoint request, so startup waits for the
  // slower of the two instead of the sum.
  const lookupPromise = getLookup(options.signal)
  lookupPromise.catch(() => undefined)
  const items = await fetchEndpointModels(baseURL, options)
  if (options.signal?.aborted) throw new CancelledError()
  const table = await lookupPromise
  if (options.signal?.aborted) throw new CancelledError()
  const secrets = [options.apiKey, ...(options.secrets ?? [])].filter((value): value is string => !!value)
  const result: Record<string, EnrichedModel> = {}
  for (const item of items) {
    const id = sanitizeModelId(item.id)
    if (secrets.length > 0 && (containsSecret(item.id, secrets) || containsSecret(id, secrets))) continue
    const meta = resolveModelMetadata(table, id, {
      ...(options.providerID ? { providerID: options.providerID } : {}),
      baseURL,
    })
    const caps = capabilities(item)
    const remoteName = typeof item.name === "string" && item.name !== item.id && !containsSecret(item.name, secrets) ? item.name
      : typeof item.display_name === "string" && item.display_name !== item.id && !containsSecret(item.display_name, secrets) ? item.display_name
      : undefined
    const endpointLimit = endpointCost(item)
    const model: EnrichedModel = {
      name: options.displayStyle !== "slug" ? remoteName ?? id : id,
      limit: {
        context: endpointContext(item) ?? meta?.limit?.context ?? 128_000,
        input: meta?.limit?.input,
        output: endpointOutput(item) ?? meta?.limit?.output ?? 4096,
      },
      modalities: meta?.modalities ?? { input: ["text"], output: ["text"] },
    }
    const type = isModelType(item.type) ? item.type : isModelType(meta?.type) ? meta.type : undefined
    if (type) model.type = type
    if (meta) {
      model.reasoning = caps.reasoning || meta.reasoning
      const options = reasoningOptions(meta.reasoning_options)
      if (options) model.reasoning_options = options
      model.temperature = caps.temperature || meta.temperature
      model.tool_call = caps.toolCall || meta.tool_call
      model.attachment = meta.attachment
      model.family = meta.family
      model.release_date = meta.release_date
      // `status: "deprecated"` (e.g. models.dev enrichment for still-served IDs) makes
      // OpenCode hide the model from every listing; discovery only mirrors non-deprecated
      // statuses and lets `toNativeModel` default such models to "active".
      if (meta.status !== undefined && meta.status !== "deprecated") model.status = meta.status
      model.cost = {
        input: meta.cost?.input ?? 0,
        output: meta.cost?.output ?? 0,
        cache_read: meta.cost?.cache_read,
        cache_write: meta.cost?.cache_write,
      }
    } else {
      // Unknown models default to no tool calls.
      if (caps.reasoning) model.reasoning = true
      if (caps.temperature) model.temperature = true
      if (caps.toolCall) model.tool_call = true
      if (endpointLimit) model.cost = endpointLimit
    }
    if (!model.reasoning) delete model.reasoning
    if (model.reasoning_options === undefined) delete model.reasoning_options
    if (!model.temperature) delete model.temperature
    if (!model.attachment) delete model.attachment
    if (model.family === undefined) delete model.family
    if (model.release_date === undefined) delete model.release_date
    if (model.status === undefined) delete model.status
    result[id] = model
  }
  return result
}

/**
 * Enriches a manually specified model ID with models.dev metadata (limits, cost,
 * capabilities), falling back to the same safe defaults as discovery. Used by the
 * add-model flow for endpoints that do not list the model.
 */
export async function enrichManualModel(
  rawID: string,
  options: DiscoverOptions = {},
): Promise<{ id: string; model: EnrichedModel } | { id: string; error: string }> {
  const id = sanitizeModelId(rawID)
  if (!id || id !== rawID.trim()) {
    return { id, error: `Invalid model ID '${rawID}'. Use letters, digits and - _ / : . only.` }
  }
  if (id.includes("#")) {
    return { id, error: `Invalid model ID '${rawID}': '#' is not allowed.` }
  }
  const secrets = [options.apiKey, ...(options.secrets ?? [])].filter((value): value is string => !!value)
  if (secrets.some((secret) => containsSecret(id, secret) || containsSecret(rawID, secret))) {
    return { id, error: "Model ID looks like a credential; it was rejected." }
  }
  const table = await getLookup(options.signal)
  const meta = resolveModelMetadata(table, id, {
    ...(options.providerID ? { providerID: options.providerID } : {}),
  })
  const model: EnrichedModel = {
    name: id,
    limit: {
      context: meta?.limit?.context ?? 128_000,
      input: meta?.limit?.input,
      output: meta?.limit?.output ?? 4096,
    },
    modalities: meta?.modalities ?? { input: ["text"], output: ["text"] },
  }
  if (isModelType(meta?.type)) model.type = meta.type
  if (meta) {
    if (meta.reasoning) model.reasoning = true
    const options = reasoningOptions(meta.reasoning_options)
    if (options) model.reasoning_options = options
    if (meta.temperature) model.temperature = true
    if (meta.tool_call) model.tool_call = true
    model.attachment = meta.attachment
    model.family = meta.family
    // `release_date` is deliberately not persisted for manual models: OpenCode maps it
    // to `time.released`, which makes Desktop hide/collapse the model in its picker.
    // Same rule as discovery: "deprecated" from models.dev would hide a model the user
    // asked for by ID, so it is never propagated (manual models persist status to config).
    if (meta.status !== undefined && meta.status !== "deprecated") model.status = meta.status
    model.cost = {
      input: meta.cost?.input ?? 0,
      output: meta.cost?.output ?? 0,
      cache_read: meta.cost?.cache_read,
      cache_write: meta.cost?.cache_write,
    }
  }
  if (!model.reasoning) delete model.reasoning
  if (model.reasoning_options === undefined) delete model.reasoning_options
  if (!model.temperature) delete model.temperature
  if (!model.attachment) delete model.attachment
  if (model.family === undefined) delete model.family
  if (model.release_date === undefined) delete model.release_date
  if (model.status === undefined) delete model.status
  return { id, model }
}
