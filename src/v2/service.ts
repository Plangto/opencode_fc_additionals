import type { Plugin } from "@opencode/plugin"
import type { ProviderEditor, ProviderRecord } from "@opencode/plugin/promise/provider"
import type { IntegrationEditor } from "@opencode/plugin/promise/integration"
import type { ModelEditor } from "@opencode/plugin/promise/model"
import { catalogProviderModelIDs, discoverAndEnrich, enrichManualModel, inferApiStyle, normalizeModelId, refreshModelsDevCatalog, warmModelsDevCatalog, type ApiStyle, type DisplayStyle, type EnrichedModel } from "./discover.js"
import { applyLimitOverrides, applyNativeModel, applyThinkingPreference, thinkingVariant, toNativeModel, toNativeModels, type ModelLimitOverride, type NativeModel, type ThinkingPreference } from "./model.js"
import type { PluginOptions, ModelOptions, ProviderOptions } from "./options.js"
import { DEFAULT_REQUEST_TIMEOUT_SECONDS, MAX_REQUEST_TIMEOUT_SECONDS, MIN_REQUEST_TIMEOUT_SECONDS } from "./options.js"
import { ConfigError, persistAutoRefresh, persistManualModels, persistModelLimit, persistModelThinking, persistProvider, persistRequestTimeout, readConfiguredModelsSync, readProviders, removeManualModel, removeProvider as removeProviderFromConfig, resolveGlobalConfigDir, updateProvider as updateProviderInConfig, type PersistedModel } from "./persist.js"
import { markSettingsSaved, readCachedInventories, recentSettingsSaveSources, removeCachedInventory, writeCachedInventory, type CachedInventory } from "./inventory-cache.js"
import { MODEL_TYPES, isModelType, type AccountKeyInput, type AccountKeyResult, type AddAccountInput, type AddModelLimit, type EditAccountInput, type AddModelResult, type AddProviderResult, type ManageResult, type ModelDetail, type ModelType, type ProviderAccount, type ProviderStatus, type RefreshResult, type RemoveAccountInput, type RemoveModelInput, type RemoveProviderInput, type SessionContextInfo, type SessionThinkingEntry, type SetAutoRefreshResult, type SetModelLimitInput, type SetModelLimitResult, type SetModelThinkingInput, type SetModelThinkingResult, type SetRequestTimeoutResult, type SetSessionAutoCompactInput, type SetSessionAutoCompactResult, type SetSessionContextInput, type SetSessionContextResult, type SetSessionThinkingInput, type SetSessionThinkingResult, type SettingsInfo, type SwitchAccountInput, type UpdateProviderInput } from "./rpc.js"
import { SESSION_AUTO_COMPACT_MAX, SESSION_AUTO_COMPACT_MIN, SESSION_AUTO_COMPACT_STORAGE_PREFIX, SESSION_CONTEXT_MAX, SESSION_CONTEXT_MIN, SESSION_CONTEXT_STORAGE_PREFIX, SESSION_THINKING_STORAGE_PREFIX, autoCompactThreshold, contextOverrideLimit, derivedContextModelID, formatTokens, parseDerivedContextModelID } from "./session-context.js"
import { CancelledError, SafeError, checkBaseURL, displayURL, fingerprint, isHttpUrl, safeMessage, urlSecrets } from "./secure.js"

export type { AccountKeyInput, AccountKeyResult, AddAccountInput, AddModelResult, AddProviderResult, EditAccountInput, ManageResult, ProviderAccount, ProviderStatus, RefreshResult, RemoveAccountInput, RemoveModelInput, RemoveProviderInput, SetAutoRefreshInput, SetAutoRefreshResult, SetModelLimitInput, SetModelLimitResult, SetModelThinkingInput, SetModelThinkingResult, SetRequestTimeoutResult, SetSessionAutoCompactInput, SetSessionAutoCompactResult, SetSessionThinkingInput, SetSessionThinkingResult, SettingsInfo, SwitchAccountInput, UpdateProviderInput } from "./rpc.js"

export const NATIVE_PACKAGE = "@opencode/ai/providers/openai-compatible"
/** Native Anthropic Messages-style package: same discovery, different wire protocol. */
export const ANTHROPIC_PACKAGE = "@opencode/ai/providers/anthropic"

/**

/** Runtime packages this plugin knows how to discover for (core rewrites the AI SDK names to native). */
const COMPATIBLE_PACKAGES = new Set([
  "",
  NATIVE_PACKAGE,
  ANTHROPIC_PACKAGE,
  "@ai-sdk/openai-compatible",
  "aisdk:@ai-sdk/openai-compatible",
  "@ai-sdk/anthropic",
  "aisdk:@ai-sdk/anthropic",
])

/** Providers with their own native discovery in OpenCode; only touched on explicit opt-in. */
const NATIVE_DISCOVERY = new Set(["ollama", "lmstudio", "vllm", "llama.cpp", "llamacpp"])

const PROVIDER_ID = /^[a-zA-Z0-9_-]+$/

/** Delay of the follow-up ownership re-check after a `config.updated` event. */
const CONFIG_SETTLE = 1_000

/** Upper bound for cleanup to wait on in-flight work (which is aborted first). */
const DISPOSE_TIMEOUT = 10_000

/** A step event's token count is final; hooks arriving within this window reuse it. */
const EVENT_TOKENS_FRESH_MS = 1_000

/** How long status() may reuse an already fetched account cache. */
const ACCOUNT_CACHE_TTL = 3_000

/** Auto refresh interval for opted-in providers (5 hours). */
export const AUTO_REFRESH_INTERVAL_MS = 5 * 60 * 60 * 1000

/** Refresh buttons and startup discovery run up to this many providers at once; others queue. */
export const REFRESH_WORKERS = 3

/**
 * Startup discovery never waits longer than this, even when the provider request timeout is
 * larger: cached models are already shown, and a dead endpoint must not hold startup work.
 */
const STARTUP_DISCOVERY_TIMEOUT_MS = 15_000

/**
 * How long a settled status call may wait for a background startup refresh before returning
 * the cached inventory. Fast endpoints still deliver fresh models to the first settle; slow
 * ones never block the UI behind their full request timeout.
 */
const STARTUP_STATUS_WAIT_MS = 2_000

/** Storage key prefix for per-session subagent auto-compact thresholds. */
const SUBAGENT_AUTO_COMPACT_STORAGE_PREFIX = "subagentAutoCompact/"

interface AutoCompactSetting {
  readonly tokens: number
  readonly queue: boolean
}

/** Runs `worker` over `items` with at most `limit` tasks in flight, keeping result order. */
async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const size = Math.max(1, Math.min(limit, items.length))
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        results[index] = await worker(items[index])
      }
    }),
  )
  return results
}

/** Test/runtime seam: the auto refresh interval is injectable so tests need not wait hours. */
export interface ServiceRuntime {
  readonly autoRefreshMs?: number
}

export interface SessionHost {
  get(input: { readonly sessionID: string }): Promise<unknown>
  switchModel(input: {
    readonly sessionID: string
    readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
  }): Promise<unknown>
  /** Runs or queues a compaction without interrupting the active turn (newer hosts). */
  compact?(input: { readonly sessionID: string; readonly delivery?: "steer" | "queue"; readonly id?: string }): Promise<unknown>
  /** Inbox access used to remove a queued auto-compaction when the setting changes. */
  inbox?: {
    cancel?(input: { readonly sessionID: string; readonly inboxID: string }): Promise<unknown>
    list?(input: { readonly sessionID: string }): Promise<unknown>
  }
  /** Older-host fallback for queueing the built-in compact command. */
  command?(input: {
    readonly sessionID: string
    readonly name: string
    readonly text: string
    readonly delivery?: "steer" | "queue"
  }): Promise<unknown>
  /** Reads session messages so the latest measured context size can be computed. */
  context?(input: { readonly sessionID: string }): Promise<unknown>
}

export type Host = Pick<Plugin.Context, "location" | "provider" | "integration" | "model"> &
  Partial<Pick<Plugin.Context, "event" | "storage">> & {
    /** Session API used for per-session context limits; optional on hosts without it. */
    readonly session?: SessionHost
    /** Available in OpenCode 2.6.x; `remove` is a future-compatible hook (absent in 2.6.4). */
    readonly credential?: {
      activate(input: { readonly credentialID: string }): Promise<void>
      remove?(input: { readonly credentialID: string }): Promise<void>
    }
  }

/**
 * Who is asking. `user`: an interactive RPC client (TUI wizard), which is trusted to
 * choose endpoints and supply keys. `agent`: a model tool call, whose input may be
 * prompt-injected and is never trusted with credentials or new origins.
 */
export type Caller = "user" | "agent"

export interface CallOptions {
  readonly caller?: Caller
  readonly signal?: AbortSignal
}

export function legacyEnvName(providerID: string): string {
  return `OPENCODE_LOCAL_${providerID.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")}_API_KEY`
}

export function validateProviderId(providerID: string): string | null {
  if (!PROVIDER_ID.test(providerID)) return "Invalid Provider ID. Use alphanumeric, hyphens, or underscores only."
  return null
}

export interface AddProviderInput {
  readonly providerID: string
  readonly baseURL: string
  readonly name?: string
  readonly apiKey?: string
  readonly apiStyle?: ApiStyle
  readonly overwrite?: boolean
}

export interface AddModelInput {
  readonly providerID: string
  readonly modelIDs: readonly string[]
  /** OpenCode model kind to save (default `chat`). */
  readonly type?: ModelType
  /** Max input/output token limits saved onto the new manual models (defaults: 128000 / 4096). */
  readonly limit?: AddModelLimit
}

/** Defaults applied to custom model IDs when the caller leaves a limit unset. */
export const DEFAULT_MANUAL_INPUT_TOKENS = 128_000
export const DEFAULT_MANUAL_OUTPUT_TOKENS = 4_096

/** Per-session context window override stored in plugin storage. */
interface SessionOverride {
  readonly sessionID: string
  readonly providerID: string
  /** Catalog ID of the derived model for the chosen context window. */
  readonly id: string
  /** Base catalog model ID the derived model copies. */
  readonly baseID: string
  readonly context: number
}

interface SessionThinkingChoice {
  readonly providerID: string
  readonly modelID: string
  readonly preference: ThinkingPreference
}

interface CatalogModel {
  readonly name: string
  readonly limit: { readonly context: number; readonly input?: number; readonly output: number }
}

/** What the host would authenticate a provider with; see `credentialIdentity`. */
interface CredentialTarget {
  readonly id: string
  readonly integrationID: string
  readonly settingsKey?: string
}

interface Candidate extends CredentialTarget {
  readonly name?: string
  readonly baseURL: string
  readonly displayStyle: DisplayStyle
  readonly style: ApiStyle
  readonly modelPrefix?: string
  readonly package?: string
  /** Source identity: normalized base URL, runtime package and integration. */
  readonly source: string
}

/** Facts about every enabled provider in the latest fold, eligible or not. */
interface Fact extends CredentialTarget {
  readonly name?: string
  readonly baseURL?: string
  readonly package?: string
  /** Built-in/catalog-backed provider (credential integration linked); not a project config provider. */
  readonly linked?: boolean
}

interface Inventory {
  readonly source: string
  /** Identity of the connection discovery authenticated with (never the secret itself). */
  credential: string
  readonly baseURL: string
  readonly models: readonly NativeModel[]
  readonly refreshedAt: number
}

/** A provider added in this session, injected until the host's config provides it. */
interface Pending {
  readonly baseURL: string
  readonly source: string
}

interface Reconcile {
  reload: boolean
  integrations: boolean
  discover: boolean
  verify: boolean
  pending: boolean
  ownership: boolean
}

type Outcome =
  | { readonly ok: true; readonly candidate: Candidate; readonly identity: string; readonly models: NativeModel[] }
  | { readonly ok: false; readonly candidate: Candidate; readonly identity?: string; readonly message: string }

function stringSetting(settings: unknown, key: string): string | undefined {
  if (typeof settings !== "object" || settings === null) return undefined
  const value = (settings as Record<string, unknown>)[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeBaseURL(raw: string): string {
  return raw.trim().replace(/\/+$/, "")
}

/** Wire protocol used to discover a provider: explicit option, else derived from its package, else OpenAI-compatible. */
function styleOf(id: string, pkg: string | undefined, opts: PluginOptions): ApiStyle {
  const explicit = opts.providers[id]?.apiStyle
  if (explicit) return explicit
  return pkg !== undefined && /anthropic/.test(pkg) ? "anthropic" : "openai"
}

/** Merged per-provider options: startup options plus session overrides written by this plugin. */
function providerOptions(options: PluginOptions, overrides: ReadonlyMap<string, ProviderOptions>, id: string): ProviderOptions | undefined {
  const base = options.providers[id]
  const override = overrides.get(id)
  if (!base && !override) return undefined
  const merged: ProviderOptions = { ...(base ?? {}), ...(override ?? {}) }
  const models: Record<string, ModelOptions> = {}
  for (const [modelID, entry] of Object.entries(base?.models ?? {})) models[modelID] = { ...entry }
  for (const [modelID, entry] of Object.entries(override?.models ?? {})) {
    models[modelID] = { ...(models[modelID] ?? {}), ...entry }
  }
  if (Object.keys(models).length > 0) (merged as { models?: Readonly<Record<string, ModelOptions>> }).models = models
  else delete (merged as { models?: unknown }).models
  return merged
}

/** Per-provider auto refresh: on unless explicitly disabled. New providers persist `false`. */
function autoRefreshEnabled(options: PluginOptions, overrides: ReadonlyMap<string, ProviderOptions>, id: string): boolean {
  return providerOptions(options, overrides, id)?.autoRefresh !== false
}

function modelThinkingPreference(
  options: PluginOptions,
  overrides: ReadonlyMap<string, ProviderOptions>,
  id: string,
  modelID: string,
): ThinkingPreference | undefined {
  return providerOptions(options, overrides, id)?.models?.[modelID]?.thinking
}

function modelLimitOverride(
  options: PluginOptions,
  overrides: ReadonlyMap<string, ProviderOptions>,
  id: string,
  modelID: string,
): ModelLimitOverride | undefined {
  return providerOptions(options, overrides, id)?.models?.[modelID]?.limit
}

function sourceOf(baseURL: string, pkg: string | undefined, integrationID: string): string {
  // The transform fills a missing package with the native one, so both mean the same source.
  return JSON.stringify([normalizeBaseURL(baseURL), pkg || NATIVE_PACKAGE, integrationID])
}

function originOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    return new URL(raw).origin
  } catch {
    return undefined
  }
}

function checkpoint(signal: AbortSignal) {
  if (signal.aborted) throw new CancelledError()
}

