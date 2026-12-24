import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import { randomBytes } from "node:crypto"
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser"
import type { ProviderConfig } from "./types.js"

interface PathClient {
  path: {
    get: any
  }
}

interface LocalConfig {
  $schema?: string
  provider?: Record<string, ProviderConfig>
  [key: string]: unknown
}

const CONFIG_NAMES = ["opencode.jsonc", "opencode.json"] as const
const DEFAULT_CONFIG_NAME = "opencode.jsonc"
const FORMAT = { formattingOptions: { tabSize: 2, insertSpaces: true, eol: "\n" } }

/**
 * Global OpenCode config directory shared by all projects: `~/.config/opencode`
 * (or `$OPENCODE_CONFIG_DIR`, or `$XDG_CONFIG_HOME/opencode`). On Windows this is
 * `%USERPROFILE%\.config\opencode`, matching OpenCode itself.
 */
export function resolveGlobalConfigDir(): string {
  const override = process.env.OPENCODE_CONFIG_DIR?.trim()
  if (override) {
    const expanded =
      override === "~" || override.startsWith("~/") || override.startsWith("~\\")
        ? path.join(homedir(), override.slice(1))
        : override
    return path.resolve(expanded)
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  const base = xdg ? path.resolve(xdg) : path.join(homedir(), ".config")
  return path.join(base, "opencode")
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

/** Resolves the global config file: populated `.jsonc`/`.json`, else existing empty, else a new `opencode.jsonc`. */
export async function resolveGlobalConfigPath(): Promise<{ path: string; exists: boolean }> {
  const directory = resolveGlobalConfigDir()
  let emptyFallback: string | undefined
  for (const name of CONFIG_NAMES) {
    const candidate = path.join(directory, name)
    if (!(await isFile(candidate))) continue
    // A stray empty file next to a populated config should not capture writes.
    const text = await fs.readFile(candidate, "utf8").catch(() => "")
    if (text.trim().length > 0) return { path: candidate, exists: true }
    if (emptyFallback === undefined) emptyFallback = candidate
  }
  if (emptyFallback !== undefined) return { path: emptyFallback, exists: true }
  return { path: path.join(directory, DEFAULT_CONFIG_NAME), exists: false }
}

function parseConfig(text: string, file: string): LocalConfig {
  if (text.trim().length === 0) return {}
  const errors: ParseError[] = []
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    const first = errors[0]
    throw new Error(
      `Refusing to modify malformed config ${file}: ${printParseErrorCode(first.error)} at offset ${first.offset}`,
    )
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Refusing to modify ${file}: root must be a JSON object`)
  }
  return value as LocalConfig
}

async function atomicWrite(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  )
  try {
    await fs.writeFile(temp, text, "utf8")
    await fs.rename(temp, file)
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined)
    throw error
  }
}

/**
 * Adds/updates `provider.<id>` in the global OpenCode config
 * (`~/.config/opencode/opencode.json(c)`), shared by every project. Comments,
 * formatting, unknown keys and other providers are preserved. API keys are
 * written only when the caller could not store them in the auth store.
 */
export async function persistProvidersToLocalConfig(
  _client: PathClient,
  providers: Record<string, ProviderConfig>,
  providerIds: string[],
): Promise<void> {
  if (providerIds.length === 0) return

  const target = await resolveGlobalConfigPath()
  const original = target.exists ? await fs.readFile(target.path, "utf8") : "{}\n"
  const config = parseConfig(original, target.path)
  if (
    config.provider !== undefined &&
    (typeof config.provider !== "object" || config.provider === null || Array.isArray(config.provider))
  ) {
    throw new Error(`Refusing to modify ${target.path}: "provider" must be an object`)
  }

  let next = original
  for (const providerId of providerIds) {
    const provider = providers[providerId]
    if (!provider) continue
    next = applyEdits(next, modify(next, ["provider", providerId], provider, FORMAT))
  }

  // Validate our own output before it can replace a working file.
  parseConfig(next, target.path)
  await atomicWrite(target.path, next.endsWith("\n") ? next : `${next}\n`)
}

export interface ProviderUpdate {
  newProviderId?: string
  /** Empty string removes the `name` field. */
  name?: string
  baseURL?: string
}

/**
 * Updates `provider.<id>` in the global OpenCode config: display name, base URL and the
 * provider ID (renaming the key). Comments, formatting, unknown keys and other providers
 * are preserved.
 */
export async function updateProviderInLocalConfig(
  providerId: string,
  update: ProviderUpdate,
): Promise<{ path: string; providerId: string }> {
  const target = await resolveGlobalConfigPath()
  if (!target.exists) throw new Error(`Provider '${providerId}' does not exist in the global OpenCode config.`)
  const original = await fs.readFile(target.path, "utf8")
  const config = parseConfig(original, target.path)
  if (
    config.provider !== undefined &&
    (typeof config.provider !== "object" || config.provider === null || Array.isArray(config.provider))
  ) {
    throw new Error(`Refusing to modify ${target.path}: "provider" must be an object`)
  }
  const providers = config.provider ?? {}
  const existing = providers[providerId]
  if (existing === undefined) throw new Error(`Provider '${providerId}' does not exist in ${target.path}`)
  if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
    throw new Error(`Refusing to modify ${target.path}: provider.${providerId} must be an object`)
  }
  const newProviderId = update.newProviderId ?? providerId
  if (newProviderId !== providerId && providers[newProviderId] !== undefined) {
    throw new Error(`Provider '${newProviderId}' already exists in ${target.path}`)
  }

  let next = original
  const apply = (jsonPath: (string | number)[], value: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, value, FORMAT))
  }
  if (update.name !== undefined) {
    apply(["provider", providerId, "name"], update.name.length > 0 ? update.name : undefined)
  }
  if (update.baseURL !== undefined) {
    if (
      existing.options !== undefined &&
      (typeof existing.options !== "object" || existing.options === null || Array.isArray(existing.options))
    ) {
      throw new Error(`Refusing to modify ${target.path}: provider.${providerId}.options must be an object`)
    }
    apply(["provider", providerId, "options", "baseURL"], update.baseURL)
    if (existing.api !== undefined) apply(["provider", providerId, "api"], update.baseURL)
  }
  if (newProviderId !== providerId) {
    const updated = (parseConfig(next, target.path).provider ?? {})[providerId]
    apply(["provider", providerId], undefined)
    apply(["provider", newProviderId], updated)
  }

  // Validate our own output before it can replace a working file.
  parseConfig(next, target.path)
  await atomicWrite(target.path, next.endsWith("\n") ? next : `${next}\n`)
  return { path: target.path, providerId: newProviderId }
}

interface ReadConfigResult {
  target: { path: string; exists: boolean }
  original: string
  config: LocalConfig
}

async function readConfigForEdit(): Promise<ReadConfigResult> {
  const target = await resolveGlobalConfigPath()
  if (!target.exists) throw new Error("Global OpenCode config does not exist.")
  const original = await fs.readFile(target.path, "utf8")
  const config = parseConfig(original, target.path)
  if (
    config.provider !== undefined &&
    (typeof config.provider !== "object" || config.provider === null || Array.isArray(config.provider))
  ) {
    throw new Error(`Refusing to modify ${target.path}: "provider" must be an object`)
  }
  return { target, original, config }
}

/** Removes `provider.<id>` from the global OpenCode config, keeping comments and other entries. */
export async function removeProviderFromLocalConfig(providerId: string): Promise<{ path: string }> {
  const { target, original, config } = await readConfigForEdit()
  if ((config.provider ?? {})[providerId] === undefined) {
    throw new Error(`Provider '${providerId}' does not exist in ${target.path}`)
  }
  const next = applyEdits(original, modify(original, ["provider", providerId], undefined, FORMAT))
  parseConfig(next, target.path)
  await atomicWrite(target.path, next.endsWith("\n") ? next : `${next}\n`)
  return { path: target.path }
}

/** Turns 5h auto refresh on or off for one provider in the global OpenCode config. */
export async function setProviderAutoRefreshInLocalConfig(
  providerId: string,
  enabled: boolean,
): Promise<{ path: string }> {
  const { target, original, config } = await readConfigForEdit()
  const existing = (config.provider ?? {})[providerId]
  if (existing === undefined) throw new Error(`Provider '${providerId}' does not exist in ${target.path}`)
  const next = applyEdits(
    original,
    modify(original, ["provider", providerId, "autoRefresh"], enabled ? true : undefined, FORMAT),
  )
  parseConfig(next, target.path)
  await atomicWrite(target.path, next.endsWith("\n") ? next : `${next}\n`)
  return { path: target.path }
}

/**
 * Removes `provider.<id>.models.<modelId>` from the global OpenCode config, keeping comments,
 * formatting and other entries. Dynamic providers may re-discover models on the next reload.
 */
export async function removeModelFromLocalConfig(
  providerId: string,
  modelId: string,
): Promise<{ path: string }> {
  const { target, original, config } = await readConfigForEdit()
  const provider = (config.provider ?? {})[providerId]
  if (provider === undefined) throw new Error(`Provider '${providerId}' does not exist in ${target.path}`)
  const models = provider.models
  if (models === undefined || typeof models !== "object" || models === null || Array.isArray(models)) {
    throw new Error(`Provider '${providerId}' has no models to configure in ${target.path}`)
  }
  if ((models as Record<string, unknown>)[modelId] === undefined) {
    throw new Error(`Model '${modelId}' does not exist in provider '${providerId}' in ${target.path}`)
  }
  const next = applyEdits(original, modify(original, ["provider", providerId, "models", modelId], undefined, FORMAT))
  parseConfig(next, target.path)
  await atomicWrite(target.path, next.endsWith("\n") ? next : `${next}\n`)
  return { path: target.path }
}

/** Sets or resets max input / output token limits on one model in `provider.<id>.models`.**/
export async function updateModelLimitInLocalConfig(
  providerId: string,
  modelId: string,
  limit: { input?: number; output?: number },
): Promise<{ path: string }> {
  const { target, original, config } = await readConfigForEdit()
  const provider = (config.provider ?? {})[providerId]
  if (provider === undefined) throw new Error(`Provider '${providerId}' does not exist in ${target.path}`)
  const models = provider.models
  if (models === undefined || typeof models !== "object" || models === null || Array.isArray(models)) {
    throw new Error(`Provider '${providerId}' has no models to configure in ${target.path}`)
  }
  if ((models as Record<string, unknown>)[modelId] === undefined) {
    throw new Error(`Model '${modelId}' does not exist in provider '${providerId}' in ${target.path}`)
  }
  let next = original
  const apply = (jsonPath: (string | number)[], value: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, value, FORMAT))
  }
  for (const field of ["input", "output"] as const) {
    const value = limit[field]
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 0) throw new Error("Token limit must be a whole number (0 for default).")
    apply(["provider", providerId, "models", modelId, "limit", field], value === 0 ? undefined : value)
  }
  parseConfig(next, target.path)
  await atomicWrite(target.path, next.endsWith("\n") ? next : `${next}\n`)
  return { path: target.path }
}
