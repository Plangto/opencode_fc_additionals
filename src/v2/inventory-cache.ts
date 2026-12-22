import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import * as os from "node:os"
import * as path from "node:path"
import type { NativeModel, NativeVariant, ThinkingSupport } from "./model.js"
import { isModelType, type ModelType } from "./rpc.js"

/**
 * Disk cache of the last successfully fetched model inventory per provider, so models stay
 * available in new chats and when the network is down or the endpoint fails at startup.
 * Only public model metadata is stored (no API keys; `credential` is an opaque identity or
 * fingerprint). Entries are bound to the provider source and credential identity and are
 * only reused while both still match.
 */
export interface CachedInventory {
  readonly source: string
  readonly credential: string
  readonly baseURL: string
  readonly models: readonly NativeModel[]
  readonly refreshedAt: number
}

type CacheFile = Record<string, CachedInventory>

function cacheFile(): string {
  const root = process.env.XDG_CACHE_HOME || path.join(os.homedir() || os.tmpdir(), ".cache")
  return path.join(root, "opencode-fc-additionals-v2", "inventory.json")
}

function settingsSaveFile(): string {
  const root = process.env.XDG_CACHE_HOME || path.join(os.homedir() || os.tmpdir(), ".cache")
  return path.join(root, "opencode-fc-additionals-v2", "settings-save.json")
}

/**
 * Records that this plugin just wrote plugin options to the config file. OpenCode hot-reloads
 * plugins on any config write; the next generation can reuse the cached inventory once instead
 * of re-fetching every provider endpoint (which otherwise stalls the UI after each setting save).
 */
export function markSettingsSaved(sources: Iterable<string> = []): void {
  try {
    const file = settingsSaveFile()
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify({ at: Date.now(), sources: [...new Set(sources)] }), { mode: 0o600 })
  } catch {
    // Best effort: a missed marker only means the next generation refreshes from the network.
  }
}

const SETTINGS_SAVE_GRACE_MS = 10_000

/**
 * Sources whose cached inventory may be reused once by the next plugin generation after this
 * plugin wrote options; undefined when no recent save is within the grace window.
 */
export function recentSettingsSaveSources(windowMs = SETTINGS_SAVE_GRACE_MS): Set<string> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(settingsSaveFile(), "utf8")) as unknown
    if (!isRecord(parsed)) return undefined
    const at = parsed.at
    const sources = parsed.sources
    if (typeof at !== "number" || !Number.isFinite(at)) return undefined
    if (!Array.isArray(sources) || sources.some((item) => typeof item !== "string")) return undefined
    const age = Date.now() - at
    if (age < 0 || age > windowMs) return undefined
    return new Set(sources as string[])
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined
  return [...value]
}

function validVariant(value: unknown): NativeVariant | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) return undefined
  if (value.settings !== undefined && !isRecord(value.settings)) return undefined
  return {
    id: value.id,
    ...(value.settings !== undefined ? { settings: { ...(value.settings as Record<string, unknown>) } } : {}),
  }
}

function validThinking(value: unknown): ThinkingSupport | undefined {
  if (!isRecord(value) || typeof value.toggle !== "boolean") return undefined
  const efforts = stringList(value.efforts)
  if (efforts === undefined) return undefined
  return { toggle: value.toggle, efforts }
}

