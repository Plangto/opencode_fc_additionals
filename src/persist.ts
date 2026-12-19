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