/** Order-independent structural equality of two discovered model lists. */
function sameNativeModels(a: readonly NativeModel[], b: readonly NativeModel[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort((x, y) => x.id.localeCompare(y.id))
  const right = [...b].sort((x, y) => x.id.localeCompare(y.id))
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Owns one plugin generation's discovery state. Transforms only replay the last
 * successful inventory for the exact provider source that produced it; network
 * discovery happens on startup, explicit refresh/add, and provider source or
 * connection changes — never on a timer.
 */
export function createService(host: Host, options: PluginOptions, runtime: ServiceRuntime = {}) {
  const autoRefreshMs = runtime.autoRefreshMs ?? AUTO_REFRESH_INTERVAL_MS
  const inventory = new Map<string, Inventory>()
  // Last fetched models from a previous run, keyed by provider ID (reused when source matches).
  const cachedInventories = readCachedInventories()
  // Per-session context window overrides (derived catalog entries).
  const sessionOverrides = new Map<string, SessionOverride>()
  // Per-session auto-compaction settings (absent = off). Queue defaults to false.
  const sessionAutoCompact = new Map<string, AutoCompactSetting>()
  // Auto-compaction setting for subagents of a parent session (keyed by parent session ID).
  const subagentAutoCompactByParent = new Map<string, AutoCompactSetting>()
  // Session ID -> parent session ID (null when the session has no parent), so hooks do not re-read.
  const sessionParentCache = new Map<string, string | null>()
  const subagentSessions = new Set<string>()
  // Per-session per-model thinking choices, applied as OpenCode's native session variant.
  const sessionThinking = new Map<string, Map<string, SessionThinkingChoice>>()
      // Latest measured context size per session, from step/idle events or session.context.
  const latestContextTokens = new Map<string, number>()
  // Timestamp of a step event that just delivered final tokens for the session.
  const freshEventTokens = new Map<string, number>()
  // Shares an in-flight transcript read between overlapping step/idle hooks.
  const sessionTokenReads = new Map<string, Promise<number | undefined>>()
  // Sessions with an automatic compaction queued/being applied, to avoid duplicates.
  const autoCompactPending = new Set<string>()
  // Inbox IDs of queued auto-compactions, so turning the setting off can cancel them.
  const autoCompactQueued = new Map<string, string>()
  // Whole-request timeout for managed providers (seconds), updated by setRequestTimeout.
  let requestTimeoutSeconds = options.requestTimeoutSeconds
  // Base model limits observed during folds, used for session context defaults.
  const modelCatalog = new Map<string, CatalogModel>()
  const catalogKey = (providerID: string, modelID: string) => `${providerID}\n${modelID}`
  const lastErrors = new Map<string, string>()
  // Per-provider option overrides this plugin wrote during the session (e.g. `discover: true`
  // added alongside manual models); the parsed startup options only update on plugin reload.
  const optionOverrides = new Map<string, ProviderOptions>()
  // Eligible providers observed after the complete provider fold. Plugin fold order relative
  // to core's config provider plugin is not part of the contract, so candidates are observed
  // from the model transform (which always sees every provider transform's output).
  let candidates = new Map<string, Candidate>()
  let facts = new Map<string, Fact>()
  // Provider IDs declared in the global config file (eligible or explicitly configured).
  let configuredProviderIds = new Set<string>()
  // Model IDs this plugin injected during the latest provider fold, per provider.
  let injected = new Map<string, Set<string>>()
  // Config-owned models (e.g. added manually) per provider, snapshotted during the model transform.
  let customModels = new Map<string, readonly ModelDetail[]>()
  const pending = new Map<string, Pending>()
  // Inventory discovered by an update of an existing provider, applied once the host's
  // config reload actually switches that provider to the new source.
  const prepared = new Map<string, Inventory>()
  // `${id}\n${source}` pairs discovery ran for; cleared when a source changes or disappears.
  const attempted = new Set<string>()
  // Latest discovery generation per provider, so a detached startup result cannot overwrite
  // a newer explicit refresh (or a provider removed/replaced while it was in flight).
  const discoveryStamps = new Map<string, number>()
  let nextDiscoveryStamp = 0
  let observed = false
  // Ownership probe: a fold without any of this plugin's injections, so explicit config models
  // that share IDs with discovered ones become visible (see probeOwnership).
  let probing = false
  let probeSeen: ReturnType<typeof selectCandidates> | undefined
  let ownershipStale = false
  // Folds that happen while this plugin reloads the host are its own; others are external.
  let selfReloads = 0
  // True when a provider disappeared on a fold while the host still held injected models;
  // the next refresh/action reloads the host without stale injections before returning.
  let hostFoldStale = false

  const lifetime = new AbortController()
  let queue: Promise<unknown> = Promise.resolve()
  // Interactive settings writes use their own lane so they never wait behind a slow endpoint
  // discovery or a status settle; they only serialize with each other.
  let settingsQueue: Promise<unknown> = Promise.resolve()
  // Main mutations run one at a time; refresh tasks run up to REFRESH_WORKERS in parallel and
  // queue the rest, while never overlapping main mutations or each other's host reloads.
  const laneQueue: Array<{ readonly lane: "main" | "refresh"; readonly start: () => void }> = []
  let activeMain = 0
  let activeRefresh = 0
  const background = new Set<Promise<unknown>>()
  // Detached startup refreshes that already have cached models to show; tracked separately
  // from the main queue so status/mutations never wait for a slow endpoint.
  const startupTasks = new Set<Promise<void>>()
  const startupControllers = new Map<AbortController, readonly string[]>()
  // One-shot window after a detached startup refresh begins where settled status waits for it.
  let startupWaitUntil = 0
  let flags: Reconcile = { reload: false, integrations: false, discover: false, verify: false, pending: false, ownership: false }
  let timer: ReturnType<typeof setTimeout> | undefined
  let followUp: ReturnType<typeof setTimeout> | undefined
  // Secret-free account metadata cached for synchronous status(); refreshed during reconcile/RPC.
  let accountCache = new Map<string, readonly ProviderAccount[]>()
  let accountCacheAt = 0
  // Account removals hidden locally when OpenCode's plugin API cannot delete credentials.
  const localHiddenAccounts = new Set<string>()
  const HIDDEN_ACCOUNTS_KEY = "hiddenAccounts"
  // One timer per provider with `autoRefresh: true`; never a global poll.
  const autoTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const attemptKey = (candidate: Candidate) => `${candidate.id}\n${candidate.source}`

  function link(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
  }

  function releaseLane(lane: "main" | "refresh"): void {
    if (lane === "main") activeMain = Math.max(0, activeMain - 1)
    else activeRefresh = Math.max(0, activeRefresh - 1)
    pumpLaneQueue()
  }

  function pumpLaneQueue(): void {
    while (laneQueue.length > 0) {
      if (activeMain > 0) return
      const next = laneQueue[0]
      if (next.lane === "refresh") {
        if (activeRefresh >= REFRESH_WORKERS) return
        laneQueue.shift()
        activeRefresh++
        next.start()
        continue
      }
      // A main mutation waits for running refreshes to finish first.
      if (activeRefresh > 0) return
      laneQueue.shift()
      activeMain++
      next.start()
      return
    }
  }

  /** Runs work on a lane with cancellation semantics shared by main and refresh tasks. */
  function scheduleLane<T>(signal: AbortSignal, run: () => Promise<T>, cancelled: () => T, lane: "main" | "refresh"): Promise<T> {
    const result = new Promise<T>((resolve, reject) => {
      const start = () => {
        if (signal.aborted) {
          resolve(cancelled())
          releaseLane(lane)
          return
        }
        let work: Promise<T>
        try {
          work = run()
        } catch (error) {
          if (signal.aborted || error instanceof CancelledError) resolve(cancelled())
          else reject(error)
          releaseLane(lane)
          return
        }
        work.then(resolve, (error: unknown) => {
          if (signal.aborted || error instanceof CancelledError) resolve(cancelled())
          else reject(error)
        }).finally(() => releaseLane(lane))
      }
      laneQueue.push({ lane, start })
      pumpLaneQueue()
    })
    // Tracks every task scheduled so far for settledStatus() and dispose().
    queue = Promise.allSettled([queue, result]).then(() => undefined)
    return result
  }

  /** Runs operations one at a time. Work that is cancelled before or while running settles via `cancelled`. */
  function serialize<T>(signal: AbortSignal, run: () => Promise<T>, cancelled: () => T): Promise<T> {
    return scheduleLane(signal, run, cancelled, "main")
  }

  /** Runs refresh tasks with up to REFRESH_WORKERS in flight; extras queue in order. */
  function serializeRefresh<T>(signal: AbortSignal, run: () => Promise<T>, cancelled: () => T): Promise<T> {
    return scheduleLane(signal, run, cancelled, "refresh")
  }

  /** Same cancellation semantics as `serialize`, on the settings-only lane. */
  function serializeSettings<T>(signal: AbortSignal, run: () => Promise<T>, cancelled: () => T): Promise<T> {
    const start = () => (signal.aborted ? cancelled() : run())
    const next = settingsQueue.then(start, start).catch((error: unknown) => {
      if (signal.aborted || error instanceof CancelledError) return cancelled()
      throw error
    })
    settingsQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    background.add(promise)
    promise.then(
      () => background.delete(promise),
      () => background.delete(promise),
    )
    return promise
  }

  function explicitModels(id: string, record: ProviderRecord): boolean {
    const ours = injected.get(id)
    for (const modelID of record.models.keys()) if (!ours?.has(modelID)) return true
    return false
  }

  /** True when every non-injected host model for the provider comes from the built-in catalog. */
  function hostModelsAreCatalogOnly(id: string, record: ProviderRecord): boolean {
    const ours = injected.get(id)
    let found = false
    for (const modelID of record.models.keys()) {
      if (!ours?.has(modelID)) {
        found = true
        break
      }
    }
    if (!found) return false
    const catalog = catalogProviderModelIDs(id)
    if (!catalog || catalog.size === 0) return false
    for (const modelID of record.models.keys()) {
      if (ours?.has(modelID)) continue
      if (!catalog.has(normalizeModelId(modelID))) return false
    }
    return true
  }

  function selectCandidates(records: readonly ProviderRecord[]) {
    const next = new Map<string, Candidate>()
    const known = new Map<string, Fact>()
    // Config models only opt a provider out when the global config actually declares them;
    // `models: {}` (or no models key) means a provider stays eligible even if OpenCode already
    // carries models for it (for example from an earlier discovery or its own catalog).
    const configuredModels = readConfiguredModelsSync(resolveGlobalConfigDir())
    configuredProviderIds = new Set(configuredModels.keys())
    for (const record of records) {
      const id = record.provider.id as string
      // OpenCode 2.5's built-in catalog registers hundreds of providers as `auto` (and disabled
      // ones are off): only enabled providers are configured and eligible for our discovery.
      const activation = record.provider.activation as string | undefined
      if (activation !== undefined && activation !== "enabled") continue
      const baseURL = stringSetting(record.provider.settings, "baseURL")
      const integrationID = (record.provider.integrationID as string | undefined) ?? id
      const settingsKey = stringSetting(record.provider.settings, "apiKey")
      const pkg = record.provider.package
      const displayName = typeof record.provider.name === "string" && record.provider.name.length > 0 ? record.provider.name : undefined
      known.set(id, {
        id,
        ...(displayName ? { name: displayName } : {}),
        integrationID,
        ...(baseURL ? { baseURL } : {}),
        ...(pkg ? { package: pkg } : {}),
        ...(settingsKey ? { settingsKey } : {}),
        ...(record.provider.integrationID ? { linked: true } : {}),
      })
      const opt = providerOptions(options, optionOverrides, id)
      if (opt?.discover === false) continue
      if (!baseURL || !isHttpUrl(baseURL)) continue
      if (!COMPATIBLE_PACKAGES.has(record.provider.package ?? "")) continue
      if (opt?.discover !== true) {
        if (NATIVE_DISCOVERY.has(id)) continue
        // Explicit config models (or source models from another config layer) mean the user
        // owns the inventory. A provider with an empty models map in the global config file
        // stays eligible even when the host already has models attached to it.
        const configured = configuredModels.get(id)
        const ownsInventory =
          configured === "explicit"
            ? true
            : configured === "empty"
              ? false
              : configured === "missing" && hostModelsAreCatalogOnly(id, record)
                ? false
                : explicitModels(id, record)
        if (ownsInventory) continue
      }
      next.set(id, {
        id,
        ...(displayName ? { name: displayName } : {}),
        baseURL,
        integrationID,
        ...(settingsKey ? { settingsKey } : {}),
        displayStyle: opt?.displayStyle ?? options.displayStyle,
        style: styleOf(id, record.provider.package, options),
        ...(record.provider.package ? { package: record.provider.package } : {}),
        ...(opt?.modelPrefix ? { modelPrefix: opt.modelPrefix } : {}),
        source: sourceOf(baseURL, record.provider.package, integrationID),
      })
    }
    return { next, known }
  }

  /** Remembers a provider's discovered models on disk so they survive restarts and outages. */
  function remember(id: string, entry: Inventory) {
    const cached: CachedInventory = {
      source: entry.source,
      credential: entry.credential,
      baseURL: entry.baseURL,
      models: [...entry.models],
      refreshedAt: entry.refreshedAt,
    }
    cachedInventories.set(id, cached)
    writeCachedInventory(id, cached)
  }

  /** Default whole-request timeout for managed providers unless their config sets one. */
  function applyProviderTimeout(provider: { settings?: Record<string, unknown> }): void {
    const timeoutMs = requestTimeoutSeconds * 1000
    const settings = isRecord(provider.settings) ? provider.settings : {}
    if (settings.timeout !== undefined) return
    provider.settings = { ...settings, timeout: timeoutMs }
  }

  /** Records the sources whose cached inventory the next plugin generation may reuse once. */
  function noteSettingsSaved() {
    const sources = new Set<string>()
    for (const candidate of candidates.values()) sources.add(candidate.source)
    for (const added of pending.values()) sources.add(added.source)
    markSettingsSaved(sources)
  }

  /** Forgets everything derived from a provider's previous source or connection. */
  function drop(id: string) {
    inventory.delete(id)
    lastErrors.delete(id)
    cachedInventories.delete(id)
    removeCachedInventory(id)
    discoveryStamps.delete(id)
    for (const key of [...attempted]) if (key.startsWith(`${id}\n`)) attempted.delete(key)
  }

  function retirePending(id: string) {
    pending.delete(id)
    drop(id)
  }

  /** Provider transform body. Must never throw: a throwing transform disables the plugin. */
  function transformProviders(editor: ProviderEditor) {
    const next = new Map<string, Set<string>>()
    try {
      if (lifetime.signal.aborted) return
      // The ownership probe folds without any injection to see what config alone provides.
      if (probing) {
        injected = next
        return
      }
      for (const [id, entry] of inventory) {
        // Each provider/model injection is isolated: one bad entry never hides every model.
        try {
          const added = pending.get(id)
          if (added) {
            if (added.source !== entry.source) continue
            editor.update(id, (provider) => {
              if (!provider.package) provider.package = NATIVE_PACKAGE
              if (!stringSetting(provider.settings, "baseURL")) provider.settings = { ...provider.settings, baseURL: added.baseURL }
              provider.activation = "enabled"
              applyProviderTimeout(provider as { settings?: Record<string, unknown> })
            })
          } else {
            // Inventory is only ever replayed into the exact source that produced it. Derive
            // the source from the live host record when `candidates` is one fold behind.
            const known = candidates.get(id)
            if (known?.source !== entry.source) {
              const record = editor.get(id)
              const liveBase = stringSetting(record?.provider.settings, "baseURL")
              const liveIntegration = (record?.provider.integrationID as string | undefined) ?? id
              const liveSource = liveBase
                ? sourceOf(liveBase, record?.provider.package, liveIntegration)
                : undefined
              if (liveSource !== entry.source) continue
            }
            editor.update(id, (provider) => {
              if (!provider.package) provider.package = NATIVE_PACKAGE
              applyProviderTimeout(provider as { settings?: Record<string, unknown> })
            })
          }
          // The fold replays from initial state on every reload, so models missing from the
          // latest successful discovery are simply never re-added. Explicit config models and
          // late config model overrides keep their precedence. A `modelPrefix` option injects
          // under a provider-unique ID (`<prefix>-<id>`) while `modelID` keeps the real
          // upstream ID, so duplicate model IDs from different providers all show up in the
          // picker and requests still send the real name.
          const prefix = providerOptions(options, optionOverrides, id)?.modelPrefix
          const ids = new Set<string>()
          for (const model of entry.models) {
            const key = prefix ? `${prefix}-${model.id}` : model.id
            try {
              const preference = modelThinkingPreference(options, optionOverrides, id, key)
              const limit = modelLimitOverride(options, optionOverrides, id, key)
              editor.models.update(id, key, (draft) => {
                applyNativeModel(draft, model, { preference })
                applyLimitOverrides(draft, limit)
              })
              ids.add(key)
            } catch {
              // Skip one malformed model; the rest of the provider still injects.
            }
          }
          next.set(id, ids)
        } catch {
          // Skip one failing provider; other providers still inject.
        }
      }
      // Apply the configured request timeout to managed providers even when their inventory is empty.
      for (const id of new Set([...candidates.keys(), ...pending.keys()])) {
        if (!editor.get(id) || injected.has(id)) continue
        try {
          editor.update(id, (provider) => applyProviderTimeout(provider as { settings?: Record<string, unknown> }))
        } catch {
          // Best effort; the default is reapplied on the next fold.
        }
      }
    } catch {
      // Keep the host's fold intact; status() surfaces discovery failures instead.
    }
    injected = next
  }

  function statusProviderIds(): string[] {
    const ids = new Set([...candidates.keys(), ...pending.keys()])
    for (const [id, fact] of facts) if (fact.baseURL && (!fact.linked || configuredProviderIds.has(id))) ids.add(id)
    return [...ids].sort()
  }

  async function hiddenAccountIds(): Promise<Set<string>> {
    const hidden = new Set<string>(localHiddenAccounts)
    try {
      const value = await host.storage?.get(HIDDEN_ACCOUNTS_KEY)
      if (Array.isArray(value)) for (const item of value) if (typeof item === "string") hidden.add(item)
    } catch {
      // Storage is optional; local state still hides the account for this session.
    }
    return hidden
  }

  async function hideAccount(credentialID: string): Promise<void> {
    localHiddenAccounts.add(credentialID)
    const hidden = await hiddenAccountIds()
    hidden.add(credentialID)
    try {
      await host.storage?.set(HIDDEN_ACCOUNTS_KEY, [...hidden])
    } catch {
      // In-memory hiding still works when storage is unavailable.
    }
  }

  function accountMethod(raw: unknown): ProviderAccount["method"] {
    return raw === "oauth" || raw === "external" || raw === "env" ? raw : "key"
  }

  /** Lists stored accounts for the provider's integration, without secrets. */
  async function listAccounts(integrationID: string): Promise<ProviderAccount[]> {
    const hidden = await hiddenAccountIds()
    let info: unknown
    try {
      const result = await host.integration.get({ integrationID })
      info = isRecord(result) && isRecord(result.data) ? result.data : result
    } catch {
      return []
    }
    const connections = isRecord(info) && Array.isArray(info.connections) ? info.connections : []
    let activeConnection: unknown
    try {
      activeConnection = await host.integration.connection.active(integrationID)
    } catch {
      activeConnection = undefined
    }
    const activeID =
      isRecord(activeConnection) && activeConnection.type === "credential" && typeof activeConnection.id === "string"
        ? activeConnection.id
        : undefined
    const activeEnv =
      isRecord(activeConnection) && activeConnection.type === "env" && typeof activeConnection.name === "string"
        ? activeConnection.name
        : undefined
    const accounts: ProviderAccount[] = []
    const seen = new Set<string>()
    for (const connection of connections) {
      if (!isRecord(connection)) continue
      if (connection.type === "credential" && typeof connection.id === "string") {
        if (hidden.has(connection.id) || seen.has(connection.id)) continue
        seen.add(connection.id)
        const method = accountMethod(connection.method)
        const label = typeof connection.label === "string" && connection.label.trim() ? connection.label.trim() : "API key"
        accounts.push({
          id: connection.id,
          label,
          method: method === "env" ? "key" : method,
          active: activeID === connection.id,
        })
      } else if (connection.type === "env" && typeof connection.name === "string") {
        const active = activeEnv === connection.name
        if (!active && !process.env[connection.name]) continue
        const id = `env:${connection.name}`
        if (seen.has(id)) continue
        seen.add(id)
        accounts.push({ id, label: `Environment: ${connection.name}`, method: "env", active })
      }
    }
    return accounts
  }

  function integrationIdOf(id: string): string {
    return candidates.get(id)?.integrationID ?? facts.get(id)?.integrationID ?? id
  }

  async function refreshAccountCache(force = true): Promise<void> {
    if (!force && accountCacheAt > 0 && Date.now() - accountCacheAt < ACCOUNT_CACHE_TTL) return
    const next = new Map<string, readonly ProviderAccount[]>()
    const ids = statusProviderIds()
    const entries = await Promise.all(
      ids.map(async (id) => ({ id, accounts: await listAccounts(integrationIdOf(id)) })),
    )
    for (const { id, accounts } of entries) {
      if (accounts.length > 0) next.set(id, accounts)
    }
    accountCache = next
    accountCacheAt = Date.now()
  }

  function detailFromInfo(model: {
    readonly id: unknown
    readonly name: unknown
    readonly type?: unknown
    readonly variants?: readonly { readonly id: unknown; readonly settings?: unknown }[]
    readonly limit?: { readonly context?: unknown; readonly input?: unknown; readonly output?: unknown }
    readonly capabilities?: { readonly input?: readonly unknown[]; readonly tools?: unknown }
  }): ModelDetail {
    // OpenCode's runtime defaults a missing type to chat; unknown custom types stay omitted
    // (the RPC schema/UI only knows the standard OpenCode kinds).
    const type = model.type === undefined ? "chat" : isModelType(model.type) ? model.type : undefined
    const efforts: string[] = []
    let toggle = false
    let sawThinking = false
    for (const variant of model.variants ?? []) {
      const id = String(variant.id)
      const settings = (typeof variant.settings === "object" && variant.settings !== null ? variant.settings : {}) as Record<string, unknown>
      if (id === "on" || id === "off") {
        toggle = true
        sawThinking = true
        continue
      }
      if (typeof settings.reasoningEffort === "string" || typeof settings.effort === "string") {
        sawThinking = true
        efforts.push(id)
      }
    }
    const uniqueEfforts = [...new Set(efforts)]
    const thinking =
      sawThinking && (toggle || uniqueEfforts.length > 0)
        ? { toggle: toggle || uniqueEfforts.length > 0, efforts: uniqueEfforts }
        : undefined
    const context = typeof model.limit?.context === "number" ? model.limit.context : undefined
    const inputLimit = typeof model.limit?.input === "number" ? model.limit.input : undefined
    const output = typeof model.limit?.output === "number" ? model.limit.output : undefined
    const input = Array.isArray(model.capabilities?.input) ? model.capabilities.input.map((value) => String(value)) : []
    return {
      id: String(model.id),
      name: String(model.name),
      ...(type !== undefined ? { type } : {}),
      ...(context !== undefined && Number.isFinite(context) && context >= 0 ? { context } : {}),
      ...(inputLimit !== undefined && Number.isFinite(inputLimit) && inputLimit >= 0 ? { inputLimit } : {}),
      ...(output !== undefined && Number.isFinite(output) && output >= 0 ? { output } : {}),
      input,
      tools: model.capabilities?.tools === true,
      ...(thinking ? { reasoning: true, thinking } : {}),
    }
  }

  function detailFromNative(
    id: string,
    model: NativeModel,
    preference: ThinkingPreference | undefined,
    limit: ModelLimitOverride | undefined,
  ): ModelDetail {
    const context = limit?.context ?? model.limit.context
    const inputLimit = limit?.input ?? model.limit.input
    const output = limit?.output ?? model.limit.output
    return {
      id,
      name: model.name,
      type: model.type,
      context,
      ...(inputLimit !== undefined ? { inputLimit } : {}),
      output,
      input: [...model.capabilities.input],
      tools: model.capabilities.tools,
      ...(model.reasoning === true ? { reasoning: true } : {}),
      ...(model.thinking ? { thinking: { toggle: model.thinking.toggle, efforts: [...model.thinking.efforts] } } : {}),
      ...(preference ? { preference: { ...preference } } : {}),
    }
  }

  /** Applies saved thinking choices to config-owned models and snapshots them for status(). */
  function syncModelPreferences(editor: ModelEditor) {
    const ids = new Set(statusProviderIds())
    for (const id of [...customModels.keys()]) if (!ids.has(id)) customModels.delete(id)
    for (const id of ids) {
      const prefModels = providerOptions(options, optionOverrides, id)?.models
      if (prefModels && Object.keys(prefModels).length > 0) {
        for (const model of editor.list(id)) {
          const modelID = String(model.id)
          const preference = prefModels[modelID]?.thinking
          const limit = prefModels[modelID]?.limit
          if (preference || limit) {
            editor.update(id, modelID, (draft) => {
              if (preference) applyThinkingPreference(draft, preference)
              if (limit) applyLimitOverrides(draft, limit)
            })
          }
        }
      }
      const entry = inventory.get(id)
      const prefix = providerOptions(options, optionOverrides, id)?.modelPrefix
      const injectedKeys = new Set((entry?.models ?? []).map((model) => (prefix ? `${prefix}-${model.id}` : model.id)))
      const derivedKeys = new Set<string>()
      for (const override of sessionOverrides.values()) if (override.providerID === id) derivedKeys.add(override.id)
      const own = editor
        .list(id)
        .filter((model) => !injectedKeys.has(String(model.id)) && !derivedKeys.has(String(model.id)))
        .map((model) => detailFromInfo(model))
      if (own.length > 0) customModels.set(id, own)
      else customModels.delete(id)
    }
  }

  /** Adds derived catalog entries for active per-session context overrides. */
  function applyDerivedModels(editor: ModelEditor) {
    for (const override of sessionOverrides.values()) {
      try {
        const base = editor.get(override.providerID, override.baseID)
        if (!base) continue
        const source = JSON.parse(JSON.stringify(base)) as Record<string, unknown>
        const baseLimit = isRecord(source.limit) ? source.limit : undefined
        const baseContext = baseLimit && typeof baseLimit.context === "number" && baseLimit.context > 0 ? baseLimit.context : 128_000
        const baseOutput = baseLimit && typeof baseLimit.output === "number" && baseLimit.output > 0 ? baseLimit.output : 4096
        const baseName = typeof source.name === "string" && source.name.length > 0 ? source.name : override.baseID
        const limit = contextOverrideLimit({ context: baseContext, output: baseOutput }, override.context)
        editor.update(override.providerID, override.id, (draft) => {
          Object.assign(draft, source, {
            id: override.id,
            modelID: typeof source.modelID === "string" && source.modelID.length > 0 ? source.modelID : override.baseID,
            providerID: override.providerID,
            name: `${baseName} · ${formatTokens(override.context)} ctx`,
            limit,
          })
        })
      } catch {
        // A derived entry is best effort; the session keeps its model if this fails.
      }
    }
  }

  /** Model transform: observation plus derived per-session context entries. */
  function observeModels(editor: ModelEditor) {
    try {
      if (lifetime.signal.aborted) return
      applyDerivedModels(editor)
      const selected = selectCandidates(editor.provider.list())
      if (probing) {
        probeSeen = selected
        return
      }
      const { next, known } = selected
      const external = selfReloads === 0
      const previous = candidates
      candidates = next
      facts = known
      observed = true
      for (const id of next.keys()) {
        for (const model of editor.list(id)) {
          const modelID = String(model.id)
          if (parseDerivedContextModelID(modelID) !== undefined) continue
          const limit = model.limit
          modelCatalog.set(catalogKey(id, modelID), {
            name: String(model.name ?? modelID),
            limit: {
              context: typeof limit?.context === "number" && limit.context > 0 ? limit.context : 128_000,
              ...(typeof limit?.input === "number" && limit.input > 0 ? { input: limit.input } : {}),
              output: typeof limit?.output === "number" && limit.output > 0 ? limit.output : 4096,
            },
          })
        }
      }
      const patch: Partial<Reconcile> = {}
      for (const [id, before] of previous) {
        const now = next.get(id)
        if (now && now.source === before.source) continue
        // Removed, ineligible, or a different source (URL, package, integration): never reuse.
        const hadInventory = inventory.has(id)
        if (pending.has(id)) retirePending(id)
        else drop(id)
        if (!now && hadInventory) hostFoldStale = true
        if (prepared.get(id)?.source !== now?.source) prepared.delete(id)
        patch.reload = true
      }
      // New candidates only need their integration methods (legacy env / key) registered
      // before discovery resolves the connection execution will use; the provider/model
      // folds happen once, after discovery, unless cached models are ready to inject.
      for (const [id, entry] of [...prepared]) {
        const candidate = next.get(id)
        if (candidate?.source !== entry.source || inventory.has(id)) continue
        prepared.delete(id)
        inventory.set(id, entry)
        remember(id, entry)
        attempted.add(attemptKey(candidate))
        patch.reload = true
      }
      // Replay the last fetched models for matching providers right away, so new chats and
      // outages still show them; startup discovery then refreshes or keeps them on failure.
      for (const candidate of next.values()) {
        if (inventory.has(candidate.id) || pending.has(candidate.id)) continue
        const saved = cachedInventories.get(candidate.id)
        if (saved === undefined || saved.source !== candidate.source) continue
        inventory.set(candidate.id, {
          source: saved.source,
          credential: saved.credential,
          baseURL: saved.baseURL,
          models: saved.models,
          refreshedAt: saved.refreshedAt,
        })
        patch.reload = true
      }
      for (const [id, added] of pending) {
        // Config overrode the session addition (explicit models, other package or URL).
        if (next.get(id)?.source !== added.source) {
          retirePending(id)
          patch.reload = true
        }
      }
      for (const id of next.keys()) if (!previous.has(id)) patch.integrations = true
      for (const candidate of next.values()) if (!attempted.has(attemptKey(candidate))) patch.discover = true
      if (external && inventory.size > 0) patch.verify = true
      if (external && pending.size > 0) patch.pending = true
      // Config may now define models with the same IDs this plugin injects; only a fold without
      // the injections can tell (ID subtraction cannot). A first fold that injected nothing
      // needs no probe: candidate selection already saw the config's real models.
      if (external && injected.size > 0 && needsOwnershipProbe()) {
        ownershipStale = true
        patch.ownership = true
      }
      syncModelPreferences(editor)
      syncAutoRefresh()
      if (Object.keys(patch).length > 0) scheduleReconcile(patch)
    } catch {
      // See transformProviders.
    }
  }

  /** Ensures providers we manage expose key (and legacy env) connection methods. */
  function transformIntegrations(editor: IntegrationEditor) {
    try {
      if (lifetime.signal.aborted) return
      const ids = new Set([...candidates.keys(), ...pending.keys()])
      for (const id of ids) {
        const integrationID = candidates.get(id)?.integrationID ?? id
        const methods = editor.method.list(integrationID)
        if (!editor.get(integrationID) || !methods.some((method) => method.type === "key")) {
          editor.method.update({ integrationID, method: { type: "key", label: "API key" } })
        }
        if (!methods.some((method) => method.type === "env")) {
          editor.method.update({ integrationID, method: { type: "env", names: [legacyEnvName(id)] } })
        }
      }
    } catch {
      // See transformProviders.
    }
  }

  function scheduleReconcile(patch: Partial<Reconcile>) {
    if (lifetime.signal.aborted) return
    flags = {
      reload: flags.reload || patch.reload === true,
      integrations: flags.integrations || patch.integrations === true,
      discover: flags.discover || patch.discover === true,
      verify: flags.verify || patch.verify === true,
      pending: flags.pending || patch.pending === true,
      ownership: flags.ownership || patch.ownership === true,
    }
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      const run = flags
      flags = { reload: false, integrations: false, discover: false, verify: false, pending: false, ownership: false }
      void track(serialize(lifetime.signal, () => reconcile(run), () => undefined)).catch(() => undefined)
    }, 0)
  }

  async function reconcile(run: Reconcile) {
    const signal = lifetime.signal
    let reload = run.reload
    if (run.pending && pending.size > 0) reload = (await checkPendingConfig(signal)) || reload
    if (run.verify) reload = (await verifyConnections(signal)) || reload
    if (reload) await reloadHost(signal)
    else if (run.integrations) await reloadIntegrations(signal)
    await ensureOwnership(signal)
    // `run.discover` is informational here: reconcile always attempts unattempted candidates
    // (config/credential changes clear attempts) while cached providers refresh detached.
    await refreshLocked({ unattempted: true }, signal)
  }

  async function withSelfReload(run: () => Promise<void>) {
    selfReloads++
    try {
      await run()
    } finally {
      selfReloads--
    }
  }

  async function reloadHost(signal: AbortSignal) {
    checkpoint(signal)
    hostFoldStale = false
    await withSelfReload(async () => {
      await host.integration.reload()
      checkpoint(signal)
      await host.provider.reload()
      checkpoint(signal)
      await host.model.reload()
      checkpoint(signal)
    })
  }

  /** Cheap integration-only reload: registers connection methods for new providers. */
  async function reloadIntegrations(signal: AbortSignal) {
    checkpoint(signal)
    await withSelfReload(async () => {
      await host.integration.reload()
      checkpoint(signal)
    })
  }

  /** Model-only reload: refreshes provider/model records without re-folding integrations. */
  async function reloadModels(signal: AbortSignal) {
    checkpoint(signal)
    hostFoldStale = false
    await withSelfReload(async () => {
      await host.provider.reload()
      checkpoint(signal)
      await host.model.reload()
      checkpoint(signal)
    })
  }

  // Host calls take no AbortSignal: an effect already issued completes; cancellation is
  // checked after every awaited effect so nothing further is started.
  async function ensureObserved(signal: AbortSignal) {
    if (observed) return
    checkpoint(signal)
    await withSelfReload(async () => {
      await host.provider.reload()
      checkpoint(signal)
      await host.model.reload()
      checkpoint(signal)
      if (!observed) await host.model.list()
      checkpoint(signal)
    })
  }

  function providerKnown(id: string): boolean {
    return facts.has(id) || candidates.has(id) || pending.has(id) || inventory.has(id) || lastErrors.has(id)
  }

  function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener("abort", done, { once: true })
    })
  }

  /**
   * Waits briefly for a provider to appear in the host fold. A config save hot-reloads the
   * plugin; an RPC that lands on the freshly loaded generation just before its first fold
   * would otherwise be rejected as unknown even though the provider is configured.
   */
  async function waitForProvider(id: string, signal: AbortSignal, configFallback = true): Promise<boolean> {
    await ensureObserved(signal)
    await ensureOwnership(signal)
    if (providerKnown(id)) return true
    if (configFallback) {
      // A config-save hot reload creates a fresh plugin generation whose host fold may still be
      // settling. The provider is already present in the global config, so accept it right
      // away instead of stalling the RPC behind the startup wait.
      try {
        const file = await readProviders(resolveGlobalConfigDir())
        if (Object.prototype.hasOwnProperty.call(file, id)) return true
      } catch {
        // Treat unreadable config as unknown.
      }
    }
    // A completed fold with other known providers proves this provider is genuinely unknown.
    if (facts.size > 0 || candidates.size > 0 || inventory.size > 0) return false
    for (let attempt = 0; attempt < 12 && !signal.aborted; attempt++) {
      await abortableDelay(50, signal)
      if (signal.aborted) break
      if (providerKnown(id)) {
        await ensureOwnership(signal)
        return true
      }
      if (attempt === 3 || attempt === 7) {
        await withSelfReload(async () => {
          await host.provider.reload()
          checkpoint(signal)
          await host.model.reload()
          checkpoint(signal)
          if (!observed) await host.model.list()
          checkpoint(signal)
        })
        if (providerKnown(id)) {
          await ensureOwnership(signal)
          return true
        }
      }
    }
    if (providerKnown(id)) {
      await ensureOwnership(signal)
      return true
    }
    return false
  }

  /**
   * Session additions are retired as soon as the authoritative global config no longer
   * contains exactly what was written (deleted, other URL/package, explicit models).
   */
  async function checkPendingConfig(signal: AbortSignal): Promise<boolean> {
    let file: Record<string, unknown>
    try {
      file = await readProviders(resolveGlobalConfigDir())
    } catch {
      return false // Malformed mid-edit: decide on the next fold.
    }
    checkpoint(signal)
    let retired = false
    for (const [id, added] of [...pending]) {
      const entry = file[id]
      const settings = isRecord(entry) ? entry.settings : undefined
      const baseURL = stringSetting(settings, "baseURL")
      const pkg = isRecord(entry) && typeof entry.package === "string" ? entry.package : ""
      const models = isRecord(entry) && isRecord(entry.models) ? Object.keys(entry.models).length : 0
      const same =
        isRecord(entry) &&
        baseURL !== undefined &&
        normalizeBaseURL(baseURL) === added.baseURL &&
        COMPATIBLE_PACKAGES.has(pkg) &&
        (models === 0 || providerOptions(options, optionOverrides, id)?.discover === true)
      if (!same) {
        retirePending(id)
        retired = true
      }
    }
    return retired
  }

  /** Whether any injected provider's ownership depends on what config alone defines. */
  function needsOwnershipProbe(): boolean {
    if (pending.size > 0) return true
    for (const id of inventory.keys()) if (providerOptions(options, optionOverrides, id)?.discover !== true) return true
    return false
  }

  /** Runs the ownership probe if an external fold happened since the last one. */
  async function ensureOwnership(signal: AbortSignal, modelsOnly = false) {
    if (!ownershipStale) return
    if (!needsOwnershipProbe()) {
      ownershipStale = false
      return
    }
    await probeOwnership(signal, undefined, modelsOnly)
  }

  /**
   * Folds once without any injection: what remains is what the host's merged config (all
   * layers) and catalog define. A provider that is then ineligible (explicit models, even with
   * IDs this plugin discovered; other URL/package) is owned by config: its inventory is retired.
   * Session additions the config now supplies with the same source are acknowledged. Then the
   * remaining injections are restored. Until that second reload lands, managed models are
   * briefly absent from the host's lists. `decide` runs right after the injection-free fold is
   * applied, before the restoring reload, and with injections still off: a fold that lands during
   * its awaits is then another injection-free observation, never one where this plugin's injected
   * IDs hide explicit config models. `decide` calls `refresh` after each await to apply the latest
   * such fold before re-validating; one landing after `decide` is applied before injections return.
   */
  async function probeOwnership(
    signal: AbortSignal,
    decide?: (refresh: () => void) => Promise<void>,
    modelsOnly = false,
  ) {
    checkpoint(signal)
    ownershipStale = false
    probeSeen = undefined
    probing = true
    let applied: ReturnType<typeof selectCandidates> | undefined
    const reload = () => (modelsOnly ? reloadModels(signal) : reloadHost(signal))
    const refresh = () => {
      const seen = probeSeen as ReturnType<typeof selectCandidates> | undefined
      if (!seen || seen === applied) return
      applied = seen
      applyProbe(seen)
    }
    let failure: unknown
    try {
      await reload()
      refresh()
      // Without an observed fold, ownership could not be established: `decide` must fail closed.
      if (decide) await decide(refresh)
      refresh()
    } catch (error) {
      failure = error
    } finally {
      probing = false
    }
    // Always restore the injected models, even when the probe or its decision failed.
    try {
      await reload()
    } catch (error) {
      if (!(error instanceof CancelledError)) {
        hostFoldStale = true
        ownershipStale = true
        scheduleReconcile({ reload: true })
      }
      if (failure === undefined) throw error
    }
    if (failure !== undefined) throw failure
  }

  function applyProbe(seen: ReturnType<typeof selectCandidates>) {
    const merged = new Map(seen.next)
    const mergedFacts = new Map(seen.known)
    for (const [id, added] of [...pending]) {
      if (seen.next.get(id)?.source === added.source) pending.delete(id)
      else if (seen.known.has(id)) retirePending(id)
      else {
        // Not in config yet: still a session addition.
        const candidate = candidates.get(id)
        const fact = facts.get(id)
        if (candidate) merged.set(id, candidate)
        if (fact) mergedFacts.set(id, fact)
      }
    }
    for (const [id, entry] of [...inventory]) {
      if (!pending.has(id) && merged.get(id)?.source !== entry.source) drop(id)
    }
    for (const id of [...prepared.keys()]) if (seen.known.has(id) && !seen.next.has(id)) prepared.delete(id)
    candidates = merged
    facts = mergedFacts
  }

  /**
   * Re-checks inventory produced by a previous connection. A changed active connection schedules
   * a fresh discovery for the provider, but the previous models stay visible until a later
   * successful refresh replaces them (a failed refresh or outage never clears model IDs).
   */
  async function verifyConnections(signal: AbortSignal): Promise<boolean> {
    for (const [id, entry] of [...inventory]) {
      const candidate = candidates.get(id)
      if (!candidate) continue
      let identity: string
      try {
        identity = await credentialIdentity(candidate)
      } catch {
        // A transient host read failure is not a connection change: keep trying nothing new.
        continue
      }
      checkpoint(signal)
      if (inventory.get(id) !== entry || identity === entry.credential) continue
      for (const key of [...attempted]) if (key.startsWith(`${id}\n`)) attempted.delete(key)
    }
    return false
  }

  /**
   * Identity of the credential OpenCode execution would use for a provider (2.0.21 model
   * resolver): the integration's active connection (newest stored credential, then env
   * methods), and only without one the configured `settings.apiKey`.
   */
  async function credentialIdentity(target: CredentialTarget): Promise<string> {
    let connection
    try {
      connection = await host.integration.connection.active(target.integrationID)
    } catch {
      throw new SafeError(`could not read the active connection for ${target.id}`, "credential")
    }
    if (connection?.type === "credential") return `credential:${connection.id}`
    if (connection?.type === "env") return `env:${connection.name}:${fingerprint(process.env[connection.name])}`
    if (target.settingsKey) return `settings:${fingerprint(target.settingsKey)}`
    return "none"
  }

  /** The key execution would send for a provider, with its identity. */
  async function executionCredential(target: CredentialTarget): Promise<{ identity: string; key?: string }> {
    const identity = await credentialIdentity(target)
    if (identity.startsWith("credential:") || identity.startsWith("env:")) {
      let credential
      try {
        const connection = await host.integration.connection.active(target.integrationID)
        credential = connection ? await host.integration.connection.resolve(connection) : undefined
      } catch {
        throw new SafeError(`could not resolve the active connection for ${target.id}`, "credential")
      }
      if (credential?.type === "key") return { identity, key: credential.key }
      if (credential) throw new SafeError(`${target.id} uses an OAuth connection, which model discovery does not support`, "credential")
    }
    return { identity, ...(target.settingsKey ? { key: target.settingsKey } : {}) }
  }

  function statusModelDetails(id: string): ModelDetail[] | undefined {
    const entry = inventory.get(id)
    const prefix = providerOptions(options, optionOverrides, id)?.modelPrefix
    const details: ModelDetail[] = []
    const seen = new Set<string>()
    // Config-defined custom models come first so they always keep their own metadata and are
    // never replaced or refreshed by endpoint discovery.
    for (const custom of customModels.get(id) ?? []) {
      if (seen.has(custom.id)) continue
      seen.add(custom.id)
      const preference = modelThinkingPreference(options, optionOverrides, id, custom.id)
      const limit = modelLimitOverride(options, optionOverrides, id, custom.id)
      const next: ModelDetail = {
        ...custom,
        source: "custom",
        ...(preference ? { preference: { ...preference } } : {}),
        ...(limit ? { ...(limit.context !== undefined ? { context: limit.context } : {}), ...(limit.input !== undefined ? { inputLimit: limit.input } : {}), ...(limit.output !== undefined ? { output: limit.output } : {}) } : {}),
      }
      details.push(next)
    }
    for (const model of entry?.models ?? []) {
      const effectiveID = prefix ? `${prefix}-${model.id}` : model.id
      if (seen.has(effectiveID)) continue
      seen.add(effectiveID)
      details.push({
        ...detailFromNative(
          effectiveID,
          model,
          modelThinkingPreference(options, optionOverrides, id, effectiveID),
          modelLimitOverride(options, optionOverrides, id, effectiveID),
        ),
        source: "discovered",
      })
    }
    return details.length > 0 ? details : undefined
  }

  function status(): ProviderStatus[] {
    const ids = statusProviderIds()
    return ids.map((id) => {
      const entry = inventory.get(id)
      const baseURL = candidates.get(id)?.baseURL ?? pending.get(id)?.baseURL ?? facts.get(id)?.baseURL ?? ""
      const error = lastErrors.get(id)
      const modelDetails = statusModelDetails(id)
      const modelIDs = modelDetails?.map((detail) => detail.id) ?? entry?.models.map((model) => model.id) ?? []
      const accounts = accountCache.get(id)
      const name = facts.get(id)?.name ?? candidates.get(id)?.name
      return {
        id,
        ...(name ? { name } : {}),
        baseURL: baseURL ? displayURL(baseURL) : "",
        models: modelIDs.length,
        modelIDs,
        ...(modelDetails ? { modelDetails } : {}),
        ...(entry ? { refreshedAt: entry.refreshedAt } : {}),
        ...(error !== undefined ? { lastError: error } : {}),
        ...(pending.has(id) ? { pending: true } : {}),
        ...(autoRefreshEnabled(options, optionOverrides, id) ? { autoRefresh: true } : {}),
        ...(accounts && accounts.length > 0 ? { accounts } : {}),
      }
    })
  }

  async function discoverCandidate(candidate: Candidate, signal: AbortSignal, timeoutMs = requestTimeoutSeconds * 1000): Promise<Outcome> {
    const secrets = [candidate.settingsKey, ...urlSecrets(candidate.baseURL)]
    let identity: string | undefined
    try {
      const credential = await executionCredential(candidate)
      identity = credential.identity
      secrets.push(credential.key)
      checkpoint(signal)
      const models = toNativeModels(
        await discoverAndEnrich(candidate.baseURL, {
          ...(credential.key ? { apiKey: credential.key } : {}),
          signal,
          displayStyle: candidate.displayStyle,
          style: candidate.style,
          providerID: candidate.id,
          timeoutMs,
          secrets: secrets.filter((value): value is string => !!value),
        }),
        candidate.style,
      )
      return { ok: true, candidate, identity, models }
    } catch (error) {
      if (signal.aborted) throw new CancelledError()
      return { ok: false, candidate, ...(identity ? { identity } : {}), message: safeMessage(error, secrets) }
    }
  }

  /** Marks the newest discovery generation for a provider (invalidates older detached results). */
  function markDiscovery(id: string): number {
    const stamp = ++nextDiscoveryStamp
    discoveryStamps.set(id, stamp)
    return stamp
  }

  /** Stops detached startup refreshes (all of them, or a single-provider batch for a targeted refresh). */
  function cancelStartupDiscovery(providerID?: string): void {
    for (const [controller, ids] of [...startupControllers]) {
      if (providerID === undefined || (ids.length === 1 && ids[0] === providerID)) controller.abort()
    }
  }

  interface AppliedOutcomes {
    readonly warnings: string[]
    readonly errors: string[]
    readonly updated: string[]
    readonly failures: number
    readonly totalModels: number
  }

  /** Applies discovery outcomes with the cache-retention rules shared by refresh and startup. */
  async function applyOutcomes(
    outcomes: readonly Outcome[],
    signal: AbortSignal,
    stamps?: ReadonlyMap<string, number>,
  ): Promise<AppliedOutcomes> {
    const warnings: string[] = []
    const errors: string[] = []
    const updated: string[] = []
    let failures = 0
    let totalModels = 0
    let changed = false
    for (const outcome of outcomes) {
      const { id, source } = outcome.candidate
      if (stamps !== undefined && discoveryStamps.get(id) !== stamps.get(id)) continue
      if (candidates.get(id)?.source !== source) {
        warnings.push(`${id} changed while it was being refreshed; the result was discarded`)
        continue
      }
      const previous = inventory.get(id)
      // Last-good models survive a failed or empty refresh for the same source until a later
      // successful refresh replaces them. A source change (URL/package/integration) is handled
      // during reconciliation, which drops the old source's inventory.
      const sameSource = previous !== undefined && previous.source === source
      const keep = sameSource
      if (previous && !keep && (!outcome.ok || outcome.models.length === 0)) {
        inventory.delete(id)
        changed = true
      }
      const kept = keep ? ` (keeping ${previous.models.length} previous model(s))` : previous ? " (previous models from another source were removed)" : ""
      if (!outcome.ok) {
        failures++
        const message = `Failed to refresh ${id}: ${outcome.message}`
        lastErrors.set(id, message)
        errors.push(`${message}${kept}`)
        continue
      }
      if (outcome.models.length === 0) {
        const message = `${id} returned 0 models`
        lastErrors.set(id, message)
        warnings.push(keep ? `${message} (keeping previous models). Check endpoint status.` : `${message}${kept}`)
        continue
      }
      lastErrors.delete(id)
      const nextEntry: Inventory = {
        source,
        credential: outcome.identity,
        baseURL: outcome.candidate.baseURL,
        models: outcome.models,
        refreshedAt: Date.now(),
      }
      // Same models as before: update the timestamp without another host reload.
      const unchanged = previous !== undefined && sameNativeModels(previous.models, outcome.models)
      inventory.set(id, nextEntry)
      remember(id, nextEntry)
      updated.push(id)
      totalModels += outcome.models.length
      if (!unchanged) changed = true
    }

    if (changed || !injectionsComplete()) {
      await reloadModels(signal)
      // A source change or a config-save generation swap can leave `candidates` one fold
      // behind; one bounded retry makes sure the new model IDs land in the host picker.
      if (!injectionsComplete()) await reloadModels(signal)
    }
    await refreshAccountCache()
    return { warnings, errors, updated, failures, totalModels }
  }

  /**
   * Refreshes providers that already have cached models without holding the main queue or
   * settled status: the cached inventory stays visible immediately, and the fresh result is
   * applied under the serialized lock when the endpoint answers.
   */
  function launchStartupRefresh(selected: readonly Candidate[], signal: AbortSignal): void {
    if (selected.length === 0 || signal.aborted) return
    for (const candidate of selected) attempted.add(attemptKey(candidate))
    const stamps = new Map(selected.map((candidate) => [candidate.id, markDiscovery(candidate.id)]))
    const controller = new AbortController()
    startupControllers.set(controller, selected.map((candidate) => candidate.id))
    startupWaitUntil = Date.now() + STARTUP_STATUS_WAIT_MS
    const taskSignal = AbortSignal.any([signal, controller.signal])
    const timeoutMs = Math.min(requestTimeoutSeconds * 1000, STARTUP_DISCOVERY_TIMEOUT_MS)
    const task = (async () => {
      try {
        const outcomes = await mapWithConcurrency(selected, REFRESH_WORKERS, (candidate) =>
          discoverCandidate(candidate, taskSignal, timeoutMs),
        )
        if (taskSignal.aborted || lifetime.signal.aborted) return
        await serialize(
          lifetime.signal,
          async () => {
            if (taskSignal.aborted || lifetime.signal.aborted) return
            await ensureOwnership(taskSignal, true)
            if (hostFoldStale) await reloadHost(taskSignal)
            await applyOutcomes(outcomes, taskSignal, stamps)
          },
          () => undefined,
        )
      } catch {
        // Startup refresh is best effort; the cached inventory remains available.
      }
    })()
    startupTasks.add(task)
    void track(task)
      .finally(() => {
        startupTasks.delete(task)
        startupControllers.delete(controller)
      })
      .catch(() => undefined)
  }

  /** Waits briefly for detached startup refreshes so fast endpoints still update the first settle. */
  function waitForStartupDiscovery(signal: AbortSignal): Promise<void> {
    const tasks = [...startupTasks]
    if (tasks.length === 0 || signal.aborted) return Promise.resolve()
    // Only the first settle right after startup waits; later status calls return cached models
    // immediately instead of paying the grace window again while a slow endpoint is pending.
    const remaining = startupWaitUntil - Date.now()
    if (remaining <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      let finished = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        signal.removeEventListener("abort", finish)
        resolve()
      }
      timer = setTimeout(finish, remaining)
      timer.unref?.()
      signal.addEventListener("abort", finish, { once: true })
      void Promise.allSettled(tasks).then(finish, finish)
    })
  }

  function emptyRefresh(extra: Partial<RefreshResult> = {}): RefreshResult {
    return { providerCount: 0, totalModels: 0, failures: 0, updatedProviderIds: [], warnings: [], errors: [], providers: status(), ...extra }
  }

  function cancelledRefresh(): RefreshResult {
    return emptyRefresh({ errors: ["Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed."], cancelled: true })
  }

  async function refreshLocked(
    input: { readonly providerID?: string; readonly clearCache?: boolean; readonly unattempted?: boolean },
    signal: AbortSignal,
  ): Promise<RefreshResult> {
    await ensureObserved(signal)
    // An explicit refresh is authoritative for the providers it targets; stop a detached startup
    // batch where possible. Batched results are also invalidated per provider by discovery stamps
    // below, so a slow refresh of one provider never cancels another provider's background update.
    if (!input.unattempted) cancelStartupDiscovery(input.providerID)
    // An explicit refresh always re-establishes config ownership (deterministic recovery path).
    if (!input.unattempted && needsOwnershipProbe()) ownershipStale = true
    await ensureOwnership(signal, true)
    if (hostFoldStale) await reloadHost(signal)
    // A config save hot-reloads the plugin. For a short grace window after this plugin itself
    // wrote options, reuse the cached inventory once instead of re-fetching every endpoint and
    // stalling status/settings actions for seconds. Explicit refresh (unattempted=false) always fetches.
    let reusedCache = false
    const reloadCacheSources = input.unattempted && !input.providerID ? recentSettingsSaveSources() : undefined
    if (reloadCacheSources !== undefined && reloadCacheSources.size > 0) {
      for (const candidate of candidates.values()) {
        const key = attemptKey(candidate)
        if (attempted.has(key)) continue
        if (!reloadCacheSources.has(candidate.source)) continue
        const saved = cachedInventories.get(candidate.id)
        if (saved === undefined || saved.source !== candidate.source) continue
        if (!inventory.has(candidate.id)) {
          inventory.set(candidate.id, {
            source: saved.source,
            credential: saved.credential,
            baseURL: saved.baseURL,
            models: saved.models,
            refreshedAt: saved.refreshedAt,
          })
        }
        attempted.add(key)
        reusedCache = true
      }
    }
    const selected = [...candidates.values()].filter(
      (c) =>
        (!input.providerID || c.id === input.providerID) &&
        // Startup/reconcile discovery only covers sources never attempted in this generation and
        // providers whose per-provider auto refresh is not explicitly off. Explicit refreshes
        // still fetch disabled providers.
        (!input.unattempted || (autoRefreshEnabled(options, optionOverrides, c.id) && !attempted.has(attemptKey(c)))),
    )
    if (input.providerID && selected.length === 0 && !input.unattempted) {
      return emptyRefresh({ failures: 1, errors: [`Provider '${input.providerID}' is not eligible for dynamic discovery.`] })
    }
    // Providers with cached models keep them on screen immediately; refresh those endpoints in
    // the background so startup never blocks status or mutation queues on a slow request.
    // Providers with nothing cached are still discovered here so a fresh host finishes startup
    // with their models.
    let blocking = selected
    if (input.unattempted && selected.length > 0) {
      const cached = selected.filter((candidate) => {
        const entry = inventory.get(candidate.id)
        return entry !== undefined && entry.source === candidate.source
      })
      if (cached.length > 0) {
        launchStartupRefresh(cached, signal)
        blocking = selected.filter((candidate) => !cached.includes(candidate))
      }
    }
    if (blocking.length === 0) {
      if (!injectionsComplete()) await reloadModels(signal)
      if (reusedCache) await refreshAccountCache()
      return emptyRefresh()
    }
    for (const candidate of blocking) {
      attempted.add(attemptKey(candidate))
      markDiscovery(candidate.id)
    }
    if (input.clearCache) refreshModelsDevCatalog()

    const timeoutMs = input.unattempted
      ? Math.min(requestTimeoutSeconds * 1000, STARTUP_DISCOVERY_TIMEOUT_MS)
      : requestTimeoutSeconds * 1000
    const outcomes = await mapWithConcurrency(blocking, REFRESH_WORKERS, (candidate) => discoverCandidate(candidate, signal, timeoutMs))
    checkpoint(signal)
    // Config may have taken ownership meanwhile; outcomes for providers it now owns are discarded below.
    await ensureOwnership(signal, true)
    const applied = await applyOutcomes(outcomes, signal)
    return {
      providerCount: blocking.length,
      totalModels: applied.totalModels,
      failures: applied.failures,
      updatedProviderIds: applied.updated,
      warnings: applied.warnings,
      errors: applied.errors,
      providers: status(),
    }
  }

  /** True when every inventory entry is currently injected into the host model list. */
  function injectionsComplete(): boolean {
    for (const [id, entry] of inventory) {
      const candidate = candidates.get(id)
      // A missing/stale candidate means the host fold has not caught up yet; treat it as
      // incomplete so the caller reloads instead of silently skipping injection.
      if (!pending.has(id) && candidate?.source !== entry.source) return false
      const prefix = providerOptions(options, optionOverrides, id)?.modelPrefix
      const expected = new Set(entry.models.map((model) => (prefix ? `${prefix}-${model.id}` : model.id)))
      const got = injected.get(id)
      if (!got || got.size !== expected.size) return false
      for (const key of expected) if (!got.has(key)) return false
    }
    return true
  }

  function refresh(
    input: { readonly providerID?: string; readonly clearCache?: boolean; readonly unattempted?: boolean } = {},
    call: CallOptions = {},
  ): Promise<RefreshResult> {
    const signal = link(call.signal)
    return serializeRefresh(signal, () => refreshLocked(input, signal), cancelledRefresh)
  }

  /** Providers that currently qualify for auto refresh: eligible candidates not opted out. */
  function autoRefreshDesired(): string[] {
    const ids: string[] = []
    for (const id of candidates.keys()) {
      if (autoRefreshEnabled(options, optionOverrides, id)) ids.push(id)
    }
    return ids
  }

  /** One recurring timer per opted-in provider; a fired timer re-arms itself via `syncAutoRefresh`. */
  function scheduleAutoRefresh(id: string) {
    const handle = setTimeout(() => {
      autoTimers.delete(id)
      if (lifetime.signal.aborted) return
      // Targeted refresh only: other providers are never polled on this timer.
      void track(
        serializeRefresh(lifetime.signal, () => refreshLocked({ providerID: id, clearCache: true }, lifetime.signal), cancelledRefresh),
      )
        .catch(() => undefined)
        .finally(() => syncAutoRefresh())
    }, autoRefreshMs)
    handle.unref?.()
    autoTimers.set(id, handle)
  }

  /** Alignes the timer set with the desired providers: adds missing, removes disabled/gone ones. */
  function syncAutoRefresh() {
    if (lifetime.signal.aborted) return
    const desired = new Set(autoRefreshDesired())
    for (const [id, handle] of [...autoTimers]) {
      if (!desired.has(id)) {
        clearTimeout(handle)
        autoTimers.delete(id)
      }
    }
    for (const id of desired) if (!autoTimers.has(id)) scheduleAutoRefresh(id)
  }

  /** Origins an agent may point a new provider at: configured dynamic providers plus `agentOrigins`. */
  function trustedOrigins(): Set<string> {
    const origins = new Set(options.agentOrigins)
    for (const candidate of candidates.values()) {
      const value = originOf(candidate.baseURL)
      if (value) origins.add(value)
    }
    return origins
  }

  /** Host-side identity of a provider: its folded source, eligibility and session addition. */
  function hostState(id: string): string {
    const fact = facts.get(id)
    return JSON.stringify([
      fact ? [fact.baseURL ? normalizeBaseURL(fact.baseURL) : null, fact.package ?? null, fact.integrationID, fingerprint(fact.settingsKey)] : null,
      candidates.get(id)?.source ?? null,
      pending.get(id)?.source ?? null,
    ])
  }

  async function addLocked(input: AddProviderInput, caller: Caller, signal: AbortSignal): Promise<AddProviderResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const checked = checkBaseURL(normalizeBaseURL(input.baseURL))
    if (!checked.ok) return { ok: false, code: "invalid", message: checked.message }
    const baseURL = normalizeBaseURL(checked.url.href)
    const targetOrigin = checked.url.origin
    const opt = providerOptions(options, optionOverrides, id)
    if (opt?.discover === false) {
      return { ok: false, code: "invalid", message: `Dynamic discovery is disabled for '${id}' in the plugin options.` }
    }
    if (NATIVE_DISCOVERY.has(id) && opt?.discover !== true) {
      return { ok: false, code: "invalid", message: `'${id}' uses OpenCode's native model discovery. Opt in with the plugin option providers.${id}.discover = true.` }
    }
    if (caller === "agent" && input.apiKey) {
      return { ok: false, code: "invalid", message: "The agent tool does not accept API keys." }
    }

    await ensureObserved(signal)
    await ensureOwnership(signal)
    // Providers are written to the global OpenCode config shared by all projects.
    const directory = resolveGlobalConfigDir()
    let file: Record<string, unknown>
    try {
      file = await readProviders(directory)
    } catch (error) {
      return { ok: false, code: "config_error", message: safeMessage(error) }
    }
    checkpoint(signal)
    const fact = facts.get(id)
    const exists = fact !== undefined || id in file || pending.has(id)
    if (exists && !input.overwrite) {
      return {
        ok: false,
        code: "duplicate",
        message: `A provider with ID '${id}' already exists. Set overwrite to true to update its base URL.`,
      }
    }
    const fileEntry = file[id]
    // What this operation was decided against: re-checked before every later side effect.
    const startState = hostState(id)
    // The eligible source the host folded at the start (an existing provider keeps it until
    // OpenCode reloads the config).
    const startSource = candidates.get(id)?.source
    const conflict = (): AddProviderResult => ({
      ok: false,
      code: "conflict",
      message: `'${id}' was changed, removed or taken over by config while its endpoint was being checked. Nothing was saved; review the config and try again.`,
    })
    const fileURL = isRecord(fileEntry) ? stringSetting(fileEntry.settings, "baseURL") : undefined
    // The origin the user already approved for this ID (its configured endpoint).
    const approved = originOf(candidates.get(id)?.baseURL ?? pending.get(id)?.baseURL ?? fact?.baseURL ?? fileURL)
    const target: CredentialTarget = {
      id,
      integrationID: candidates.get(id)?.integrationID ?? fact?.integrationID ?? id,
      ...(fact?.settingsKey ? { settingsKey: fact.settingsKey } : {}),
    }

    // Credential policy: a credential is only ever sent to the origin it is bound to.
    let apiKey: string | undefined
    let identity: string
    let viaLegacyEnv = false
    try {
      if (caller === "agent") {
        if (exists) {
          if (approved === undefined || approved !== targetOrigin) {
            return {
              ok: false,
              code: "approval_required",
              message: `Changing the endpoint origin of '${id}' needs user approval: ask the user to open Providers+ (/providers) in the TUI. Nothing was contacted or saved.`,
            }
          }
          // Same approved origin: discovery uses exactly what execution already sends there.
          ;({ identity, key: apiKey } = await executionCredential(target))
        } else {
          if (!trustedOrigins().has(targetOrigin)) {
            return {
              ok: false,
              code: "approval_required",
              message:
                `${targetOrigin} is not an approved endpoint origin. Ask the user to open Providers+ (/providers) in the TUI, ` +
                "or to list the origin under the plugin option agentOrigins. Nothing was contacted or saved.",
            }
          }
          identity = await credentialIdentity(target)
          if (identity !== "none" || process.env[legacyEnvName(id)]) {
            return {
              ok: false,
              code: "approval_required",
              message: `Credentials already exist for '${id}'; binding them to a new endpoint needs user approval. Ask the user to open Providers+ (/providers) in the TUI. Nothing was contacted or saved.`,
            }
          }
        }
      } else if (input.apiKey) {
        apiKey = input.apiKey
        identity = `supplied:${fingerprint(apiKey)}`
      } else if (exists && approved !== targetOrigin) {
        identity = await credentialIdentity(target)
        if (identity !== "none") {
          return {
            ok: false,
            code: "approval_required",
            message:
              `The new base URL is on a different origin (${targetOrigin}) than the one approved for '${id}'` +
              `${approved ? ` (${approved})` : ""}. Existing credentials are never sent to a new origin: enter the API key again to authorize it.`,
          }
        }
      } else {
        ;({ identity, key: apiKey } = await executionCredential(target))
        if (!exists && apiKey === undefined && process.env[legacyEnvName(id)]) {
          // After adding, the registered legacy env method is what execution will use.
          apiKey = process.env[legacyEnvName(id)]
          identity = `env:${legacyEnvName(id)}:${fingerprint(apiKey)}`
          viaLegacyEnv = true
        }
      }
    } catch (error) {
      if (error instanceof CancelledError) throw error
      return { ok: false, code: "discovery_failed", message: `Failed to discover models: ${safeMessage(error)}` }
    }
    checkpoint(signal)

    const secrets = [apiKey, input.apiKey, target.settingsKey]
    // Wire protocol: explicit input wins, else a configured option/package, else inferred from
    // the pasted base URL or endpoint (Anthropic hosts, /anthropic paths, /messages).
    const style: ApiStyle =
      input.apiStyle ??
      opt?.apiStyle ??
      (isRecord(fileEntry) && typeof fileEntry.package === "string"
        ? styleOf(id, fileEntry.package, options)
        : inferApiStyle(baseURL))
    let models: NativeModel[]
    try {
      models = toNativeModels(
        await discoverAndEnrich(baseURL, {
          ...(apiKey ? { apiKey } : {}),
          signal,
          displayStyle: opt?.displayStyle ?? options.displayStyle,
          style,
          providerID: id,
          secrets: secrets.filter((value): value is string => !!value),
        }),
        style,
      )
    } catch (error) {
      if (signal.aborted || error instanceof CancelledError) throw new CancelledError()
      const hint =
        error instanceof SafeError && /^HTTP 40[13]\b/.test(error.message) && !apiKey
          ? caller === "agent"
            ? " The endpoint requires authentication: ask the user to open Providers+ (/providers) in the TUI."
            : " The endpoint requires authentication: enter its API key."
          : ""
      return { ok: false, code: "discovery_failed", message: `Failed to discover models: ${safeMessage(error, secrets)}.${hint}` }
    }
    if (models.length === 0) {
      return { ok: false, code: "discovery_failed", message: "No models found at the given endpoint. Provider not added." }
    }
    checkpoint(signal)
    // Discovery took time: the provider may have been deleted, edited or taken over meanwhile.
    await ensureOwnership(signal)
    if (hostState(id) !== startState) return conflict()

    let configPath: string
    let autoRefreshWarning: string | undefined
    try {
      const result = await persistProvider(
        directory,
        id,
        {
          name: input.name?.trim() || undefined,
          // New entries get the package matching the chosen wire protocol; existing entries keep theirs.
          package: style === "anthropic" ? ANTHROPIC_PACKAGE : NATIVE_PACKAGE,
          baseURL,
        },
        // The file entry must still be exactly what this operation started from.
        { overwrite: input.overwrite, signal, expect: { entry: fileEntry } },
      )
      configPath = result.path
      // New providers start with per-provider auto refresh off. Existing providers keep their
      // current setting (absent means default on). The session override applies even if the
      // plugin entry cannot be written.
      if (!exists) {
        optionOverrides.set(id, { ...optionOverrides.get(id), autoRefresh: false })
        try {
          const savedAutoRefresh = await persistAutoRefresh(directory, id, false, { signal })
          if (savedAutoRefresh.persisted) configPath = savedAutoRefresh.path
        } catch (error) {
          if (signal.aborted || (error instanceof ConfigError && error.code === "cancelled")) {
            return {
              ok: false,
              code: "cancelled",
              message: `Cancelled after '${id}' was saved to ${configPath}; auto refresh stayed off for this session only. OpenCode picks it up on its next config reload.`,
            }
          }
          autoRefreshWarning = `Auto refresh could not be saved for '${id}' (${safeMessage(error, secrets)}); it stays off for this session only.`
        }
      }
      noteSettingsSaved()
    } catch (error) {
      if (error instanceof ConfigError && error.code === "duplicate") return { ok: false, code: "duplicate", message: error.message }
      if (error instanceof ConfigError && error.code === "changed") return conflict()
      if (signal.aborted || (error instanceof ConfigError && error.code === "cancelled")) throw new CancelledError()
      return { ok: false, code: "config_error", message: safeMessage(error, secrets) }
    }

    // Config is written. From here on, cancellation stops further side effects and says so.
    const saved = (step: string): AddProviderResult => ({
      ok: false,
      code: "cancelled",
      message: `Cancelled after '${id}' was saved to ${configPath}; ${step} OpenCode picks it up on its next config reload.`,
    })
    if (signal.aborted) return saved("the API key was not stored and models were not loaded.")
    // The source of what was written: a new entry carries the chosen protocol's package,
    // an existing entry keeps its own package (see persist).
    const savedPackage = isRecord(fileEntry) && typeof fileEntry.package === "string" ? fileEntry.package : style === "anthropic" ? ANTHROPIC_PACKAGE : NATIVE_PACKAGE
    const savedSource = sourceOf(baseURL, savedPackage, target.integrationID)
    const source = savedSource
    const changedAfterSave = (): AddProviderResult => ({
      ok: false,
      code: "conflict",
      message: `'${id}' was saved to ${configPath}, but was changed or removed again before it was activated; the API key was not stored and the discovered models were not applied.`,
    })
    // Host state may only differ from the start by having folded this very write.
    const hostAgrees = () => {
      if (hostState(id) === startState) return true
      const fact = facts.get(id)
      const candidate = candidates.get(id)
      // Compared by URL: an existing provider keeps its own (compatible) package on update.
      return fact?.baseURL !== undefined && normalizeBaseURL(fact.baseURL) === baseURL && (!candidate || normalizeBaseURL(candidate.baseURL) === baseURL)
    }
    /** Whether the project file still holds exactly the written source, without explicit models. */
    const fileSaved = async () => {
      try {
        const entry = (await readProviders(directory))[id]
        const savedURL = isRecord(entry) ? stringSetting(entry.settings, "baseURL") : undefined
        const pkg = isRecord(entry) && typeof entry.package === "string" ? entry.package : ""
        const explicit = isRecord(entry) && isRecord(entry.models) && Object.keys(entry.models).length > 0 && opt?.discover !== true
        return savedURL !== undefined && COMPATIBLE_PACKAGES.has(pkg) && sourceOf(savedURL, pkg, target.integrationID) === savedSource && !explicit
      } catch {
        return false
      }
    }
    const stillSaved = async () => (await fileSaved()) && hostAgrees()
    if (!(await stillSaved())) return changedAfterSave()
    if (signal.aborted) return saved("the API key was not stored and models were not loaded.")
    const entry: Inventory = {
      source,
      credential: identity,
      baseURL,
      models,
      refreshedAt: Date.now(),
    }
    // A provider the host already has keeps its current source until OpenCode reloads the
    // config (core's config transform wins over plugin edits); its new inventory waits for
    // that switch. New providers are injected right away until config acknowledges them.
    const live = !fact || pending.has(id)
    if (live) {
      drop(id)
      prepared.delete(id)
      pending.set(id, { baseURL, source })
      attempted.add(`${id}\n${source}`)
      inventory.set(id, entry)
      remember(id, entry)
      try {
        await reloadHost(signal)
      } catch (error) {
        if (!(error instanceof CancelledError)) throw error
        return saved("the API key was not stored.")
      }
    } else {
      prepared.set(id, entry)
    }
    // Re-validate before storing a credential: never bind a key to a provider the user removed.
    if (!(await stillSaved())) {
      if (pending.get(id)?.source === source) retirePending(id)
      if (prepared.get(id) === entry) prepared.delete(id)
      try {
        if (live) await reloadHost(signal)
      } catch (error) {
        if (!(error instanceof CancelledError)) throw error
      }
      return changedAfterSave()
    }

    // Authoritative ownership: a fold without this plugin's injections shows what every config
    // layer defines now. The saved entry must still be this operation's own adoption (not owned
    // by explicit models in any layer, same source, integration and settings key) before models
    // are kept or a key is stored. The key is stored right after that fold, before injections
    // are restored, so no reload of this plugin's lies between the check and the credential.
    const settingsKey = fingerprint(target.settingsKey)
    const owns = (seen: boolean) => {
      const fact = facts.get(id)
      if (!seen || (fact?.integrationID ?? id) !== target.integrationID || fingerprint(fact?.settingsKey) !== settingsKey) return false
      if (!live) {
        // The authoritative eligible source must still be the one this update started from
        // (config not reloaded yet) or the one it saved (adopted); prepared identity alone is
        // not proof, since a layer can change an eligible provider's URL/package.
        const current = candidates.get(id)?.source
        return (prepared.get(id) === entry || inventory.get(id) === entry) && current !== undefined && (current === startSource || current === savedSource)
      }
      return inventory.get(id) === entry && (pending.get(id)?.source === source || candidates.get(id)?.source === source)
    }
    const warnings: string[] = []
    if (autoRefreshWarning !== undefined) warnings.push(autoRefreshWarning)
    if (!live) warnings.push(`OpenCode switches '${id}' to the new base URL when it reloads the config.`)
    let credentialStored = false
    let owned = false
    let fileChanged = false
    let keyCancelled = false
    try {
      await probeOwnership(signal, async (refresh) => {
        const seen = probeSeen !== undefined
        if (!owns(seen)) return
        // The fold cannot show the project file itself: an entry the host has not adopted yet
        // looks the same whether it is still saved or was deleted/edited meanwhile. Re-read it,
        // then apply any injection-free fold that landed during the read (a config layer may
        // have taken the provider over meanwhile, even with model IDs this plugin discovered) and
        // re-validate everything the await could have let change (folds, pending, prepared
        // inventory) before deciding and issuing the key action. (`hostAgrees` does not apply
        // here: an injection-free fold lacks this plugin's package fill-in; `owns` compares
        // normalized sources.)
        const fileOK = await fileSaved()
        refresh()
        fileChanged = !fileOK
        owned = fileOK && owns(seen)
        if (!owned || caller !== "user" || !input.apiKey) return
        if (signal.aborted) {
          keyCancelled = true
          return
        }
        try {
          await host.integration.connect.key({ integrationID: target.integrationID, key: input.apiKey })
          credentialStored = true
        } catch (error) {
          // Never fall back to writing the key into config.
          warnings.push(
            `Provider saved, but the API key could not be stored (${safeMessage(error, secrets)}). ` +
              `Run /connect for '${id}' or set ${legacyEnvName(id)}.`,
          )
        }
      })
    } catch (error) {
      if (!(error instanceof CancelledError)) throw error
      return saved(credentialStored ? "the API key was stored, but models were not reloaded." : "the API key was not stored.")
    }
    if (!owned) {
      if (pending.get(id)?.source === source) retirePending(id)
      if (inventory.get(id) === entry) drop(id)
      if (prepared.get(id) === entry) prepared.delete(id)
      try {
        if (live) await reloadHost(signal)
      } catch (error) {
        if (!(error instanceof CancelledError)) throw error
      }
      if (fileChanged) return changedAfterSave()
      return {
        ok: false,
        code: "conflict",
        message: `'${id}' was saved to ${configPath}, but another config layer took it over (or changed it) before it was activated; the API key was not stored and the discovered models were not applied. The saved entry was left as written: review the config.`,
      }
    }
    if (keyCancelled) return saved("the API key was not stored.")
    // Bind the inventory to the connection execution will now use; a mismatch (e.g. the key
    // could not be stored) makes the next reconcile re-discover with the real one.
    if (credentialStored || viaLegacyEnv) {
      try {
        entry.credential = await credentialIdentity(target)
      } catch {
        // Verified again on the next reconcile.
      }
    }
    scheduleReconcile({ verify: true })

    return {
      ok: true,
      message: `Provider '${id}' ${exists ? "updated" : "added"} with ${models.length} model(s).`,
      modelCount: models.length,
      configPath,
      credentialStored,
      warnings,
    }
  }

  function addProvider(input: AddProviderInput, call: CallOptions = {}): Promise<AddProviderResult> {
    // Least privilege by default: only callers that say so are treated as the interactive user.
    const caller = call.caller ?? "agent"
    const signal = link(call.signal)
    return serialize(
      signal,
      () => addLocked(input, caller, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was saved." }),
    )
  }

  function accountTarget(id: string): CredentialTarget | undefined {
    const candidate = candidates.get(id)
    if (candidate) {
      return { id, integrationID: candidate.integrationID, ...(candidate.settingsKey ? { settingsKey: candidate.settingsKey } : {}) }
    }
    if (pending.has(id)) return { id, integrationID: id }
    const fact = facts.get(id)
    if (fact && fact.baseURL && (!fact.linked || configuredProviderIds.has(id))) {
      return { id, integrationID: fact.integrationID, ...(fact.settingsKey ? { settingsKey: fact.settingsKey } : {}) }
    }
    return undefined
  }

  async function addAccountLocked(input: AddAccountInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const label = input.label.trim()
    if (!label || label.length > 64) {
      return { ok: false, code: "invalid", message: "Account name must be 1 to 64 characters." }
    }
    if (!input.apiKey.trim()) return { ok: false, code: "invalid", message: "API key is required for an account." }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    const target = accountTarget(id)
    if (!target) return { ok: false, code: "invalid", message: `Provider '${id}' is not a configured dynamic provider.` }
    checkpoint(signal)
    try {
      await host.integration.connect.key({ integrationID: target.integrationID, key: input.apiKey.trim(), label })
    } catch (error) {
      return {
        ok: false,
        code: "credential_error",
        message: `Could not save the API key for '${id}': ${safeMessage(error, [input.apiKey])}`,
      }
    }
    checkpoint(signal)
    const result = await refreshLocked({ providerID: id, clearCache: true }, signal)
    await refreshAccountCache()
    const accounts = accountCache.get(id) ?? []
    const failure = result.failures > 0 ? result.errors[0] : undefined
    return {
      ok: true,
      providerID: id,
      message: failure
        ? `Account '${label}' added to '${id}' and selected, but model reload failed: ${failure}`
        : `Account '${label}' added to '${id}' and selected.`,
      accounts,
    }
  }

  function addAccount(input: AddAccountInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => addAccountLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  async function readAccountKey(target: CredentialTarget, accountID: string): Promise<string | undefined> {
    let info: unknown
    try {
      const result = await host.integration.get({ integrationID: target.integrationID })
      info = isRecord(result) && isRecord(result.data) ? result.data : result
    } catch {
      info = undefined
    }
    const connections = isRecord(info) && Array.isArray(info.connections) ? info.connections : []
    const connection = connections.find((item) => isRecord(item) && item.type === "credential" && item.id === accountID)
    if (connection === undefined) return undefined
    try {
      const value = await host.integration.connection.resolve(
        connection as Parameters<typeof host.integration.connection.resolve>[0],
      )
      if (isRecord(value) && value.type === "key" && typeof value.key === "string" && value.key.length > 0) return value.key
    } catch {
      // The caller reports that the key could not be read.
    }
    return undefined
  }

  async function editAccountLocked(input: EditAccountInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const accountID = input.accountID.trim()
    if (!accountID) return { ok: false, code: "invalid", message: "Account ID is required." }
    const label = input.label?.trim()
    if (input.label !== undefined && (!label || label.length > 64)) {
      return { ok: false, code: "invalid", message: "Account name must be 1 to 64 characters." }
    }
    const newKey = input.apiKey?.trim()
    if (input.apiKey !== undefined && !newKey) {
      return { ok: false, code: "invalid", message: "API key cannot be empty. Leave it out to keep the current key." }
    }
    if (label === undefined && newKey === undefined) {
      return { ok: false, code: "invalid", message: "Nothing to update: provide a new name and/or API key." }
    }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    const target = accountTarget(id)
    if (!target) return { ok: false, code: "invalid", message: `Provider '${id}' is not a configured dynamic provider.` }
    checkpoint(signal)
    const accounts = await listAccounts(target.integrationID)
    const account = accounts.find((item) => item.id === accountID)
    if (!account) return { ok: false, code: "invalid", message: `Account '${accountID}' was not found for '${id}'.` }
    if (account.method === "env") {
      return { ok: false, code: "invalid", message: "Environment accounts cannot be edited here. Change the environment variable instead." }
    }
    if (account.method !== "key") {
      return { ok: false, code: "invalid", message: "Only API key accounts can be edited." }
    }
    const finalLabel = label ?? account.label
    if (finalLabel === account.label && newKey === undefined) {
      return { ok: true, providerID: id, message: `Account '${account.label}' not changed.`, accounts }
    }
    const activeAccount = accounts.find((item) => item.active)
    if (!account.active && activeAccount?.method === "env") {
      return {
        ok: false,
        code: "credential_error",
        message: `Cannot edit account '${account.label}' while '${activeAccount.label}' is the active account. Edit the active key account or unset the environment variable first.`,
      }
    }
    if (!account.active && activeAccount && !host.credential?.activate) {
      return {
        ok: false,
        code: "credential_error",
        message: "This OpenCode version does not let plugins keep the active account when editing another account.",
      }
    }
    // OpenCode can only replace a credential by storing a new one. Read the current key
    // when the user keeps it, then copy it with the new name and/or the new key.
    let key = newKey
    if (key === undefined) {
      key = await readAccountKey(target, accountID)
      if (key === undefined) {
        return {
          ok: false,
          code: "credential_error",
          message: "Could not read the current key. Enter a new API key to save the account.",
        }
      }
    }
    const activeBefore = activeAccount?.id
    try {
      await host.integration.connect.key({ integrationID: target.integrationID, key, label: finalLabel })
    } catch (error) {
      return {
        ok: false,
        code: "credential_error",
        message: `Could not update account '${account.label}': ${safeMessage(error, [key])}`,
      }
    }
    checkpoint(signal)
    // connect.key selects the newest credential. Restore the old active account when the
    // edited account was not active.
    if (!account.active && activeBefore && activeBefore !== accountID && host.credential?.activate) {
      try {
        await host.credential.activate({ credentialID: activeBefore })
      } catch (error) {
        return {
          ok: false,
          code: "credential_error",
          message: `Account '${finalLabel}' was saved, but the active account could not be restored: ${safeMessage(error)}`,
        }
      }
    }
    const credentialAPI = host.credential
    let removedOld = false
    if (credentialAPI?.remove) {
      try {
        await credentialAPI.remove({ credentialID: accountID })
        removedOld = true
      } catch {
        removedOld = false
      }
    }
    // Older OpenCode versions cannot delete credentials: hide the old copy from Providers+.
    if (!removedOld) await hideAccount(accountID)
    checkpoint(signal)
    let failure: string | undefined
    if (account.active && newKey !== undefined) {
      const result = await refreshLocked({ providerID: id, clearCache: true }, signal)
      failure = result.failures > 0 ? result.errors[0] : undefined
    }
    await refreshAccountCache()
    return {
      ok: true,
      providerID: id,
      message: failure
        ? `Account '${account.label}' updated to '${finalLabel}' for '${id}', but model reload failed: ${failure}`
        : `Account '${account.label}' updated to '${finalLabel}' for '${id}'.`,
      accounts: accountCache.get(id) ?? [],
    }
  }

  function editAccount(input: EditAccountInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => editAccountLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  async function getAccountKeyLocked(input: AccountKeyInput, signal: AbortSignal): Promise<AccountKeyResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const accountID = input.accountID.trim()
    if (!accountID) return { ok: false, code: "invalid", message: "Account ID is required." }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    const target = accountTarget(id)
    if (!target) return { ok: false, code: "invalid", message: `Provider '${id}' is not a configured dynamic provider.` }
    checkpoint(signal)
    const accounts = await listAccounts(target.integrationID)
    const account = accounts.find((item) => item.id === accountID)
    if (!account) return { ok: false, code: "invalid", message: `Account '${accountID}' was not found for '${id}'.` }
    if (account.method === "env") {
      return { ok: false, code: "invalid", message: "Environment accounts do not store an API key in OpenCode credentials." }
    }
    if (account.method !== "key") {
      return { ok: false, code: "invalid", message: "Only API key accounts have a readable key." }
    }
    const key = await readAccountKey(target, accountID)
    if (key === undefined) {
      return { ok: false, code: "credential_error", message: "Could not read the API key for this account." }
    }
    return {
      ok: true,
      message: `API key loaded for '${account.label}'.`,
      providerID: id,
      accountID,
      apiKey: key,
    }
  }

  function getAccountKey(input: AccountKeyInput, call: CallOptions = {}): Promise<AccountKeyResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => getAccountKeyLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded." }),
    )
  }

  async function switchAccountLocked(input: SwitchAccountInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const accountID = input.accountID.trim()
    if (!accountID) return { ok: false, code: "invalid", message: "Account ID is required." }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    const target = accountTarget(id)
    if (!target) return { ok: false, code: "invalid", message: `Provider '${id}' is not a configured dynamic provider.` }
    checkpoint(signal)
    const accounts = await listAccounts(target.integrationID)
    const account = accounts.find((item) => item.id === accountID)
    if (!account) return { ok: false, code: "invalid", message: `Account '${accountID}' was not found for '${id}'.` }
    if (account.method === "env") {
      return { ok: false, code: "invalid", message: "Environment accounts are set by environment variables and cannot be selected here." }
    }
    if (account.active) {
      return { ok: true, providerID: id, message: `Account '${account.label}' is already active for '${id}'.`, accounts }
    }
    if (!host.credential?.activate) {
      return { ok: false, code: "credential_error", message: "This OpenCode version does not let plugins switch accounts." }
    }
    try {
      await host.credential.activate({ credentialID: accountID })
    } catch (error) {
      return { ok: false, code: "credential_error", message: `Could not switch '${id}' to '${account.label}': ${safeMessage(error)}` }
    }
    checkpoint(signal)
    const result = await refreshLocked({ providerID: id, clearCache: true }, signal)
    await refreshAccountCache()
    const updated = accountCache.get(id) ?? []
    const failure = result.failures > 0 ? result.errors[0] : undefined
    return {
      ok: true,
      providerID: id,
      message: failure
        ? `Switched '${id}' to account '${account.label}', but model reload failed: ${failure}`
        : `Switched '${id}' to account '${account.label}'.`,
      accounts: updated,
    }
  }

  function switchAccount(input: SwitchAccountInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => switchAccountLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  async function removeAccountLocked(input: RemoveAccountInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const accountID = input.accountID.trim()
    if (!accountID) return { ok: false, code: "invalid", message: "Account ID is required." }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    const target = accountTarget(id)
    if (!target) return { ok: false, code: "invalid", message: `Provider '${id}' is not a configured dynamic provider.` }
    checkpoint(signal)
    const accounts = await listAccounts(target.integrationID)
    const account = accounts.find((item) => item.id === accountID)
    if (!account) return { ok: false, code: "invalid", message: `Account '${accountID}' was not found for '${id}'.` }
    if (account.method === "env") {
      return { ok: false, code: "invalid", message: "Environment accounts cannot be removed here. Unset the environment variable instead." }
    }
    const credentialAPI = host.credential
    if (credentialAPI?.remove) {
      try {
        await credentialAPI.remove({ credentialID: accountID })
      } catch (error) {
        return { ok: false, code: "credential_error", message: `Could not remove account '${account.label}': ${safeMessage(error)}` }
      }
      checkpoint(signal)
      if (account.active) {
        const result = await refreshLocked({ providerID: id, clearCache: true }, signal)
        await refreshAccountCache()
        const failure = result.failures > 0 ? result.errors[0] : undefined
        return {
          ok: true,
          providerID: id,
          message: failure
            ? `Account '${account.label}' removed from '${id}', but model reload failed: ${failure}`
            : `Account '${account.label}' removed from '${id}'.`,
          accounts: accountCache.get(id) ?? [],
        }
      }
      await refreshAccountCache()
      return { ok: true, providerID: id, message: `Account '${account.label}' removed from '${id}'.`, accounts: accountCache.get(id) ?? [] }
    }
    // OpenCode 2.6.4 exposes only credential activation to plugins, not deletion. Switch
    // away from an active account first, then hide the removed account from this UI.
    let switchedTo: string | undefined
    if (account.active) {
      const next = accounts.find((item) => item.id !== account.id && item.method !== "env")
      if (!next) {
        return {
          ok: false,
          code: "invalid",
          message: `Cannot remove the active account '${account.label}' because it is the only account. Add another account first.`,
        }
      }
      if (!credentialAPI?.activate) {
        return { ok: false, code: "credential_error", message: "This OpenCode version does not let plugins switch accounts." }
      }
      try {
        await credentialAPI.activate({ credentialID: next.id })
      } catch (error) {
        return { ok: false, code: "credential_error", message: `Could not switch '${id}' to '${next.label}': ${safeMessage(error)}` }
      }
      switchedTo = next.label
    }
    await hideAccount(accountID)
    checkpoint(signal)
    let failure: string | undefined
    if (account.active) {
      const result = await refreshLocked({ providerID: id, clearCache: true }, signal)
      failure = result.failures > 0 ? result.errors[0] : undefined
    }
    await refreshAccountCache()
    const switched = switchedTo ? ` and switched to '${switchedTo}'` : ""
    return {
      ok: true,
      providerID: id,
      message: failure
        ? `Account '${account.label}' removed from '${id}'${switched}, but model reload failed: ${failure}.`
        : `Account '${account.label}' removed from '${id}'${switched}.`,
      accounts: accountCache.get(id) ?? [],
    }
  }

  function removeAccount(input: RemoveAccountInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => removeAccountLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  async function removeProviderLocked(input: RemoveProviderInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    await ensureObserved(signal)
    await ensureOwnership(signal)
    checkpoint(signal)
    let configPath: string
    try {
      const removed = await removeProviderFromConfig(resolveGlobalConfigDir(), id, { signal })
      configPath = removed.path
      noteSettingsSaved()
    } catch (error) {
      if (error instanceof CancelledError) throw error
      return {
        ok: false,
        code: error instanceof ConfigError && (error.code === "invalid" || error.code === "conflict") ? error.code : "config_error",
        message: safeMessage(error),
      }
    }
    checkpoint(signal)
    retirePending(id)
    drop(id)
    prepared.delete(id)
    optionOverrides.delete(id)
    customModels.delete(id)
    candidates.delete(id)
    facts.delete(id)
    let reloadWarning = ""
    try {
      await reloadHost(signal)
    } catch (error) {
      if (error instanceof CancelledError) throw error
      reloadWarning = ` OpenCode reload failed: ${safeMessage(error)}`
    }
    // The host may not have folded the config write yet when reloadHost runs; never let a
    // stale fold re-expose the provider in status before its config reload catches up.
    drop(id)
    prepared.delete(id)
    optionOverrides.delete(id)
    customModels.delete(id)
    candidates.delete(id)
    facts.delete(id)
    await refreshAccountCache()
    return {
      ok: true,
      providerID: id,
      message: `Provider '${id}' removed from ${configPath}.${reloadWarning}`,
    }
  }

  function removeProvider(input: RemoveProviderInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => removeProviderLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  /** Drops cached per-model state so a removed custom model cannot reappear from stale folds. */
  function clearModelState(providerID: string, modelID: string): void {
    const current = optionOverrides.get(providerID)
    if (current?.models !== undefined && Object.prototype.hasOwnProperty.call(current.models, modelID)) {
      const models: Record<string, ModelOptions> = { ...current.models }
      delete models[modelID]
      const { models: _removedModels, ...rest } = current
      if (Object.keys(models).length > 0) optionOverrides.set(providerID, { ...rest, models })
      else if (Object.keys(rest).length > 0) optionOverrides.set(providerID, rest)
      else optionOverrides.delete(providerID)
    }
    const custom = customModels.get(providerID)
    if (custom !== undefined) {
      const remaining = custom.filter((detail) => detail.id !== modelID)
      if (remaining.length > 0) customModels.set(providerID, remaining)
      else customModels.delete(providerID)
    }
    modelCatalog.delete(catalogKey(providerID, modelID))
  }

  async function removeModelLocked(input: RemoveModelInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const modelID = typeof input.modelID === "string" ? input.modelID.trim() : ""
    if (!modelID || modelID.includes("#") || modelID.length > 1024) {
      return { ok: false, code: "invalid", message: "Invalid model ID." }
    }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    checkpoint(signal)
    const directory = resolveGlobalConfigDir()
    let entry: unknown
    try {
      entry = (await readProviders(directory))[id]
    } catch (error) {
      if (error instanceof CancelledError) throw error
      return {
        ok: false,
        code: error instanceof ConfigError && (error.code === "invalid" || error.code === "conflict") ? error.code : "config_error",
        message: safeMessage(error),
      }
    }
    if (entry === undefined || !isRecord(entry)) {
      return { ok: false, code: "invalid", message: `Provider '${id}' does not exist in the global OpenCode config.` }
    }
    const configuredModels = isRecord(entry.models) ? entry.models : undefined
    if (configuredModels === undefined || !Object.prototype.hasOwnProperty.call(configuredModels, modelID)) {
      // Discovered models are not written to config: hide the model from the current inventory
      // (and its cache) and reload the host so it disappears immediately. A later refresh
      // re-fetches the endpoint and may restore it. Effective IDs may carry `modelPrefix`.
      const current = inventory.get(id)
      const prefix = providerOptions(options, optionOverrides, id)?.modelPrefix
      const matched = current?.models.find((model) => (prefix ? `${prefix}-${model.id}` : model.id) === modelID)
      if (current === undefined || matched === undefined) {
        return {
          ok: false,
          code: "invalid",
          message: `Model '${modelID}' is neither a custom model defined in the global OpenCode config nor a discovered model for provider '${id}'.`,
        }
      }
      const nativeModelID = matched.id
      const remaining = current.models.filter((model) => model.id !== nativeModelID)
      if (remaining.length === 0) {
        inventory.delete(id)
        cachedInventories.delete(id)
        removeCachedInventory(id)
      } else {
        const nextEntry: Inventory = { ...current, models: remaining }
        inventory.set(id, nextEntry)
        if (prepared.get(id) === current) prepared.set(id, nextEntry)
        remember(id, nextEntry)
      }
      clearModelState(id, modelID)
      if (nativeModelID !== modelID) clearModelState(id, nativeModelID)
      let reloadWarning = ""
      try {
        await reloadHost(signal)
      } catch (error) {
        if (error instanceof CancelledError) throw error
        reloadWarning = ` OpenCode reload failed: ${safeMessage(error)}`
      }
      // A stale fold must not re-expose the hidden model before the host catches up.
      clearModelState(id, modelID)
      if (nativeModelID !== modelID) clearModelState(id, nativeModelID)
      await refreshAccountCache()
      return {
        ok: true,
        providerID: id,
        message: `Model '${modelID}' hidden from provider '${id}'. A future refresh can rediscover it.${reloadWarning}`,
      }
    }
    let configPath: string
    try {
      const removed = await removeManualModel(directory, id, modelID, { signal })
      configPath = removed.path
      noteSettingsSaved()
    } catch (error) {
      if (error instanceof CancelledError) throw error
      return {
        ok: false,
        code: error instanceof ConfigError && (error.code === "invalid" || error.code === "conflict") ? error.code : "config_error",
        message: safeMessage(error),
      }
    }
    checkpoint(signal)
    clearModelState(id, modelID)
    let reloadWarning = ""
    try {
      await reloadHost(signal)
    } catch (error) {
      if (error instanceof CancelledError) throw error
      reloadWarning = ` OpenCode reload failed: ${safeMessage(error)}`
    }
    // The host may not have folded the config write yet when reloadHost runs; keep the
    // removed model hidden from stale status until a later fold catches up.
    clearModelState(id, modelID)
    await refreshAccountCache()
    return {
      ok: true,
      providerID: id,
      message: `Model '${modelID}' removed from provider '${id}' in ${configPath}.${reloadWarning}`,
    }
  }

  function removeModel(input: RemoveModelInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => removeModelLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  interface CapturedKeyAccount {
    readonly credentialID: string
    readonly label: string
    readonly key: string
    readonly active: boolean
  }

  /**
   * Reads key credentials of an integration before its provider config is renamed or reloaded.
   * OpenCode keys credentials by integration ID, so a renamed provider loses its accounts
   * unless the plugin copies them to the new ID.
   */
  async function captureKeyAccounts(integrationID: string): Promise<{ accounts: CapturedKeyAccount[]; skipped: string[] }> {
    const accounts: CapturedKeyAccount[] = []
    const skipped: string[] = []
    let info: unknown
    try {
      const result = await host.integration.get({ integrationID })
      info = isRecord(result) && isRecord(result.data) ? result.data : result
    } catch {
      return { accounts, skipped }
    }
    const connections = isRecord(info) && Array.isArray(info.connections) ? info.connections : []
    if (connections.length === 0) return { accounts, skipped }
    const hidden = await hiddenAccountIds()
    let activeID: string | undefined
    try {
      const active = await host.integration.connection.active(integrationID)
      if (isRecord(active) && active.type === "credential" && typeof active.id === "string") activeID = active.id
    } catch {
      activeID = undefined
    }
    const seen = new Set<string>()
    for (const connection of connections) {
      if (!isRecord(connection) || connection.type !== "credential" || typeof connection.id !== "string") continue
      if (hidden.has(connection.id) || seen.has(connection.id)) continue
      seen.add(connection.id)
      const label = typeof connection.label === "string" && connection.label.trim() ? connection.label.trim() : "API key"
      let value: unknown
      try {
        value = await host.integration.connection.resolve(connection as Parameters<typeof host.integration.connection.resolve>[0])
      } catch {
        value = undefined
      }
      if (!isRecord(value) || value.type !== "key" || typeof value.key !== "string" || value.key.length === 0) {
        // OAuth and external accounts cannot be copied through the plugin API.
        skipped.push(label)
        continue
      }
      accounts.push({ credentialID: connection.id, label, key: value.key, active: connection.id === activeID })
    }
    // Copy inactive accounts first and the old active account last, so the new integration selects it.
    accounts.sort((a, b) => Number(a.active) - Number(b.active))
    return { accounts, skipped }
  }

  async function integrationHasKeyMethod(integrationID: string): Promise<boolean> {
    let info: unknown
    try {
      const result = await host.integration.get({ integrationID })
      info = isRecord(result) && isRecord(result.data) ? result.data : result
    } catch {
      return false
    }
    const methods = isRecord(info) && Array.isArray(info.methods) ? info.methods : []
    return methods.some((method: unknown) => isRecord(method) && method.type === "key")
  }

  /** Waits for OpenCode to adopt the renamed provider's integration before storing its keys. */
  async function connectKeyWhenReady(
    integrationID: string,
    account: CapturedKeyAccount,
    signal: AbortSignal,
  ): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt < 20; attempt++) {
      if (attempt > 0) await abortableDelay(100, signal)
      checkpoint(signal)
      if (!(await integrationHasKeyMethod(integrationID))) {
        lastError = lastError ?? new Error("the new integration is not ready yet")
        continue
      }
      try {
        await host.integration.connect.key({ integrationID, key: account.key, label: account.label })
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError ?? new Error("the new integration is not ready yet")
  }

  /** Copies captured key accounts to the renamed integration and removes old copies after all moved. */
  async function restoreKeyAccounts(
    newID: string,
    captured: { accounts: readonly CapturedKeyAccount[]; skipped: readonly string[] },
    signal: AbortSignal,
  ): Promise<string> {
    const failed = [...captured.skipped]
    let moved = 0
    for (const account of captured.accounts) {
      try {
        await connectKeyWhenReady(newID, account, signal)
        moved++
      } catch {
        failed.push(account.label)
      }
    }
    let note = moved > 0 ? ` Copied ${moved} account(s) to '${newID}'.` : ""
    if (failed.length > 0) note += ` Could not copy account(s): ${failed.join(", ")}. Enter their key again for '${newID}'.`
    // Remove the old credentials only after every old account was copied, so no key is lost.
    if (moved === captured.accounts.length && failed.length === 0 && host.credential?.remove) {
      for (const account of captured.accounts) {
        try {
          await host.credential.remove({ credentialID: account.credentialID })
        } catch {
          // Keeping an old copy is safer than failing the rename.
        }
      }
    }
    return note
  }

  async function updateProviderLocked(input: UpdateProviderInput, signal: AbortSignal): Promise<ManageResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const newID = input.newProviderID?.trim() || id
    const renamed = newID !== id
    if (renamed) {
      const newError = validateProviderId(newID)
      if (newError) return { ok: false, code: "invalid", message: newError }
    }
    let baseURL: string | undefined
    if (input.baseURL !== undefined) {
      const checked = checkBaseURL(normalizeBaseURL(input.baseURL))
      if (!checked.ok) return { ok: false, code: "invalid", message: checked.message }
      baseURL = normalizeBaseURL(checked.url.href)
    }
    const name = input.name !== undefined ? input.name.trim() : undefined
    if (name !== undefined && name.length > 256) {
      return { ok: false, code: "invalid", message: "Display name must be 256 characters or fewer." }
    }
    await ensureObserved(signal)
    await ensureOwnership(signal)
    // Capture stored accounts before the rename removes the old integration from OpenCode.
    const capturedAccounts = renamed ? await captureKeyAccounts(integrationIdOf(id)) : { accounts: [], skipped: [] }
    checkpoint(signal)
    let configPath: string
    try {
      const updated = await updateProviderInConfig(
        resolveGlobalConfigDir(),
        id,
        {
          ...(renamed ? { newProviderID: newID } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(baseURL !== undefined ? { baseURL } : {}),
        },
        { signal },
      )
      configPath = updated.path
      noteSettingsSaved()
    } catch (error) {
      if (error instanceof CancelledError) throw error
      if (error instanceof ConfigError && error.code === "changed") {
        return { ok: false, code: "conflict", message: error.message }
      }
      if (error instanceof ConfigError && (error.code === "invalid" || error.code === "conflict")) {
        return { ok: false, code: error.code, message: error.message }
      }
      return { ok: false, code: "config_error", message: safeMessage(error) }
    }
    checkpoint(signal)
    const forget = (pid: string) => {
      retirePending(pid)
      drop(pid)
      prepared.delete(pid)
      optionOverrides.delete(pid)
      customModels.delete(pid)
      candidates.delete(pid)
      facts.delete(pid)
    }
    forget(id)
    if (renamed) forget(newID)
    let reloadWarning = ""
    try {
      await reloadHost(signal)
    } catch (error) {
      if (error instanceof CancelledError) throw error
      reloadWarning = ` OpenCode reload failed: ${safeMessage(error)}`
    }
    forget(id)
    if (renamed) forget(newID)
    let renameNote = ""
    if (renamed) {
      renameNote = await restoreKeyAccounts(newID, capturedAccounts, signal)
      // Discover models again under the new provider ID with the copied accounts.
      try {
        const refreshed = await refreshLocked({ providerID: newID, clearCache: true }, signal)
        const failure = refreshed.errors[0]
        if (failure !== undefined) renameNote += ` Model refresh failed: ${failure}`
      } catch (error) {
        if (error instanceof CancelledError) throw error
        renameNote += ` Model refresh failed: ${safeMessage(error)}`
      }
    }
    await refreshAccountCache()
    return {
      ok: true,
      providerID: newID,
      message: renamed
        ? `Provider '${id}' renamed to '${newID}' in ${configPath}.${renameNote}${reloadWarning}`
        : `Provider '${newID}' updated in ${configPath}.${reloadWarning}`,
    }
  }

  function updateProvider(input: UpdateProviderInput, call: CallOptions = {}): Promise<ManageResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => updateProviderLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  /**
   * Manually adds model IDs to an existing provider, writing them into the project config
   * (`providers.<id>.models`) enriched with models.dev metadata. Manual models are
   * config-owned: they work even with discovery disabled, and when this config declares the
   * plugin, the provider is opted into `discover: true` so discovery keeps running alongside.
   */
  async function addModelLocked(input: AddModelInput, signal: AbortSignal): Promise<AddModelResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const rawIDs = [...new Set(input.modelIDs.map((value) => value.trim()).filter((value) => value.length > 0))]
    if (rawIDs.length === 0) {
      return { ok: false, code: "invalid", message: "No model IDs given. Enter at least one model ID." }
    }
    if (input.type !== undefined && !isModelType(input.type)) {
      return { ok: false, code: "invalid", message: `Invalid model type '${String(input.type)}'. Use one of: ${MODEL_TYPES.join(", ")}.` }
    }
    const type: ModelType = input.type ?? "chat"

    await ensureObserved(signal)
    await ensureOwnership(signal)
    const directory = resolveGlobalConfigDir()
    let entry: unknown
    try {
      entry = (await readProviders(directory))[id]
    } catch (error) {
      return { ok: false, code: "config_error", message: safeMessage(error) }
    }
    checkpoint(signal)
    if (entry === undefined || !isRecord(entry)) {
      return { ok: false, code: "invalid", message: `Provider '${id}' does not exist in the global OpenCode config. Add it from Providers+ first.` }
    }

    const existingModels = isRecord(entry.models) ? Object.keys(entry.models) : []
    const added: string[] = []
    const skipped: string[] = []
    const defaultOffThinking = new Set<string>()
    const models: Record<string, PersistedModel> = {}
    const style = styleOf(id, typeof entry.package === "string" ? entry.package : undefined, options)
    let lookupError: string | undefined
    for (const raw of rawIDs) {
      checkpoint(signal)
      const result = await enrichManualModel(raw, { signal, providerID: id })
      if ("error" in result) {
        skipped.push(`${result.id} (${result.error})`)
        lookupError = result.error
        continue
      }
      if (existingModels.includes(result.id) || added.includes(result.id)) {
        skipped.push(`${result.id} (already defined)`)
        continue
      }
      const enriched: EnrichedModel = { ...result.model, type }
      const inputLimit = input.limit?.input ?? DEFAULT_MANUAL_INPUT_TOKENS
      const outputLimit = input.limit?.output ?? DEFAULT_MANUAL_OUTPUT_TOKENS
      enriched.limit = {
        ...enriched.limit,
        input: inputLimit,
        output: outputLimit,
      }
      const native = toNativeModel(result.id, enriched, style)
      // Never persist models.dev release_date into config: OpenCode maps it to
      // `time.released`, which hides/collapses the model in Desktop's picker.
      const persisted: EnrichedModel = { ...enriched }
      delete persisted.release_date
      models[result.id] = { ...persisted, ...(native && native.variants.length > 0 ? { variants: native.variants } : {}) }
      if (native?.thinking && (native.thinking.toggle || native.thinking.efforts.includes("none"))) {
        defaultOffThinking.add(result.id)
      }
      added.push(result.id)
    }

    if (added.length === 0) {
      return {
        ok: false,
        code: "invalid",
        message: `No model was added.${lookupError ? ` Last error: ${lookupError}` : ""}${skipped.length > 0 ? ` Skipped: ${skipped.join(", ")}.` : ""}`,
      }
    }

    let configPath: string
    let discoveryKept: boolean
    try {
      const result = await persistManualModels(directory, id, models, { signal })
      configPath = result.path
      discoveryKept = result.pluginConfigured
      noteSettingsSaved()
      // Honor the option this plugin just wrote without waiting for a plugin reload.
      if (discoveryKept) optionOverrides.set(id, { ...optionOverrides.get(id), discover: true })
      // Custom models default to thinking off ("none") when the model supports disabling it.
      if (defaultOffThinking.size > 0) {
        const current = optionOverrides.get(id) ?? { ...(discoveryKept ? { discover: true } : {}) }
        const modelOptions: Record<string, ModelOptions> = { ...(current.models ?? {}) }
        for (const modelID of defaultOffThinking) {
          modelOptions[modelID] = { ...(modelOptions[modelID] ?? {}), thinking: { enabled: false } }
        }
        optionOverrides.set(id, { ...current, models: modelOptions })
        if (discoveryKept) {
          for (const modelID of defaultOffThinking) {
            try {
              await persistModelThinking(directory, id, modelID, { enabled: false }, { signal })
            } catch {
              // Best effort: the session override still applies immediately.
            }
          }
          noteSettingsSaved()
        }
      }
    } catch (error) {
      if (signal.aborted || error instanceof ConfigError && error.code === "cancelled") throw new CancelledError()
      return { ok: false, code: "config_error", message: safeMessage(error) }
    }
    if (signal.aborted) {
      return { ok: false, code: "cancelled", message: `Cancelled after the model(s) were saved to ${configPath}; OpenCode picks them up on its next config reload.` }
    }

    // Reload so the config fold serves the new models immediately.
    try {
      await reloadHost(signal)
    } catch (error) {
      if (!(error instanceof CancelledError)) throw error
      return { ok: false, code: "cancelled", message: `Cancelled after the model(s) were saved to ${configPath}.` }
    }

    const bits: string[] = []
    if (type !== "chat") bits.push(`type: ${type}`)
    if (input.limit?.input !== undefined) bits.push(`max input ${input.limit.input}`)
    if (input.limit?.output !== undefined) bits.push(`max output ${input.limit.output}`)
    const suffix = bits.length > 0 ? ` (${bits.join(", ")})` : ""
    const lines = [`Added ${added.length} model(s) to '${id}' in ${configPath}${suffix}.`]
    if (skipped.length > 0) lines.push(`Skipped: ${skipped.join(", ")}.`)
    if (!discoveryKept) {
      lines.push(
        `Note: manual models make '${id}' config-owned, so dynamic discovery stops for it. ` +
          `To keep both, add "discover": true for '${id}' under this plugin's options (plugins[].options.providers).`,
      )
    }
    return { ok: true, message: lines.join(" "), added, skipped, configPath, discoveryKept }
  }
  function addModel(input: AddModelInput, call: CallOptions = {}): Promise<AddModelResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => addModelLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was saved." }),
    )
  }

  /**
   * Toggles the per-provider 5-hour auto refresh (default on; newly added providers start with
   * `autoRefresh: false`). Off also skips startup discovery for that provider. The session
   * override applies immediately; the setting is persisted under this plugin's options when
   * the config declares the plugin (`persisted: false` means session-only).
   */
  async function setAutoRefreshLocked(input: { readonly providerID: string; readonly enabled: boolean }, signal: AbortSignal): Promise<SetAutoRefreshResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    checkpoint(signal)
    // Only providers this plugin knows about (configured or session-added) can be toggled;
    // this keeps a typo from silently creating a dangling option entry. Wait briefly when a
    // config-save hot reload is still settling the freshly loaded plugin generation.
    const known = await waitForProvider(id, signal)
    if (!known) {
      return { ok: false, code: "invalid", message: `Provider '${id}' is not a configured dynamic provider.` }
    }
    // Session override first: the toggle works even when persistence is unavailable.
    optionOverrides.set(id, { ...optionOverrides.get(id), autoRefresh: input.enabled })
    syncAutoRefresh()
    let persisted: boolean
    let configPath: string | undefined
    try {
      const result = await persistAutoRefresh(host.location.directory, id, input.enabled, { signal })
      persisted = result.persisted
      configPath = result.path
      if (persisted) noteSettingsSaved()
    } catch (error) {
      if (signal.aborted || error instanceof CancelledError) throw new CancelledError()
      return {
        ok: false,
        code: "config_error",
        message: `Auto refresh for '${id}' applies to this session, but saving the setting failed: ${safeMessage(error)}`,
      }
    }
    checkpoint(signal)
    const lines = [`Auto refresh ${input.enabled ? "enabled" : "disabled"} for '${id}' (every 5 hours).`]
    if (!persisted) {
      lines.push(
        "Session only: your OpenCode config does not declare this plugin as an object entry, so the setting was not saved. " +
          `Add "plugins": [{ "package": "@plangto/opencode_fc_additionals_v2", "options": {} }] to your global opencode.json(c) to persist per-provider settings.`,
      )
    }
    return {
      ok: true,
      message: lines.join(" "),
      providerID: id,
      enabled: input.enabled,
      persisted,
      ...(persisted ? { configPath } : {}),
    }
  }

  function setAutoRefresh(
    input: { readonly providerID: string; readonly enabled: boolean },
    call: CallOptions = {},
  ): Promise<SetAutoRefreshResult> {
    const signal = link(call.signal)
    return serializeSettings(
      signal,
      () => setAutoRefreshLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  /**
   * Saves the per-provider/model thinking (on/off + effort) choice. The session override
   * applies immediately and the host is reloaded so the model's settings update; the choice
   * is persisted under `options.providers.<provider>.models.<model>.thinking` when the
   * project config declares this plugin (`persisted: false` means session-only).
   */
  async function setModelThinkingLocked(input: SetModelThinkingInput, signal: AbortSignal): Promise<SetModelThinkingResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const modelID = typeof input.modelID === "string" ? input.modelID.trim() : ""
    if (!modelID || modelID.includes("#") || modelID.length > 1024) {
      return { ok: false, code: "invalid", message: "Invalid model ID." }
    }
    checkpoint(signal)
    // Do not reject a configured provider just because a config-save reload is still folding.
    if (!(await waitForProvider(id, signal, false))) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' was not found on provider '${id}'.` }
    }
    const detail = statusModelDetails(id)?.find((entry) => entry.id === modelID)
    if (!detail) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' was not found on provider '${id}'.` }
    }
    const support = detail.thinking
    if (!support) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' does not expose configurable thinking options.` }
    }
    const requestedEffort = typeof input.effort === "string" && input.effort.trim().length > 0 ? input.effort.trim() : undefined
    let preference: ThinkingPreference
    if (input.enabled) {
      if (requestedEffort !== undefined && !support.efforts.includes(requestedEffort)) {
        const allowed = support.efforts.length > 0 ? support.efforts.join(", ") : "none"
        return { ok: false, code: "invalid", message: `Unsupported effort '${requestedEffort}' for '${modelID}'. Supported levels: ${allowed}.` }
      }
      if (requestedEffort === undefined && support.efforts.length > 0) {
        return { ok: false, code: "invalid", message: `An effort level is required for '${modelID}': ${support.efforts.join(", ")}.` }
      }
      preference = { enabled: true, ...(requestedEffort !== undefined ? { effort: requestedEffort } : {}) }
    } else {
      if (!support.toggle && !support.efforts.includes("none")) {
        return { ok: false, code: "invalid", message: `Thinking cannot be disabled for '${modelID}'.` }
      }
      preference = { enabled: false }
    }
    // Session override first: the choice works even when persistence is unavailable.
    const existing = optionOverrides.get(id) ?? {}
    const models: Record<string, ModelOptions> = { ...(existing.models ?? {}) }
    models[modelID] = { ...(models[modelID] ?? {}), thinking: preference }
    optionOverrides.set(id, { ...existing, models })
    let persisted = false
    let configPath: string | undefined
    try {
      const result = await persistModelThinking(host.location.directory, id, modelID, preference, { signal })
      persisted = result.persisted
      configPath = result.path
      if (persisted) noteSettingsSaved()
    } catch (error) {
      if (signal.aborted || error instanceof CancelledError) throw new CancelledError()
      return {
        ok: false,
        code: "config_error",
        message: `Thinking for '${id}/${modelID}' applies to this session, but saving the setting failed: ${safeMessage(error)}`,
      }
    }
    checkpoint(signal)
    try {
      await reloadHost(signal)
    } catch (error) {
      if (error instanceof CancelledError) {
        return {
          ok: false,
          code: "cancelled",
          message: `Cancelled after the thinking choice for '${id}/${modelID}' was set; it applies on the next config reload.`,
        }
      }
      throw error
    }
    const lines = [
      preference.enabled
        ? `Default thinking ${preference.effort ? `set to ${preference.effort}` : "enabled"} for '${id}/${modelID}'.`
        : `Default thinking disabled for '${id}/${modelID}'.`,
      "New chats use this default; switch the thinking level per chat in OpenCode's model picker.",
    ]
    if (!persisted) {
      lines.push(
        "Session only: your OpenCode config does not declare this plugin as an object entry, so the setting was not saved. " +
          `Add "plugins": [{ "package": "@plangto/opencode_fc_additionals_v2", "options": {} }] to your global opencode.json(c) to persist per-model settings.`,
      )
    }
    return {
      ok: true,
      message: lines.join(" "),
      providerID: id,
      modelID,
      enabled: preference.enabled,
      ...(preference.effort !== undefined ? { effort: preference.effort } : {}),
      persisted,
      ...(persisted ? { configPath } : {}),
    }
  }

  function setModelThinking(input: SetModelThinkingInput, call: CallOptions = {}): Promise<SetModelThinkingResult> {
    const signal = link(call.signal)
    return serializeSettings(
      signal,
      () => setModelThinkingLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  /**
   * Saves per-provider/model max context, input and output overrides. 0 restores the default
   * for that field, omitted fields keep their current override. Persisted under
   * `options.providers.<provider>.models.<model>.limit` when the config declares this plugin.
   */
  async function setModelLimitLocked(input: SetModelLimitInput, signal: AbortSignal): Promise<SetModelLimitResult> {
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const modelID = typeof input.modelID === "string" ? input.modelID.trim() : ""
    if (!modelID || modelID.includes("#") || modelID.length > 1024) {
      return { ok: false, code: "invalid", message: "Invalid model ID." }
    }
    const fields = (["context", "input", "output"] as const).filter((key) => input[key] !== undefined)
    if (fields.length === 0) {
      return { ok: false, code: "invalid", message: "Set at least one of context, input or output." }
    }
    for (const key of fields) {
      const value = input[key]
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100_000_000) {
        return { ok: false, code: "invalid", message: `${key} must be an integer between 0 and 100000000.` }
      }
    }
    checkpoint(signal)
    // Do not reject a configured provider just because a config-save reload is still folding.
    if (!(await waitForProvider(id, signal, false))) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' was not found on provider '${id}'.` }
    }
    const detail = statusModelDetails(id)?.find((entry) => entry.id === modelID)
    if (!detail) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' was not found on provider '${id}'.` }
    }
    const existing = modelLimitOverride(options, optionOverrides, id, modelID)
    const next: { context?: number; input?: number; output?: number } = { ...(existing ?? {}) }
    for (const key of fields) {
      const value = input[key] as number
      if (value === 0) delete next[key]
      else next[key] = value
    }
    const hasNext = Object.keys(next).length > 0
    // Session override first: the choice works even when persistence is unavailable.
    const session = optionOverrides.get(id) ?? {}
    const models: Record<string, ModelOptions> = { ...(session.models ?? {}) }
    const current: Record<string, unknown> = { ...(models[modelID] ?? {}) }
    if (hasNext) current.limit = { ...next }
    else if (existing !== undefined) current.limit = undefined
    else delete current.limit
    if (Object.keys(current).length === 0) delete models[modelID]
    else models[modelID] = current as ModelOptions
    optionOverrides.set(id, { ...session, models })
    let persisted = false
    let configPath: string | undefined
    try {
      const result = await persistModelLimit(host.location.directory, id, modelID, hasNext ? next : undefined, { signal })
      persisted = result.persisted
      configPath = result.path
      if (persisted) noteSettingsSaved()
    } catch (error) {
      if (signal.aborted || error instanceof CancelledError) throw new CancelledError()
      return {
        ok: false,
        code: "config_error",
        message: `Limits for '${id}/${modelID}' apply to this session, but saving the setting failed: ${safeMessage(error)}`,
      }
    }
    checkpoint(signal)
    try {
      await reloadHost(signal)
    } catch (error) {
      if (error instanceof CancelledError) {
        return {
          ok: false,
          code: "cancelled",
          message: `Cancelled after the limits for '${id}/${modelID}' were set; they apply on the next config reload.`,
        }
      }
      throw error
    }
    const summary = (["context", "input", "output"] as const)
      .filter((key) => next[key] !== undefined)
      .map((key) => `${key} ${next[key]}`)
      .join(", ")
    let message = hasNext ? `Limits for '${id}/${modelID}' saved: ${summary}.` : `Default limits restored for '${id}/${modelID}'.`
    if (!persisted) message += " Session only: config does not declare this plugin."
    return {
      ok: true,
      message,
      providerID: id,
      modelID,
      ...(hasNext ? { limit: { ...next } } : {}),
      persisted,
      ...(persisted ? { configPath } : {}),
    }
  }

  function setModelLimit(input: SetModelLimitInput, call: CallOptions = {}): Promise<SetModelLimitResult> {
    const signal = link(call.signal)
    return serializeSettings(
      signal,
      () => setModelLimitLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  /**
   * Saves the whole-request timeout for managed providers (seconds). OpenCode's provider
   * `settings.timeout` is written at fold time when the provider config leaves it unset;
   * persisted under the plugin entry's top-level options when the config declares this plugin.
   */
  async function setRequestTimeoutLocked(input: { readonly seconds: number }, signal: AbortSignal): Promise<SetRequestTimeoutResult> {
    const seconds = input.seconds
    if (
      typeof seconds !== "number" ||
      !Number.isInteger(seconds) ||
      seconds < MIN_REQUEST_TIMEOUT_SECONDS ||
      seconds > MAX_REQUEST_TIMEOUT_SECONDS
    ) {
      return {
        ok: false,
        code: "invalid",
        message: `Request timeout must be a whole number of seconds between ${MIN_REQUEST_TIMEOUT_SECONDS} and ${MAX_REQUEST_TIMEOUT_SECONDS}.`,
      }
    }
    checkpoint(signal)
    requestTimeoutSeconds = seconds
    let persisted = false
    let configPath: string | undefined
    try {
      const result = await persistRequestTimeout(host.location.directory, seconds, { signal })
      persisted = result.persisted
      configPath = result.path
      if (persisted) noteSettingsSaved()
    } catch (error) {
      if (signal.aborted || error instanceof CancelledError) throw new CancelledError()
      return {
        ok: false,
        code: "config_error",
        message: `Request timeout applies to this session, but saving the setting failed: ${safeMessage(error)}`,
      }
    }
    checkpoint(signal)
    try {
      await reloadHost(signal)
    } catch (error) {
      if (error instanceof CancelledError) {
        return {
          ok: false,
          code: "cancelled",
          message: `Cancelled after the request timeout was set to ${seconds}s; it applies on the next config reload.`,
        }
      }
      throw error
    }
    const lines = [
      `Provider request timeout set to ${seconds}s (${seconds * 1000} ms) for managed providers.`,
      "Providers with an explicit settings.timeout in your config keep their own value.",
    ]
    if (!persisted) {
      lines.push(
        "Session only: your OpenCode config does not declare this plugin as an object entry, so the setting was not saved.",
      )
    }
    return {
      ok: true,
      message: lines.join(" "),
      requestTimeoutSeconds: seconds,
      persisted,
      ...(persisted ? { configPath } : {}),
    }
  }

  function setRequestTimeout(
    input: { readonly seconds: number },
    call: CallOptions = {},
  ): Promise<SetRequestTimeoutResult> {
    const signal = link(call.signal)
    return serializeSettings(
      signal,
      () => setRequestTimeoutLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  /**
   * OpenCode's config changed (any layer). Its own config plugin reloads in response, and that
   * fold may interleave with one of this plugin's reloads (where it would count as self), so
   * ownership is re-checked now and once more shortly after, independent of fold timing.
   */
  function configChanged() {
    const recheck = () => {
      if (lifetime.signal.aborted) return
      if (needsOwnershipProbe()) ownershipStale = true
      scheduleReconcile({ pending: pending.size > 0, verify: inventory.size > 0, ownership: true })
    }
    recheck()
    if (followUp) clearTimeout(followUp)
    followUp = setTimeout(() => {
      followUp = undefined
      recheck()
    }, CONFIG_SETTLE)
  }

  // ── per-session context limits ──

  function unwrapData(value: unknown): unknown {
    return isRecord(value) && "data" in value ? value.data : value
  }

  function transcriptTokens(messages: unknown): number | undefined {
    const list = Array.isArray(messages)
      ? messages
      : isRecord(messages) && Array.isArray(messages.data)
        ? messages.data
        : isRecord(messages) && Array.isArray(messages.messages)
          ? messages.messages
          : undefined
    if (!list) return undefined
    for (let index = list.length - 1; index >= 0; index--) {
      const item = list[index]
      if (!isRecord(item)) continue
      const tokens = isRecord(item.tokens) ? item.tokens : isRecord(item.info) && isRecord(item.info.tokens) ? item.info.tokens : undefined
      const total = tokens ? tokenTotal(tokens) : undefined
      if (total !== undefined) return total
    }
    return undefined
  }

  function tokenTotal(tokens: Record<string, unknown>): number | undefined {
    const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined)
    const input = number(tokens.input)
    const output = number(tokens.output)
    const reasoning = number(tokens.reasoning)
    const cache = isRecord(tokens.cache) ? tokens.cache : undefined
    const read = number(cache?.read)
    const write = number(cache?.write)
    if (input === undefined && output === undefined && read === undefined && write === undefined) return undefined
    return Math.floor((input ?? 0) + (output ?? 0) + (reasoning ?? 0) + (read ?? 0) + (write ?? 0))
  }

  async function readSessionTokens(sessionID: string): Promise<number | undefined> {
    const context = host.session?.context
    if (!context) return latestContextTokens.get(sessionID)
    const running = sessionTokenReads.get(sessionID)
    if (running) return running
    const read = (async () => {
      try {
        const messages = unwrapData(await context({ sessionID }))
        const total = transcriptTokens(messages)
        if (total !== undefined) {
          latestContextTokens.set(sessionID, total)
          return total
        }
      } catch {
        // Fall back to the last observed value when the transcript cannot be read.
      }
      return latestContextTokens.get(sessionID)
    })()
    sessionTokenReads.set(sessionID, read)
    try {
      return await read
    } finally {
      if (sessionTokenReads.get(sessionID) === read) sessionTokenReads.delete(sessionID)
    }
  }

  function inboxIDOf(value: unknown): string | undefined {
    const data = unwrapData(value)
    if (!isRecord(data)) return undefined
    return typeof data.id === "string" && data.id.length > 0 ? data.id : undefined
  }

  /** Parent session ID when the session is a subagent run (OpenCode session info has a parentID). */
  async function parentOfSession(sessionID: string): Promise<string | undefined> {
    if (sessionParentCache.has(sessionID)) return sessionParentCache.get(sessionID) ?? undefined
    let parent: unknown
    try {
      const info = unwrapData(await host.session?.get?.({ sessionID }))
      if (isRecord(info)) parent = info.parentID ?? info.parentId
    } catch {
      parent = undefined
    }
    const parentID = typeof parent === "string" && parent.length > 0 ? parent : undefined
    sessionParentCache.set(sessionID, parentID ?? null)
    if (parentID) subagentSessions.add(sessionID)
    return parentID
  }

  /** Current-session setting wins; otherwise subagents use their parent session's subagent setting. */
  async function autoCompactSettingFor(sessionID: string): Promise<AutoCompactSetting | undefined> {
    await ensureInit()
    const own = sessionAutoCompact.get(sessionID)
    if (own) return own
    const parentID = await parentOfSession(sessionID)
    if (!parentID) return undefined
    return subagentAutoCompactByParent.get(parentID)
  }

  /** Clears queued/cached auto-compactions of one parent's subagent sessions when its setting changes. */
  async function resetSubagentAutoCompact(parentID: string): Promise<void> {
    for (const id of [...subagentSessions]) {
      if (sessionAutoCompact.has(id)) continue
      if (sessionParentCache.get(id) !== parentID) continue
      await cancelQueuedAutoCompact(id)
      autoCompactQueued.delete(id)
      autoCompactPending.delete(id)
      latestContextTokens.delete(id)
      freshEventTokens.delete(id)
    }
  }

  async function cancelQueuedAutoCompact(sessionID: string): Promise<boolean> {
    const inboxID = autoCompactQueued.get(sessionID)
    if (!inboxID) {
      autoCompactPending.delete(sessionID)
      return true
    }
    const cancel = host.session?.inbox?.cancel
    if (!cancel) return false
    try {
      await cancel({ sessionID, inboxID })
      autoCompactQueued.delete(sessionID)
      autoCompactPending.delete(sessionID)
      return true
    } catch {
      return false
    }
  }

  function triggerAutoCompact(sessionID: string, setting: AutoCompactSetting, observedTokens?: number): void {
    const used = observedTokens ?? latestContextTokens.get(sessionID)
    if (used === undefined) return
    latestContextTokens.set(sessionID, used)
    if (used < setting.tokens || autoCompactPending.has(sessionID)) return
    const compact = host.session?.compact
    if (!compact) return
    autoCompactPending.add(sessionID)
    void track(
      (async () => {
        try {
          const input: { readonly sessionID: string; readonly delivery?: "queue" } = {
            sessionID,
            ...(setting.queue ? { delivery: "queue" as const } : {}),
          }
          const result = await compact(input)
          const inboxID = inboxIDOf(result)
          if (inboxID) autoCompactQueued.set(sessionID, inboxID)
          // If the setting changed while the call was in flight, remove what was just queued.
          if ((await autoCompactSettingFor(sessionID)) !== setting) {
            autoCompactPending.delete(sessionID)
            if (inboxID) await cancelQueuedAutoCompact(sessionID)
          }
        } catch {
          autoCompactPending.delete(sessionID)
        }
      })(),
    ).catch(() => undefined)
  }

  async function maybeAutoCompact(sessionID: string, observedTokens?: number): Promise<void> {
    const setting = await autoCompactSettingFor(sessionID)
    if (!setting) return
    triggerAutoCompact(sessionID, setting, observedTokens)
  }

  /** Observes step/idle hooks and event payloads for per-session token usage. */
  async function handleSessionActivity(input: unknown): Promise<void> {
    if (!isRecord(input)) return
    const sessionID = typeof input.sessionID === "string" ? input.sessionID : undefined
    if (!sessionID) return
    // Skip the transcript read entirely for sessions that have no auto-compact setting
    // or that are already waiting for a compaction.
    if (autoCompactPending.has(sessionID)) return
    const setting = await autoCompactSettingFor(sessionID)
    if (!setting) return
    const tokens = isRecord(input.tokens) ? tokenTotal(input.tokens) : undefined
    if (tokens !== undefined) {
      latestContextTokens.set(sessionID, tokens)
      triggerAutoCompact(sessionID, setting, tokens)
      return
    }
    // Trigger immediately when an already observed count is at/past the threshold, so a
    // compaction does not wait for the transcript read. The cache is cleared on compaction
    // completion and setting changes, so a high cached value is still current.
    const cached = latestContextTokens.get(sessionID)
    if (cached !== undefined) {
      triggerAutoCompact(sessionID, setting, cached)
      // A step event just delivered final tokens; the following hook can reuse them.
      const freshAt = freshEventTokens.get(sessionID)
      if (freshAt !== undefined && Date.now() - freshAt <= EVENT_TOKENS_FRESH_MS) return
    }
    // Hooks do not carry token counts, so read the current transcript instead of reusing a
    // cached value that may predate the last step. Overlapping step/idle hooks share one read.
    const used = await readSessionTokens(sessionID)
    const current = await autoCompactSettingFor(sessionID)
    if (!current) return
    if (used !== undefined) latestContextTokens.set(sessionID, used)
    if (used === undefined) triggerAutoCompact(sessionID, current)
    else triggerAutoCompact(sessionID, current, used)
  }

  /** Handles session lifecycle/usage events from the host event stream. */
  function handleSessionEvent(event: unknown): void {
    if (!isRecord(event)) return
    const type = event.type
    const data = isRecord(event.data) ? event.data : event
    if (type === "session.step.ended" || type === "session.step.failed") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      const tokens = isRecord(data.tokens) ? tokenTotal(data.tokens) : undefined
      if (sessionID && tokens !== undefined) {
        latestContextTokens.set(sessionID, tokens)
        freshEventTokens.set(sessionID, Date.now())
        void maybeAutoCompact(sessionID, tokens)
      }
      return
    }
    if (type === "session.compaction.started") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (sessionID) {
        autoCompactPending.add(sessionID)
        autoCompactQueued.delete(sessionID)
        freshEventTokens.delete(sessionID)
      }
      return
    }
    if (type === "session.inbox.delivered" || type === "session.inbox.cancelled") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      const inboxID = typeof data.inboxID === "string" ? data.inboxID : undefined
      if (!sessionID || !inboxID) return
      if (autoCompactQueued.get(sessionID) !== inboxID) return
      autoCompactQueued.delete(sessionID)
      if (type === "session.inbox.cancelled") autoCompactPending.delete(sessionID)
      return
    }
    if (type === "session.compaction.ended" || type === "session.compaction.failed") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (!sessionID) return
      autoCompactPending.delete(sessionID)
      autoCompactQueued.delete(sessionID)
      freshEventTokens.delete(sessionID)
      if (type === "session.compaction.ended") {
        // Compaction token usage describes the summary call, not the remaining context.
        latestContextTokens.delete(sessionID)
      }
      return
    }
    if (type === "session.deleted") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (!sessionID) return
      sessionAutoCompact.delete(sessionID)
      subagentAutoCompactByParent.delete(sessionID)
      sessionParentCache.delete(sessionID)
      subagentSessions.delete(sessionID)
      latestContextTokens.delete(sessionID)
      freshEventTokens.delete(sessionID)
      autoCompactPending.delete(sessionID)
      autoCompactQueued.delete(sessionID)
      sessionThinking.delete(sessionID)
      sessionOverrides.delete(sessionID)
      void host.storage?.remove(`${SESSION_THINKING_STORAGE_PREFIX}${sessionID}`).catch(() => undefined)
      void host.storage?.remove(`${SESSION_AUTO_COMPACT_STORAGE_PREFIX}${sessionID}`).catch(() => undefined)
      void host.storage?.remove(`${SUBAGENT_AUTO_COMPACT_STORAGE_PREFIX}${sessionID}`).catch(() => undefined)
      void host.storage?.remove(`${SESSION_CONTEXT_STORAGE_PREFIX}${sessionID}`).catch(() => undefined)
    }
  }

  let initPromise: Promise<void> | undefined

  function ensureInit(): Promise<void> {
    if (!initPromise) initPromise = initSessionOverrides().catch(() => undefined)
    return initPromise
  }

  async function initSessionOverrides(): Promise<void> {
    const storage = host.storage
    if (!storage?.scan) return
    try {
      // Read the independent setting groups in parallel so plugin loading stays fast.
      const [scanned, autoScanned, thinkingScanned, subagentScanned] = (await Promise.all([
        storage.scan({ prefix: SESSION_CONTEXT_STORAGE_PREFIX, limit: 10_000 }),
        storage.scan({ prefix: SESSION_AUTO_COMPACT_STORAGE_PREFIX, limit: 10_000 }),
        storage.scan({ prefix: SESSION_THINKING_STORAGE_PREFIX, limit: 10_000 }),
        storage.scan({ prefix: SUBAGENT_AUTO_COMPACT_STORAGE_PREFIX, limit: 10_000 }),
      ])) as unknown[]
      const entries = isRecord(scanned) && Array.isArray(scanned.entries) ? scanned.entries : []
      for (const item of entries) {
        const value = isRecord(item) ? item.value : undefined
        if (!isRecord(value)) continue
        const { sessionID, providerID, id, baseID, context } = value
        if (typeof sessionID !== "string" || sessionID.length === 0 || sessionID.length > 256) continue
        if (typeof providerID !== "string" || providerID.length === 0) continue
        if (typeof id !== "string" || id.length === 0 || typeof baseID !== "string" || baseID.length === 0) continue
        if (typeof context !== "number" || !Number.isInteger(context) || context < SESSION_CONTEXT_MIN || context > SESSION_CONTEXT_MAX) continue
        if (parseDerivedContextModelID(id)?.baseID !== baseID) continue
        sessionOverrides.set(sessionID, { sessionID, providerID, id, baseID, context })
      }
      const autoEntries = isRecord(autoScanned) && Array.isArray(autoScanned.entries) ? autoScanned.entries : []
      for (const item of autoEntries) {
        const value = isRecord(item) ? item.value : undefined
        const key = isRecord(item) && typeof item.key === "string" ? item.key : undefined
        if (!key) continue
        const sessionID = key.slice(SESSION_AUTO_COMPACT_STORAGE_PREFIX.length)
        const tokens = isRecord(value) ? value.tokens : value
        const queue = isRecord(value) && value.queue === true
        if (!sessionID || sessionID.length > 256) continue
        if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < SESSION_AUTO_COMPACT_MIN || tokens > SESSION_AUTO_COMPACT_MAX) continue
        sessionAutoCompact.set(sessionID, { tokens, queue })
      }
      const subagentEntries = isRecord(subagentScanned) && Array.isArray(subagentScanned.entries) ? subagentScanned.entries : []
      for (const item of subagentEntries) {
        const value = isRecord(item) ? item.value : undefined
        const key = isRecord(item) && typeof item.key === "string" ? item.key : undefined
        if (!key || !isRecord(value)) continue
        const parentID = key.slice(SUBAGENT_AUTO_COMPACT_STORAGE_PREFIX.length)
        const tokens = value.tokens
        const queue = value.queue === true
        if (!parentID || parentID.length > 256) continue
        if (typeof tokens === "number" && Number.isInteger(tokens) && tokens >= SESSION_AUTO_COMPACT_MIN && tokens <= SESSION_AUTO_COMPACT_MAX) {
          subagentAutoCompactByParent.set(parentID, { tokens, queue })
        }
      }
      const thinkingEntries = isRecord(thinkingScanned) && Array.isArray(thinkingScanned.entries) ? thinkingScanned.entries : []
      for (const item of thinkingEntries) {
        const value = isRecord(item) ? item.value : undefined
        const key = isRecord(item) && typeof item.key === "string" ? item.key : undefined
        if (!isRecord(value)) continue
        const sessionID =
          typeof value.sessionID === "string" && value.sessionID.length > 0 && value.sessionID.length <= 256
            ? value.sessionID
            : key?.startsWith(SESSION_THINKING_STORAGE_PREFIX)
              ? key.slice(SESSION_THINKING_STORAGE_PREFIX.length)
              : undefined
        if (!sessionID) continue
        const models = Array.isArray(value.models) ? value.models : []
        for (const raw of models) {
          if (!isRecord(raw)) continue
          const providerID = typeof raw.providerID === "string" ? raw.providerID : ""
          const modelID = typeof raw.modelID === "string" ? raw.modelID : ""
          if (validateProviderId(providerID) !== null || !modelID || modelID.length > 1024 || modelID.includes("#")) continue
          if (typeof raw.enabled !== "boolean") continue
          const effort = typeof raw.effort === "string" && raw.effort.length > 0 && raw.effort.length <= 64 ? raw.effort : undefined
          if (raw.effort !== undefined && effort === undefined) continue
          rememberSessionThinking(sessionID, providerID, modelID, {
            enabled: raw.enabled,
            ...(raw.enabled && effort !== undefined ? { effort } : {}),
          })
        }
      }
    } catch {
      // Storage is optional; overrides still work for this run.
    }
  }

  async function readSessionModel(sessionID: string): Promise<{ readonly providerID: string; readonly id: string; readonly variant?: string } | undefined> {
    const session = host.session
    if (!session?.get) return undefined
    try {
      const info = unwrapData(await session.get({ sessionID }))
      const model = isRecord(info) ? info.model : undefined
      if (!isRecord(model)) return undefined
      if (typeof model.providerID !== "string" || typeof model.id !== "string") return undefined
      const variant = typeof model.variant === "string" && model.variant.length > 0 ? model.variant : undefined
      return { providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) }
    } catch {
      return undefined
    }
  }

  function defaultContextOf(providerID: string, modelID: string): number | undefined {
    const baseID = parseDerivedContextModelID(modelID)?.baseID ?? modelID
    return modelCatalog.get(catalogKey(providerID, baseID))?.limit.context
  }

  function forgetSessionOverride(sessionID: string): SessionOverride | undefined {
    const previous = sessionOverrides.get(sessionID)
    sessionOverrides.delete(sessionID)
    return previous
  }

  async function persistSessionOverride(sessionID: string, entry: SessionOverride | undefined): Promise<boolean> {
    const storage = host.storage
    if (!storage) return false
    try {
      if (entry) await storage.set(`${SESSION_CONTEXT_STORAGE_PREFIX}${sessionID}`, { ...entry })
      else await storage.remove(`${SESSION_CONTEXT_STORAGE_PREFIX}${sessionID}`)
      return true
    } catch {
      return false
    }
  }

  const thinkingKey = (providerID: string, modelID: string) => `${providerID}\u0000${modelID}`

  function thinkingSupportFor(providerID: string, modelID: string) {
    const details = statusModelDetails(providerID)
    const direct = details?.find((entry) => entry.id === modelID)
    if (direct) return direct.thinking
    return details?.find((entry) => parseDerivedContextModelID(entry.id)?.baseID === modelID)?.thinking
  }

  /** Resolves a thinking choice to the variant ID created by the model transform. */
  function variantForThinking(preference: ThinkingPreference, support: ModelDetail["thinking"]): string | undefined {
    if (!support) return undefined
    const ids = new Set<string>(support.efforts)
    if (support.toggle && !ids.has("none") && !ids.has("off")) ids.add("off")
    if (support.efforts.length === 0 && support.toggle) ids.add("on")
    return thinkingVariant(preference, [...ids].map((id) => ({ id })))
  }

  function preferenceFromVariant(variant: string | undefined, support: ModelDetail["thinking"]): ThinkingPreference | undefined {
    if (!variant) return undefined
    if (variant === "off" || variant === "none") return { enabled: false }
    if (variant === "on") return { enabled: true }
    if (support?.efforts.includes(variant)) return { enabled: true, effort: variant }
    return undefined
  }

  function sessionThinkingFor(sessionID: string, providerID: string, modelID: string): SessionThinkingChoice | undefined {
    return sessionThinking.get(sessionID)?.get(thinkingKey(providerID, modelID))
  }

  function rememberSessionThinking(sessionID: string, providerID: string, modelID: string, preference: ThinkingPreference): void {
    let choices = sessionThinking.get(sessionID)
    if (!choices) {
      choices = new Map()
      sessionThinking.set(sessionID, choices)
    }
    choices.set(thinkingKey(providerID, modelID), { providerID, modelID, preference })
  }

  function sessionThinkingList(sessionID: string): SessionThinkingEntry[] {
    const choices = sessionThinking.get(sessionID)
    if (!choices || choices.size === 0) return []
    return [...choices.values()]
      .map((choice) => ({
        providerID: choice.providerID,
        modelID: choice.modelID,
        enabled: choice.preference.enabled,
        ...(choice.preference.effort !== undefined ? { effort: choice.preference.effort } : {}),
      }))
      .sort((a, b) => `${a.providerID}\u0000${a.modelID}`.localeCompare(`${b.providerID}\u0000${b.modelID}`))
  }

  async function persistSessionThinking(sessionID: string): Promise<boolean> {
    const storage = host.storage
    if (!storage) return false
    const models = sessionThinkingList(sessionID).map((entry) => ({ ...entry }))
    try {
      if (models.length === 0) await storage.remove(`${SESSION_THINKING_STORAGE_PREFIX}${sessionID}`)
      else await storage.set(`${SESSION_THINKING_STORAGE_PREFIX}${sessionID}`, { sessionID, models })
      return true
    } catch {
      return false
    }
  }

  /** Applies the stored thinking choice for the session's current model through its native variant. */
  async function syncSessionThinking(sessionID: string, options: { readonly syncNativeVariant: boolean }): Promise<{ readonly applied: boolean; readonly matched: boolean; readonly message?: string }> {
    const session = host.session
    if (!session?.get || !session.switchModel) return { applied: false, matched: false }
    const model = await readSessionModel(sessionID)
    if (!model) return { applied: false, matched: false }
    const baseID = parseDerivedContextModelID(model.id)?.baseID ?? model.id
    const support = thinkingSupportFor(model.providerID, baseID)
    const existing = sessionThinkingFor(sessionID, model.providerID, baseID)
    if (options.syncNativeVariant && model.variant !== undefined) {
      const nativePreference = preferenceFromVariant(model.variant, support)
      if (nativePreference) {
        if (
          existing === undefined ||
          existing.preference.enabled !== nativePreference.enabled ||
          existing.preference.effort !== nativePreference.effort
        ) {
          rememberSessionThinking(sessionID, model.providerID, baseID, nativePreference)
          await persistSessionThinking(sessionID)
        }
        return { applied: true, matched: true }
      }
    }
    if (!existing) return { applied: false, matched: true }
    const variant = variantForThinking(existing.preference, support)
    if (!variant) return { applied: false, matched: true }
    if (variant === model.variant) return { applied: true, matched: true }
    try {
      await session.switchModel({
        sessionID,
        model: { providerID: model.providerID, id: model.id, variant },
      })
      return { applied: true, matched: true }
    } catch (error) {
      return { applied: false, matched: true, message: safeMessage(error) }
    }
  }

  async function getSessionContextLocked(input: { readonly sessionID: string }, signal: AbortSignal): Promise<SessionContextInfo> {
    const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID) return { sessionID: "" }
    await ensureInit()
    await ensureObserved(signal)
    const model = await readSessionModel(sessionID)
    const parsed = model ? parseDerivedContextModelID(model.id) : undefined
    const override = sessionOverrides.get(sessionID)
    const baseID = parsed?.baseID ?? model?.id
    const context = override?.context ?? parsed?.context
    const defaultContext = model && baseID ? defaultContextOf(model.providerID, baseID) : undefined
    const autoCompact = sessionAutoCompact.get(sessionID)
    const subagentAutoCompact = subagentAutoCompactByParent.get(sessionID)
    const usedTokens = await readSessionTokens(sessionID)
    const thinkingPreferences = sessionThinkingList(sessionID)
    return {
      sessionID,
      ...(model ? { providerID: model.providerID } : {}),
      ...(baseID ? { modelID: baseID } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(defaultContext !== undefined ? { defaultContext } : {}),
      ...(autoCompact !== undefined ? { autoCompactAt: autoCompact.tokens, autoCompactQueue: autoCompact.queue } : {}),
      ...(subagentAutoCompact !== undefined
        ? { subagentAutoCompactAt: subagentAutoCompact.tokens, subagentAutoCompactQueue: subagentAutoCompact.queue }
        : {}),
      ...(usedTokens !== undefined ? { usedTokens } : {}),
      ...(thinkingPreferences.length > 0 ? { thinkingPreferences } : {}),
    }
  }

  async function setSessionAutoCompactLocked(
    input: SetSessionAutoCompactInput,
    signal: AbortSignal,
  ): Promise<SetSessionAutoCompactResult> {
    const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID || sessionID.length > 256) return { ok: false, code: "invalid", message: "Invalid session ID." }
    const tokens = input.tokens
    if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 0 || tokens > SESSION_AUTO_COMPACT_MAX) {
      return { ok: false, code: "invalid", message: "Auto-compact threshold must be a whole number between 0 and 100000000 (0 turns it off)." }
    }
    if (tokens !== 0 && tokens < SESSION_AUTO_COMPACT_MIN) {
      return { ok: false, code: "invalid", message: `Auto-compact threshold must be at least ${SESSION_AUTO_COMPACT_MIN} tokens (or 0 to turn it off).` }
    }
    if (input.queue !== undefined && typeof input.queue !== "boolean") {
      return { ok: false, code: "invalid", message: "Queue must be true or false." }
    }
    const subagentTokens = input.subagentTokens
    if (subagentTokens !== undefined) {
      if (typeof subagentTokens !== "number" || !Number.isInteger(subagentTokens) || subagentTokens < 0 || subagentTokens > SESSION_AUTO_COMPACT_MAX) {
        return { ok: false, code: "invalid", message: "Subagents auto-compact threshold must be a whole number between 0 and 100000000 (0 turns it off)." }
      }
      if (subagentTokens !== 0 && subagentTokens < SESSION_AUTO_COMPACT_MIN) {
        return { ok: false, code: "invalid", message: `Subagents auto-compact threshold must be at least ${SESSION_AUTO_COMPACT_MIN} tokens (or 0 to turn it off).` }
      }
    }
    if (input.subagentQueue !== undefined && typeof input.subagentQueue !== "boolean") {
      return { ok: false, code: "invalid", message: "Subagents queue must be true or false." }
    }
    const queue = input.queue === true
    const subagentQueue = input.subagentQueue === true
    await ensureInit()
    await ensureObserved(signal)
    const storage = host.storage
    let persisted = true
    try {
      if (tokens === 0) {
        sessionAutoCompact.delete(sessionID)
        latestContextTokens.delete(sessionID)
        await cancelQueuedAutoCompact(sessionID)
        autoCompactQueued.delete(sessionID)
        autoCompactPending.delete(sessionID)
        if (storage) await storage.remove(`${SESSION_AUTO_COMPACT_STORAGE_PREFIX}${sessionID}`)
      } else {
        const previous = sessionAutoCompact.get(sessionID)
        // A changed setting must wait for a fresh transcript read before it can trigger.
        latestContextTokens.delete(sessionID)
        freshEventTokens.delete(sessionID)
        sessionAutoCompact.set(sessionID, { tokens, queue })
        // Changing the threshold/mode must not trigger compaction by itself, but an already
        // queued auto-compaction is removed so it cannot run under the old setting.
        if (previous !== undefined) {
          const canceled = await cancelQueuedAutoCompact(sessionID)
          if (canceled || !autoCompactQueued.has(sessionID)) autoCompactPending.delete(sessionID)
        } else {
          autoCompactPending.delete(sessionID)
        }
        if (storage) {
          await storage.set(`${SESSION_AUTO_COMPACT_STORAGE_PREFIX}${sessionID}`, { tokens, ...(queue ? { queue: true } : {}) })
        }
      }
      if (subagentTokens !== undefined) {
        if (subagentTokens === 0) {
          subagentAutoCompactByParent.delete(sessionID)
          await resetSubagentAutoCompact(sessionID)
          if (storage) await storage.remove(`${SUBAGENT_AUTO_COMPACT_STORAGE_PREFIX}${sessionID}`)
        } else {
          subagentAutoCompactByParent.set(sessionID, { tokens: subagentTokens, queue: subagentQueue })
          await resetSubagentAutoCompact(sessionID)
          if (storage) {
            await storage.set(`${SUBAGENT_AUTO_COMPACT_STORAGE_PREFIX}${sessionID}`, { tokens: subagentTokens, ...(subagentQueue ? { queue: true } : {}) })
          }
        }
      }
    } catch {
      persisted = false
    }
    let message =
      tokens === 0
        ? "Session auto-compact turned off."
        : `Session auto-compact set at ${formatTokens(tokens)} tokens${queue ? " (queued)" : ""}.${persisted ? "" : " Applies to this OpenCode run."}`
    if (subagentTokens !== undefined) {
      message +=
        subagentTokens === 0
          ? " Subagents auto-compact turned off."
          : ` Subagents auto-compact set at ${formatTokens(subagentTokens)} tokens${subagentQueue ? " (queued)" : ""}.${persisted ? "" : " Applies to this OpenCode run."}`
    }
    return {
      ok: true,
      message,
      sessionID,
      ...(tokens > 0 ? { autoCompactAt: tokens, autoCompactQueue: queue } : {}),
      ...(subagentTokens !== undefined && subagentTokens > 0
        ? { subagentAutoCompactAt: subagentTokens, subagentAutoCompactQueue: subagentQueue }
        : {}),
    }
  }

  function setSessionAutoCompact(
    input: SetSessionAutoCompactInput,
    call: CallOptions = {},
  ): Promise<SetSessionAutoCompactResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => setSessionAutoCompactLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  async function setSessionThinkingLocked(input: SetSessionThinkingInput, signal: AbortSignal): Promise<SetSessionThinkingResult> {
    const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID || sessionID.length > 256) return { ok: false, code: "invalid", message: "Invalid session ID." }
    await ensureInit()
    const idError = validateProviderId(input.providerID)
    if (idError) return { ok: false, code: "invalid", message: idError }
    const id = input.providerID
    const modelID = typeof input.modelID === "string" ? input.modelID.trim() : ""
    if (!modelID || modelID.includes("#") || modelID.length > 1024) {
      return { ok: false, code: "invalid", message: "Invalid model ID." }
    }
    if (!host.session?.get || !host.session.switchModel) {
      return { ok: false, code: "config_error", message: "This OpenCode version does not expose the session API needed to set per-session thinking." }
    }
    checkpoint(signal)
    if (!(await waitForProvider(id, signal, false))) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' was not found on provider '${id}'.` }
    }
    const detail = statusModelDetails(id)?.find((entry) => entry.id === modelID)
    if (!detail) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' was not found on provider '${id}'.` }
    }
    const support = detail.thinking
    if (!support) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' does not expose configurable thinking options.` }
    }
    const requestedEffort = typeof input.effort === "string" && input.effort.trim().length > 0 ? input.effort.trim() : undefined
    let preference: ThinkingPreference
    if (input.enabled) {
      if (requestedEffort !== undefined && !support.efforts.includes(requestedEffort)) {
        const allowed = support.efforts.length > 0 ? support.efforts.join(", ") : "none"
        return { ok: false, code: "invalid", message: `Unsupported effort '${requestedEffort}' for '${modelID}'. Supported levels: ${allowed}.` }
      }
      if (requestedEffort === undefined && support.efforts.length > 0) {
        return { ok: false, code: "invalid", message: `An effort level is required for '${modelID}': ${support.efforts.join(", ")}.` }
      }
      preference = { enabled: true, ...(requestedEffort !== undefined ? { effort: requestedEffort } : {}) }
    } else {
      if (!support.toggle && !support.efforts.includes("none")) {
        return { ok: false, code: "invalid", message: `Thinking cannot be disabled for '${modelID}'.` }
      }
      preference = { enabled: false }
    }
    const variant = variantForThinking(preference, support)
    if (!variant) {
      return { ok: false, code: "invalid", message: `Model '${modelID}' does not expose a variant for that thinking choice.` }
    }
    await ensureObserved(signal)
    const model = await readSessionModel(sessionID)
    const baseID = model ? parseDerivedContextModelID(model.id)?.baseID ?? model.id : undefined
    const currentMatch = model !== undefined && baseID === modelID && model.providerID === id
    // Apply first so a failed switch does not leave a misleading stored choice behind.
    let applied = false
    if (currentMatch && model) {
      try {
        if (model.variant !== variant) {
          await host.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.id, variant } })
        }
        applied = true
      } catch (error) {
        return { ok: false, code: "config_error", message: `Session thinking was not changed: ${safeMessage(error)}` }
      }
    }
    rememberSessionThinking(sessionID, id, modelID, preference)
    const persisted = await persistSessionThinking(sessionID)
    const label = preference.enabled ? (preference.effort ? `set to ${preference.effort}` : "enabled") : "disabled"
    const message = applied
      ? `Session thinking ${label} for '${id}/${modelID}'. This chat uses it; other sessions keep their own level.${persisted ? "" : " Applies to this OpenCode run."}`
      : `Session thinking ${label} for '${id}/${modelID}' is saved for this chat and applies when this session uses that model; other sessions are unchanged.${persisted ? "" : " Applies to this OpenCode run."}`
    return {
      ok: true,
      message,
      sessionID,
      providerID: id,
      modelID,
      enabled: preference.enabled,
      ...(preference.effort !== undefined ? { effort: preference.effort } : {}),
      applied,
      persisted,
    }
  }

  function setSessionThinking(input: SetSessionThinkingInput, call: CallOptions = {}): Promise<SetSessionThinkingResult> {
    const signal = link(call.signal)
    return serializeSettings(
      signal,
      () => setSessionThinkingLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  async function setSessionContextLocked(input: SetSessionContextInput, signal: AbortSignal): Promise<SetSessionContextResult> {
    const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID || sessionID.length > 256) return { ok: false, code: "invalid", message: "Invalid session ID." }
    await ensureInit()
    const hasContext = input.context !== undefined
    const context = input.context
    if (hasContext && (typeof context !== "number" || !Number.isInteger(context) || context < 0 || context > SESSION_CONTEXT_MAX)) {
      return { ok: false, code: "invalid", message: "Context limit must be a whole number between 0 and 100000000 (0 resets to the model default)." }
    }
    if (context !== undefined && context !== 0 && context < SESSION_CONTEXT_MIN) {
      return { ok: false, code: "invalid", message: `Context limit must be at least ${SESSION_CONTEXT_MIN} tokens (or 0 to reset).` }
    }
    if (!host.session?.get || !host.session.switchModel) {
      return { ok: false, code: "config_error", message: "This OpenCode version does not expose the session API needed to change a session context limit." }
    }
    await ensureObserved(signal)
    const model = await readSessionModel(sessionID)
    if (!model) {
      return { ok: false, code: "invalid", message: "Session has no model yet. Send a message first, then set the context limit." }
    }
    const parsed = parseDerivedContextModelID(model.id)
    const baseID = parsed?.baseID ?? model.id
    const defaultContext = defaultContextOf(model.providerID, baseID)
    const reset = !hasContext || context === 0
    const previous = sessionOverrides.get(sessionID)
    const targetID = reset ? baseID : derivedContextModelID(baseID, context as number)
    let nextOverride: SessionOverride | undefined
    if (reset) {
      forgetSessionOverride(sessionID)
    } else {
      nextOverride = { sessionID, providerID: model.providerID, id: targetID, baseID, context: context as number }
      sessionOverrides.set(sessionID, nextOverride)
      try {
        await reloadModels(signal)
      } catch (error) {
        if (previous) sessionOverrides.set(sessionID, previous)
        else sessionOverrides.delete(sessionID)
        return { ok: false, code: "cancelled", message: `Session context was not changed: ${safeMessage(error)}` }
      }
    }
    if (model.id !== targetID) {
      try {
        await host.session.switchModel({
          sessionID,
          model: { providerID: model.providerID, id: targetID, ...(model.variant ? { variant: model.variant } : {}) },
        })
      } catch (error) {
        if (nextOverride) {
          if (previous) sessionOverrides.set(sessionID, previous)
          else sessionOverrides.delete(sessionID)
          await reloadModels(signal).catch(() => undefined)
        } else if (previous) {
          sessionOverrides.set(sessionID, previous)
        }
        return { ok: false, code: "config_error", message: `Session context was not changed: ${safeMessage(error)}` }
      }
    }
    if (reset && previous) await reloadModels(signal).catch(() => undefined)
    const persisted = await persistSessionOverride(sessionID, reset ? undefined : nextOverride)
    const compactAt = reset ? "" : ` Auto-compaction starts near ${formatTokens(autoCompactThreshold(context as number))} tokens.`
    const message = reset
      ? `Session context limit reset to the model default${defaultContext ? ` (${formatTokens(defaultContext)} tokens)` : ""}.${persisted ? "" : " Applies to this OpenCode run."}`
      : `Session context limit set to ${formatTokens(context as number)} tokens for this session.${compactAt}${persisted ? "" : " Applies to this OpenCode run."}`
    return {
      ok: true,
      message,
      sessionID,
      providerID: model.providerID,
      modelID: reset ? baseID : targetID,
      ...(reset ? {} : { context: context as number }),
      ...(defaultContext !== undefined ? { defaultContext } : {}),
    }
  }

  function setSessionContext(input: SetSessionContextInput, call: CallOptions = {}): Promise<SetSessionContextResult> {
    const signal = link(call.signal)
    return serialize(
      signal,
      () => setSessionContextLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed." }),
    )
  }

  function init(): Promise<void> {
    return ensureInit()
  }

  function getSessionContext(input: { readonly sessionID: string }, call: CallOptions = {}): Promise<SessionContextInfo> {
    const signal = link(call.signal)
    const fallback = () => ({ sessionID: typeof input.sessionID === "string" ? input.sessionID : "" })
    return serialize(signal, () => getSessionContextLocked(input, signal), fallback)
  }

  /** Keeps an active per-session override and thinking choice when a prompt starts. */
  async function handleSessionPrompt(sessionID: string): Promise<void> {
    await ensureInit()
    const override = sessionOverrides.get(sessionID)
    if (override && host.session?.switchModel) {
      const model = await readSessionModel(sessionID)
      if (model) {
        if (model.providerID === override.providerID && model.id === override.baseID) {
          await host.session.switchModel({
            sessionID,
            model: { providerID: override.providerID, id: override.id, ...(model.variant ? { variant: model.variant } : {}) },
          })
        } else if (!(model.providerID === override.providerID && model.id === override.id)) {
          forgetSessionOverride(sessionID)
          await persistSessionOverride(sessionID, undefined)
        }
      }
    }
    // Native OpenCode variant changes made in the model picker update the session choice;
    // a stored choice is re-applied when a prompt re-sends the base model without a variant.
    await syncSessionThinking(sessionID, { syncNativeVariant: true })
  }

  /** Re-checks providers when OpenCode reports a credential being added, switched or removed, or a config change. */
  function watchConnections() {
    const events = host.event
    if (!events?.subscribe) return
    void (async () => {
      try {
        for await (const event of events.subscribe({ signal: lifetime.signal })) {
          if (lifetime.signal.aborted) break
          const type = (event as { type?: unknown }).type
          if (type === "credential.updated" || type === "credential.switched") scheduleReconcile({ verify: true })
          if (type === "config.updated") configChanged()
          if (typeof type === "string" && type.startsWith("session.")) handleSessionEvent(event)
        }
      } catch {
        // Stream unavailable or closed: explicit refresh still re-resolves the active connection.
      }
    })()
  }

  return {
    init,
    transformProviders,
    transformIntegrations,
    observeModels,
    refresh,
    addProvider,
    addModel,
    getSessionContext,
    setSessionContext,
    setSessionThinking,
    setSessionAutoCompact,
    handleSessionPrompt,
    handleSessionActivity,
    requestTimeoutSeconds: () => requestTimeoutSeconds,
    setRequestTimeout,
    getSettings: (): SettingsInfo => ({ requestTimeoutSeconds }),
    addAccount,
    editAccount,
    getAccountKey,
    switchAccount,
    removeAccount,
    removeProvider,
    removeModel,
    updateProvider,
    setAutoRefresh,
    setModelThinking,
    setModelLimit,
    status,
    /** Providers that currently have an auto refresh timer armed (inspection seam). */
    scheduledAutoRefresh: (): readonly string[] => [...autoTimers.keys()].sort(),
    /** Starts the one startup discovery and credential change tracking. */
    start() {
      watchConnections()
      syncAutoRefresh()
      void warmModelsDevCatalog()
        .then((refreshed) => {
          if (!refreshed || lifetime.signal.aborted) return
          // A provider hidden before the catalog loaded (for example because the host catalog
          // already had models with its ID) can become eligible now; re-fold and discover it.
          scheduleReconcile({ reload: true })
        })
        .catch(() => undefined)
      scheduleReconcile({ discover: true })
    },
    /** Status after work already in flight at call time settles (does not occupy the mutation queue). */
    settledStatus: (call: CallOptions = {}) => {
      const signal = link(call.signal)
      const pending = queue
      return new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        let finished = false
        const finish = () => {
          if (finished) return
          finished = true
          signal.removeEventListener("abort", onAbort)
          resolve()
        }
        const onAbort = () => finish()
        signal.addEventListener("abort", onAbort, { once: true })
        void pending.then(finish, finish)
      }).then(async () => {
        if (signal.aborted) return status()
        await waitForStartupDiscovery(signal)
        if (signal.aborted) return status()
        await refreshAccountCache(false)
        return status()
      })
    },
    /**
     * Stops admission, aborts in-flight discovery, settles queued callers as cancelled,
     * and resolves once no further side effects can happen (bounded wait).
     */
    async dispose() {
      if (!lifetime.signal.aborted) lifetime.abort()
      if (timer) clearTimeout(timer)
      timer = undefined
      if (followUp) clearTimeout(followUp)
      followUp = undefined
      for (const [, handle] of autoTimers) clearTimeout(handle)
      autoTimers.clear()
      autoCompactPending.clear()
      autoCompactQueued.clear()
      sessionTokenReads.clear()
      freshEventTokens.clear()
      let bound: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([queue, settingsQueue, ...background]),
        new Promise((resolve) => {
          bound = setTimeout(resolve, DISPOSE_TIMEOUT)
        }),
      ])
      if (bound) clearTimeout(bound)
    },
    get disposed() {
      return lifetime.signal.aborted
    },
  }
}

export type Service = ReturnType<typeof createService>