function validModel(value: unknown): NativeModel | undefined {
  if (!isRecord(value)) return undefined
  const id = value.id
  const name = value.name
  const type = value.type
  if (typeof id !== "string" || id.length === 0 || id.includes("#")) return undefined
  if (typeof name !== "string" || name.length === 0) return undefined
  if (typeof type !== "string" || !isModelType(type)) return undefined
  const capabilities = value.capabilities
  if (!isRecord(capabilities) || typeof capabilities.tools !== "boolean") return undefined
  const input = stringList(capabilities.input)
  const output = stringList(capabilities.output)
  if (input === undefined || output === undefined) return undefined
  const limit = value.limit
  if (!isRecord(limit) || typeof limit.context !== "number" || typeof limit.output !== "number") return undefined
  if (limit.input !== undefined && typeof limit.input !== "number") return undefined
  if (!Array.isArray(value.cost)) return undefined
  const cost: NativeModel["cost"][number][] = []
  for (const item of value.cost) {
    if (!isRecord(item) || typeof item.input !== "number" || typeof item.output !== "number") return undefined
    const cache = item.cache
    if (!isRecord(cache) || typeof cache.read !== "number" || typeof cache.write !== "number") return undefined
    cost.push({ input: item.input, output: item.output, cache: { read: cache.read, write: cache.write } })
  }
  if (typeof value.released !== "number") return undefined
  const status = value.status === "alpha" || value.status === "beta" ? value.status : value.status === "active" ? "active" : undefined
  if (status === undefined) return undefined
  if (value.reasoning !== undefined && typeof value.reasoning !== "boolean") return undefined
  const thinking = value.thinking === undefined ? undefined : validThinking(value.thinking)
  if (value.thinking !== undefined && thinking === undefined) return undefined
  if (!Array.isArray(value.variants)) return undefined
  const variants: NativeVariant[] = []
  for (const item of value.variants) {
    const variant = validVariant(item)
    if (!variant) return undefined
    variants.push(variant)
  }
  if (value.family !== undefined && typeof value.family !== "string") return undefined
  return {
    id,
    name,
    type: type as ModelType,
    ...(value.family !== undefined ? { family: value.family } : {}),
    capabilities: { tools: capabilities.tools, input, output },
    limit: {
      context: limit.context,
      ...(limit.input !== undefined ? { input: limit.input } : {}),
      output: limit.output,
    },
    cost,
    // Normalize cached entries from older versions: release timestamps hide/collapse
    // models in OpenCode Desktop's picker.
    released: 0,
    status,
    ...(value.reasoning !== undefined ? { reasoning: value.reasoning } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    variants,
  }
}

function validEntry(value: unknown): CachedInventory | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.source !== "string" || value.source.length === 0) return undefined
  if (typeof value.credential !== "string" || value.credential.length === 0) return undefined
  if (typeof value.baseURL !== "string" || value.baseURL.length === 0) return undefined
  if (typeof value.refreshedAt !== "number" || !Number.isFinite(value.refreshedAt) || value.refreshedAt < 0) return undefined
  if (!Array.isArray(value.models) || value.models.length === 0) return undefined
  const models: NativeModel[] = []
  for (const item of value.models) {
    const model = validModel(item)
    if (!model) return undefined
    models.push(model)
  }
  return {
    source: value.source,
    credential: value.credential,
    baseURL: value.baseURL,
    models,
    refreshedAt: value.refreshedAt,
  }
}

function readFile(): CacheFile {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile(), "utf8")) as unknown
    if (!isRecord(parsed)) return {}
    const result: CacheFile = {}
    for (const [id, value] of Object.entries(parsed)) {
      const entry = validEntry(value)
      if (entry) result[id] = entry
    }
    return result
  } catch {
    return {}
  }
}

function writeFile(data: CacheFile): void {
  try {
    const file = cacheFile()
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
      renameSync(temp, file)
    } catch (error) {
      unlinkSync(temp)
      throw error
    }
  } catch {
    // Cache is best effort: a failed write never breaks discovery.
  }
}

/** Cached inventories from the last run, keyed by provider ID. Invalid entries are skipped. */
export function readCachedInventories(): Map<string, CachedInventory> {
  return new Map(Object.entries(readFile()))
}

/** Saves (or replaces) one provider's last fetched inventory. */
export function writeCachedInventory(providerID: string, entry: CachedInventory): void {
  const data = readFile()
  data[providerID] = entry
  writeFile(data)
}

/** Forgets a provider's cached inventory (optionally only when it belongs to `source`). */
export function removeCachedInventory(providerID: string, source?: string): void {
  const data = readFile()
  const existing = data[providerID]
  if (existing === undefined) return
  if (source !== undefined && existing.source !== source) return
  delete data[providerID]
  writeFile(data)
}
