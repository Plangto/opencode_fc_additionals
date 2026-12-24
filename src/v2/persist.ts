import * as fs from "node:fs/promises"
import { readFileSync, readlinkSync } from "node:fs"
import { homedir, hostname } from "node:os"
import * as path from "node:path"
import { randomBytes } from "node:crypto"
import { SafeError } from "./secure.js"
import type { ModelType } from "./rpc.js"
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser"

/** V2 config names, in the order OpenCode prefers when both exist (`.jsonc` wins). */
export const CONFIG_NAMES = ["opencode.jsonc", "opencode.json"] as const
const DEFAULT_CONFIG_NAME = "opencode.jsonc"

/**
 * Global OpenCode config directory shared by all projects: `~/.config/opencode`
 * (or `$OPENCODE_CONFIG_DIR`, or `$XDG_CONFIG_HOME/opencode`). On Windows this is
 * `%USERPROFILE%\.config\opencode`, matching OpenCode itself.
 */
export function resolveGlobalConfigDir(): string {
  const override = process.env.OPENCODE_CONFIG_DIR?.trim()
  if (override) {
    const expanded = override === "~" || override.startsWith("~/") || override.startsWith("~\\")
      ? path.join(homedir(), override.slice(1))
      : override
    return path.resolve(expanded)
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  const base = xdg ? path.resolve(xdg) : path.join(homedir(), ".config")
  return path.join(base, "opencode")
}

export class ConfigError extends SafeError {
  constructor(
    message: string,
    override readonly code: "malformed" | "duplicate" | "invalid" | "conflict" | "changed" | "busy" | "cancelled",
  ) {
    super(message, code)
    this.name = "ConfigError"
  }
}

/** Secret-free provider entry written under `providers.<id>`. */
export interface PersistedProvider {
  readonly name?: string
  readonly package: string
  readonly baseURL: string
}

/** npm package names this plugin is published as (project plugin-entry matching). */
export const PLUGIN_PACKAGE_NAMES = ["@plangto/opencode_fc_additionals_v2", "opencode-dynamic-custom-providers-v2"]

/** OpenCode-style model definition written under `providers.<id>.models.<modelID>`. */
export interface PersistedModel {
  readonly name?: string
  /** OpenCode model kind (`chat` default; set when adding model IDs). */
  readonly type?: ModelType
  readonly family?: string
  readonly release_date?: string
  readonly status?: string
  readonly attachment?: boolean
  readonly reasoning?: boolean
  readonly temperature?: boolean
  readonly tool_call?: boolean
  readonly cost?: { input: number; output: number; cache_read?: number; cache_write?: number }
  readonly limit: { context: number; input?: number; output: number }
  readonly modalities?: { input: string[]; output: string[] }
  /** Native OpenCode model variants exposing thinking/effort levels. */
  readonly variants?: ReadonlyArray<{ readonly id: string; readonly settings?: Readonly<Record<string, unknown>> }>
}

export interface PersistResult {
  readonly path: string
  readonly created: boolean
  readonly replaced: boolean
}

const FORMAT = { formattingOptions: { tabSize: 2, insertSpaces: true, eol: "\n" } }
const MAX_ATTEMPTS = 5
const LOCK_TIMEOUT = 10_000

// Serializes read-modify-write per canonical config file within this process. Keys are
// real paths, so directory aliases and symlinked configs share one lock.
const locks = new Map<string, Promise<unknown>>()

async function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(run, run)
  const settled = next.then(() => undefined, () => undefined)
  locks.set(key, settled)
  try {
    return await next
  } finally {
    if (locks.get(key) === settled) locks.delete(key)
  }
}

function lockPath(file: string): string {
  return path.join(path.dirname(file), `.${path.basename(file)}.lock`)
}

function throwIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new ConfigError("Cancelled before the config was written", "cancelled")
}

interface LockOwner {
  readonly pid?: unknown
  readonly host?: unknown
  readonly boot?: unknown
  readonly pidns?: unknown
  readonly start?: unknown
  readonly token?: unknown
}

function readOptional(read: () => string): string | undefined {
  try {
    return read().trim() || undefined
  } catch {
    return undefined
  }
}

// Linux identity of this boot and PID namespace: PIDs are only comparable within both.
const BOOT_ID = readOptional(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8"))
const PID_NS = readOptional(() => readlinkSync("/proc/self/ns/pid"))

/** Process start time (Linux `/proc/<pid>/stat` field 22), to detect PID reuse. */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
  } catch {
    return undefined
  }
}

/**
 * Whether a lock's owner can be proven gone. Age is never evidence: a stalled owner may
 * resume. Owners on another host or in another PID namespace (containers sharing a hostname),
 * or unidentifiable ones, are never judged from here. A live PID — including this process's
 * own — keeps its lock unless it now belongs to a process started at another time.
 */
function ownerIsDead(owner: LockOwner): boolean {
  if (typeof owner.pid !== "number" || typeof owner.token !== "string") return false
  if (owner.host !== hostname()) return false
  if (typeof owner.boot === "string" && BOOT_ID !== undefined && owner.boot !== BOOT_ID) return true // Rebooted since.
  if (owner.pidns !== PID_NS) return false
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
  const start = processStart(owner.pid)
  return typeof owner.start === "string" && start !== undefined && start !== owner.start
}

/** Creates the lock file with its full content in one step (link of a staged file), or reports EEXIST. */
async function createLock(lock: string, content: string): Promise<boolean> {
  const staged = `${lock}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  await fs.writeFile(staged, content, { mode: 0o600, flag: "wx" })
  try {
    await fs.link(staged, lock)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EEXIST") return false
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EOPNOTSUPP") throw error
    // No hard links: exclusive create, then content (a crash in between leaves an unidentifiable lock).
    try {
      await fs.writeFile(lock, content, { mode: 0o600, flag: "wx" })
      return true
    } catch (inner) {
      if ((inner as NodeJS.ErrnoException).code === "EEXIST") return false
      throw inner
    }
  } finally {
    await fs.unlink(staged).catch(() => undefined)
  }
}

/**
 * Removes a dead owner's lock, serialized among breakers by an exclusive `<lock>.break` marker.
 * Under the marker the lock is re-read and unlinked only if it is still exactly `observed`. That
 * cannot remove a live lock: a lock file is only ever removed by its own (live) owner on release,
 * or by the one breaker holding the marker after it re-read the dead owner's record — a dead owner
 * releases nothing, so that record cannot be replaced in between. The marker is never broken
 * automatically: one left by a crashed breaker blocks dead-lock recovery (the caller reports busy)
 * until it is removed by hand. Returns false when another breaker holds the marker.
 */
async function breakDeadLock(lock: string, observed: string): Promise<boolean> {
  const marker = `${lock}.break`
  try {
    await (await fs.open(marker, "wx", 0o600)).close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  try {
    if ((await fs.readFile(lock, "utf8").catch(() => undefined)) === observed) await fs.unlink(lock).catch(() => undefined)
  } finally {
    await fs.unlink(marker)
  }
  return true
}

interface HeldLock {
  /** Throws `busy` unless the lock file still carries this holder's token. */
  readonly verify: () => Promise<void>
}

/**
 * Cross-process advisory lock next to the canonical config file (`.opencode.jsonc.lock`).
 * Only cooperating writers (this plugin, in any process) take it. A lock is broken only when
 * its owner is provably dead on this host (PID gone or reused, or the host rebooted since), and
 * only through `breakDeadLock`, which never removes a live owner's lock; a live owner is waited
 * for until the timeout, however old its lock. Holders verify they still own the lock
 * immediately before committing (against non-cooperating interference), and release only a lock
 * carrying their token.
 */
async function withFileLock<T>(
  file: string,
  signal: AbortSignal | undefined,
  timeout: number,
  run: (held: HeldLock) => Promise<T>,
): Promise<T> {
  const lock = lockPath(file)
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`
  const start = processStart(process.pid)
  const content = JSON.stringify({
    pid: process.pid,
    host: hostname(),
    ...(BOOT_ID ? { boot: BOOT_ID } : {}),
    ...(PID_NS ? { pidns: PID_NS } : {}),
    ...(start ? { start } : {}),
    token,
    time: Date.now(),
  })
  const deadline = Date.now() + timeout
  for (;;) {
    throwIfAborted(signal)
    if (await createLock(lock, content)) break
    const observed = await fs.readFile(lock, "utf8").catch(() => undefined)
    let owner: LockOwner | undefined
    try {
      owner = observed === undefined ? undefined : (JSON.parse(observed) as LockOwner)
    } catch {
      owner = undefined // Unidentifiable: never broken automatically.
    }
    const dead = observed !== undefined && owner !== undefined && ownerIsDead(owner)
    if (dead && (await breakDeadLock(lock, observed))) continue
    if (Date.now() > deadline) {
      throw new ConfigError(
        dead
          ? `Config ${file} is locked by a writer that is no longer running (${lock}), and another recovery is in progress or was interrupted (${lock}.break); try again. If no writer is running, remove both files.`
          : `Config ${file} is locked by another writer (${lock}); try again. If no writer is running, remove that lock file.`,
        "busy",
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(Math.random() * 30)))
  }
  const ours = (current: string | undefined) => {
    try {
      return current !== undefined && (JSON.parse(current) as LockOwner).token === token
    } catch {
      return false
    }
  }
  const verify = async () => {
    if (!ours(await fs.readFile(lock, "utf8").catch(() => undefined))) {
      throw new ConfigError(`Lost the lock on ${file} to another writer; nothing was written. Try again.`, "busy")
    }
  }
  try {
    return await run({ verify })
  } finally {
    if (ours(await fs.readFile(lock, "utf8").catch(() => undefined))) await fs.unlink(lock).catch(() => undefined)
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

/** Resolves the config file in `directory`: `<directory>/opencode.json(c)`. */
export async function resolveConfigPath(directory: string): Promise<{ path: string; exists: boolean }> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  let emptyFallback: string | undefined
  for (const name of CONFIG_NAMES) {
    const candidate = path.join(directory, name)
    if (!(await exists(candidate))) continue
    // A stray empty file next to a populated config should not capture writes.
    const text = await fs.readFile(candidate, "utf8").catch(() => "")
    if (text.trim().length > 0) return { path: candidate, exists: true }
    if (emptyFallback === undefined) emptyFallback = candidate
  }
  if (emptyFallback !== undefined) return { path: emptyFallback, exists: true }
  return { path: path.join(directory, DEFAULT_CONFIG_NAME), exists: false }
}

/** Real path of the file a write would replace (symlinks followed), plus the lexical path. */
async function canonicalTarget(directory: string): Promise<{ path: string; canonical: string; exists: boolean }> {
  const target = await resolveConfigPath(directory)
  try {
    if (target.exists) return { ...target, canonical: await fs.realpath(target.path) }
    await fs.mkdir(directory, { recursive: true })
    return { ...target, canonical: path.join(await fs.realpath(directory), path.basename(target.path)) }
  } catch {
    throw new ConfigError(`Config directory ${directory} is not accessible`, "invalid")
  }
}

/** Parses JSONC strictly: any syntax error, or a non-object root, is a hard failure. */
export function parseConfig(text: string, file: string): Record<string, unknown> {
  if (text.trim().length === 0) return {}
  const errors: ParseError[] = []
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    const first = errors[0]
    throw new ConfigError(
      `Refusing to modify malformed config ${file}: ${printParseErrorCode(first.error)} at offset ${first.offset}`,
      "malformed",
    )
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`Refusing to modify ${file}: root must be a JSON object`, "malformed")
  }
  return value as Record<string, unknown>
}

/** `providers` of the given OpenCode config directory (empty when there is no config). */
/**
 * Synchronous, best-effort view of which providers declare explicit models in the global
 * config file. Used by provider transforms to tell config-owned models from models OpenCode
 * or an earlier discovery already attached to a provider.
 */
export function readConfiguredModelsSync(directory: string): Map<string, "empty" | "explicit" | "missing"> {
  const result = new Map<string, "empty" | "explicit" | "missing">()
  if (!path.isAbsolute(directory)) return result
  for (const name of CONFIG_NAMES) {
    const file = path.join(directory, name)
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    if (text.trim().length === 0) continue
    let config: Record<string, unknown>
    try {
      config = parseConfig(text, file)
    } catch {
      continue
    }
    const providers = config.providers
    if (!isRecord(providers)) return result
    for (const [id, entry] of Object.entries(providers)) {
      if (!isRecord(entry)) continue
      const models = entry.models
      // `missing` stays distinct from `empty`: host models may be a built-in catalog or
      // explicit models from another config layer, and only the host record can tell.
      result.set(id, !isRecord(models) ? "missing" : Object.keys(models).length > 0 ? "explicit" : "empty")
    }
    return result
  }
  return result
}

export async function readProviders(directory: string): Promise<Record<string, unknown>> {
  const target = await resolveConfigPath(directory)
  if (!target.exists) return {}
  const config = parseConfig(await fs.readFile(target.path, "utf8"), target.path)
  const providers = config.providers
  if (typeof providers !== "object" || providers === null || Array.isArray(providers)) return {}
  return providers as Record<string, unknown>
}

export async function readProviderIds(directory: string): Promise<string[]> {
  return Object.keys(await readProviders(directory))
}

class Conflict extends Error {}

/**
 * Atomic replace with conflict detection. The new content goes to a temp file in the
 * target's directory (mode, and owner where permitted, copied from the original). Just
 * before the rename, `precommit` re-checks lock ownership and target identity, and the
 * target is re-read: if anything changed since `expected` was read, nothing is replaced
 * and the caller retries from a fresh read. New files are created with link(2), which
 * fails rather than clobbering a file created concurrently. The temp file is removed on
 * every failure path.
 *
 * Guarantee: writers that take the plugin's lock are serialized. Writers that do not
 * (editors, OpenCode itself) are detected if they change the file, or retarget a config
 * symlink, before the final re-read; a change landing between that re-read and rename(2)
 * is lost. That residual window is accepted: POSIX offers no compare-and-swap rename.
 */
/** Windows fails rename with EPERM/EBUSY while another process briefly has the target open. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt >= 12) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 + attempt * 5))
    }
  }
}

async function atomicWrite(
  file: string,
  text: string,
  expected: string | undefined,
  signal: AbortSignal | undefined,
  beforeReplace: (() => Promise<void>) | undefined,
  precommit: () => Promise<void>,
): Promise<void> {
  const stat = await fs.stat(file).catch(() => undefined)
  const mode = stat ? stat.mode & 0o777 : 0o644
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  let created = false
  try {
    const handle = await fs.open(temp, "wx", mode)
    created = true
    try {
      await handle.writeFile(text, "utf8")
      if (stat) await handle.chown(stat.uid, stat.gid).catch(() => undefined)
      await handle.chmod(mode).catch(() => undefined)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await beforeReplace?.()
    throwIfAborted(signal)
    await precommit()
    if (expected === undefined) {
      try {
        await fs.link(temp, file)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "EEXIST") throw new Conflict()
        // Filesystems without hard links: best-effort exclusive create via rename.
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EOPNOTSUPP") throw error
        if (await fs.lstat(file).then(() => true, () => false)) throw new Conflict()
        await renameWithRetry(temp, file)
        created = false
      }
      return
    }
    const current = await fs.readFile(file, "utf8").catch(() => undefined)
    if (current !== expected) throw new Conflict()
    throwIfAborted(signal)
    await renameWithRetry(temp, file)
    created = false
  } finally {
    if (created) await fs.unlink(temp).catch(() => undefined)
  }
}

/**
 * Adds (or, with `overwrite`, updates) `providers.<id>` in the project config.
 * Comments, formatting, unknown keys and other providers are preserved. On
 * overwrite, only plugin-owned fields are rewritten; user fields such as
 * explicit `models`, `headers` or `env` stay intact. Never writes secrets.
 */
export async function persistProvider(
  directory: string,
  providerID: string,
  provider: PersistedProvider,
  options: {
    readonly overwrite?: boolean
    readonly signal?: AbortSignal
    /**
     * Expected current `providers.<id>` value (`undefined` = absent), compared inside the
     * locked transaction: if the entry differs, nothing is written (`changed`).
     */
    readonly expect?: { readonly entry: unknown }
    /** Test seam: runs after the new content is staged and before the target is checked and replaced. */
    readonly beforeReplace?: () => Promise<void>
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<PersistResult> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(options.signal)
    const target = await canonicalTarget(directory)
    const sameTarget = async () => {
      const again = await canonicalTarget(directory)
      return again.path === target.path && again.canonical === target.canonical && again.exists === target.exists
    }
    const outcome = await withLock(target.canonical, () =>
      withFileLock(target.canonical, options.signal, options.lockTimeout ?? LOCK_TIMEOUT, async (held) => {
        // The target may have changed while waiting (e.g. another writer created opencode.jsonc).
        if (!(await sameTarget())) return undefined
        const original = target.exists ? await fs.readFile(target.canonical, "utf8") : undefined
        const next = edit(original ?? "{}\n", target.path, providerID, provider, options.overwrite === true, options.expect)
        // Lock still ours and the lexical config still selects the same real file.
        const precommit = async () => {
          await held.verify()
          if (!(await sameTarget())) throw new Conflict()
        }
        try {
          await atomicWrite(target.canonical, next.text, original, options.signal, options.beforeReplace, precommit)
        } catch (error) {
          if (error instanceof Conflict) return undefined
          throw error
        }
        return { path: target.path, created: !target.exists, replaced: next.replaced }
      }),
    )
    if (outcome) return outcome
  }
  throw new ConfigError(`Config ${directory} kept changing while saving; nothing was overwritten. Try again.`, "conflict")
}

/** Removes `providers.<id>` from the global OpenCode config, preserving comments and other entries. */
export async function removeProvider(
  directory: string,
  providerID: string,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<{ readonly path: string }> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(options.signal)
    const target = await canonicalTarget(directory)
    const sameTarget = async () => {
      const again = await canonicalTarget(directory)
      return again.path === target.path && again.canonical === target.canonical && again.exists === target.exists
    }
    const outcome = await withLock(target.canonical, () =>
      withFileLock(target.canonical, options.signal, options.lockTimeout ?? LOCK_TIMEOUT, async (held) => {
        if (!(await sameTarget())) return undefined
        const original = target.exists ? await fs.readFile(target.canonical, "utf8") : undefined
        if (original === undefined) throw new ConfigError(`Provider '${providerID}' does not exist in ${target.path}`, "invalid")
        const next = editRemoveProvider(original, target.path, providerID)
        const precommit = async () => {
          await held.verify()
          if (!(await sameTarget())) throw new Conflict()
        }
        try {
          await atomicWrite(target.canonical, next, original, options.signal, undefined, precommit)
        } catch (error) {
          if (error instanceof Conflict) return undefined
          throw error
        }
        return { path: target.path }
      }),
    )
    if (outcome) return outcome
  }
  throw new ConfigError(`Config ${directory} kept changing while saving; nothing was overwritten. Try again.`, "conflict")
}

/**
 * Removes one config-defined model from `providers.<id>.models` in the global OpenCode config.
 * Sibling models, comments, formatting and unknown keys are preserved; any per-model plugin
 * option overrides (thinking / limits) for that model are cleared from the effective plugin
 * entry so a later model with the same ID does not inherit stale settings.
 */
export async function removeManualModel(
  directory: string,
  providerID: string,
  modelID: string,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<{ readonly path: string }> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(options.signal)
    const target = await canonicalTarget(directory)
    const sameTarget = async () => {
      const again = await canonicalTarget(directory)
      return again.path === target.path && again.canonical === target.canonical && again.exists === target.exists
    }
    const outcome = await withLock(target.canonical, () =>
      withFileLock(target.canonical, options.signal, options.lockTimeout ?? LOCK_TIMEOUT, async (held) => {
        if (!(await sameTarget())) return undefined
        const original = target.exists ? await fs.readFile(target.canonical, "utf8") : undefined
        if (original === undefined) throw new ConfigError(`Provider '${providerID}' does not exist in ${target.path}`, "invalid")
        const next = editRemoveManualModel(original, target.path, providerID, modelID)
        const precommit = async () => {
          await held.verify()
          if (!(await sameTarget())) throw new Conflict()
        }
        try {
          await atomicWrite(target.canonical, next, original, options.signal, undefined, precommit)
        } catch (error) {
          if (error instanceof Conflict) return undefined
          throw error
        }
        return { path: target.path }
      }),
    )
    if (outcome) return outcome
  }
  throw new ConfigError(`Config ${directory} kept changing while saving; nothing was overwritten. Try again.`, "conflict")
}

/**
 * Updates `providers.<id>` in the global OpenCode config: display name, base URL and the
 * provider ID (renaming the key and moving this plugin's per-provider options with it).
 * Comments, formatting, unknown keys and other providers are preserved.
 */
export async function updateProvider(
  directory: string,
  providerID: string,
  /** `name: ""` removes the display name; a different `newProviderID` renames the provider. */
  update: { readonly newProviderID?: string; readonly name?: string; readonly baseURL?: string },
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<{ readonly path: string; readonly providerID: string }> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  const newProviderID = update.newProviderID ?? providerID
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(options.signal)
    const target = await canonicalTarget(directory)
    const sameTarget = async () => {
      const again = await canonicalTarget(directory)
      return again.path === target.path && again.canonical === target.canonical && again.exists === target.exists
    }
    const outcome = await withLock(target.canonical, () =>
      withFileLock(target.canonical, options.signal, options.lockTimeout ?? LOCK_TIMEOUT, async (held) => {
        if (!(await sameTarget())) return undefined
        const original = target.exists ? await fs.readFile(target.canonical, "utf8") : undefined
        if (original === undefined) throw new ConfigError(`Provider '${providerID}' does not exist in ${target.path}`, "invalid")
        const next = editUpdateProvider(original, target.path, providerID, newProviderID, update)
        const precommit = async () => {
          await held.verify()
          if (!(await sameTarget())) throw new Conflict()
        }
        try {
          await atomicWrite(target.canonical, next, original, options.signal, undefined, precommit)
        } catch (error) {
          if (error instanceof Conflict) return undefined
          throw error
        }
        return { path: target.path, providerID: newProviderID }
      }),
    )
    if (outcome) return outcome
  }
  throw new ConfigError(`Config ${directory} kept changing while saving; nothing was overwritten. Try again.`, "conflict")
}

function editUpdateProvider(
  text: string,
  file: string,
  providerID: string,
  newProviderID: string,
  update: { readonly name?: string; readonly baseURL?: string },
): string {
  const config = parseConfig(text, file)
  const providers = config.providers
  if (providers !== undefined && (typeof providers !== "object" || providers === null || Array.isArray(providers))) {
    throw new ConfigError(`Refusing to modify ${file}: "providers" must be an object`, "malformed")
  }
  const map = providers as Record<string, unknown> | undefined
  const existing = map?.[providerID]
  if (existing === undefined) {
    throw new ConfigError(`Provider '${providerID}' does not exist in ${file}`, "invalid")
  }
  if (!isRecord(existing)) {
    throw new ConfigError(`Refusing to modify ${file}: providers.${providerID} must be an object`, "malformed")
  }
  if (newProviderID !== providerID && map?.[newProviderID] !== undefined) {
    throw new ConfigError(`Provider '${newProviderID}' already exists in ${file}`, "duplicate")
  }
  let next = text
  const apply = (jsonPath: (string | number)[], value: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, value, FORMAT))
  }
  if (update.name !== undefined) {
    apply(["providers", providerID, "name"], update.name.length > 0 ? update.name : undefined)
  }
  if (update.baseURL !== undefined) {
    const settings = existing.settings
    if (settings !== undefined && !isRecord(settings)) {
      throw new ConfigError(`Refusing to modify ${file}: providers.${providerID}.settings must be an object`, "malformed")
    }
    apply(["providers", providerID, "settings", "baseURL"], update.baseURL)
  }
  if (newProviderID !== providerID) {
    const updated = (parseConfig(next, file).providers as Record<string, unknown>)[providerID]
    apply(["providers", providerID], undefined)
    apply(["providers", newProviderID], updated)
    // Move this plugin's per-provider options with the renamed provider so model settings survive.
    const plugins = parseConfig(next, file).plugins
    if (Array.isArray(plugins)) {
      plugins.forEach((entry, index) => {
        if (pluginEntryPackage(entry) === undefined || !isRecord(entry)) return
        const entryOptions = entry.options
        if (!isRecord(entryOptions) || !isRecord(entryOptions.providers)) return
        if (!(providerID in entryOptions.providers)) return
        const value = entryOptions.providers[providerID]
        apply(["plugins", index, "options", "providers", providerID], undefined)
        apply(["plugins", index, "options", "providers", newProviderID], value)
      })
    }
  }
  parseConfig(next, file)
  return next.endsWith("\n") ? next : `${next}\n`
}

function editRemoveProvider(text: string, file: string, providerID: string): string {
  const config = parseConfig(text, file)
  const providers = config.providers
  if (providers !== undefined && (typeof providers !== "object" || providers === null || Array.isArray(providers))) {
    throw new ConfigError(`Refusing to modify ${file}: "providers" must be an object`, "malformed")
  }
  const existing = (providers as Record<string, unknown> | undefined)?.[providerID]
  if (existing === undefined) {
    throw new ConfigError(`Provider '${providerID}' does not exist in ${file}`, "invalid")
  }
  const next = applyEdits(text, modify(text, ["providers", providerID], undefined, FORMAT))
  parseConfig(next, file)
  return next.endsWith("\n") ? next : `${next}\n`
}

function editRemoveManualModel(text: string, file: string, providerID: string, modelID: string): string {
  const config = parseConfig(text, file)
  const providers = config.providers
  if (providers !== undefined && (typeof providers !== "object" || providers === null || Array.isArray(providers))) {
    throw new ConfigError(`Refusing to modify ${file}: "providers" must be an object`, "malformed")
  }
  const existing = (providers as Record<string, unknown> | undefined)?.[providerID]
  if (existing === undefined) {
    throw new ConfigError(`Provider '${providerID}' does not exist in ${file}`, "invalid")
  }
  if (!isRecord(existing)) {
    throw new ConfigError(`Refusing to modify ${file}: providers.${providerID} must be an object`, "malformed")
  }
  const models = existing.models
  if (models !== undefined && !isRecord(models)) {
    throw new ConfigError(`Refusing to modify ${file}: providers.${providerID}.models must be an object`, "malformed")
  }
  if (!isRecord(models) || !Object.prototype.hasOwnProperty.call(models, modelID)) {
    throw new ConfigError(`Model '${modelID}' is not defined for provider '${providerID}' in ${file}`, "invalid")
  }
  let next = text
  const apply = (jsonPath: (string | number)[], value: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, value, FORMAT))
  }
  apply(["providers", providerID, "models", modelID], undefined)

  // Clear per-model plugin overrides for the removed model from every plugin entry, so a
  // stale model settings entry cannot resurface if plugin entries are reordered or a bare
  // string registration is later converted to an object with options.
  const plugins = config.plugins
  if (Array.isArray(plugins)) {
    plugins.forEach((entry, index) => {
      if (pluginEntryPackage(entry) === undefined || !isRecord(entry)) return
      const entryOptions = entry.options
      if (!isRecord(entryOptions)) return
      const optionProviders = entryOptions.providers
      if (!isRecord(optionProviders)) return
      const providerOptions = optionProviders[providerID]
      if (!isRecord(providerOptions)) return
      const optionModels = providerOptions.models
      if (!isRecord(optionModels) || !Object.prototype.hasOwnProperty.call(optionModels, modelID)) return
      const remainingModels = Object.keys(optionModels).filter((key) => key !== modelID)
      const otherProviderKeys = Object.keys(providerOptions).filter((key) => key !== "models")
      if (remainingModels.length > 0) {
        apply(["plugins", index, "options", "providers", providerID, "models", modelID], undefined)
      } else if (otherProviderKeys.length > 0) {
        apply(["plugins", index, "options", "providers", providerID, "models"], undefined)
      } else {
        apply(["plugins", index, "options", "providers", providerID], undefined)
      }
    })
  }
  parseConfig(next, file)
  return next.endsWith("\n") ? next : `${next}\n`
}

function edit(
  text: string,
  file: string,
  providerID: string,
  provider: PersistedProvider,
  overwrite: boolean,
  expect: { readonly entry: unknown } | undefined,
) {
  const config = parseConfig(text, file)
  const providers = config.providers
  if (providers !== undefined && (typeof providers !== "object" || providers === null || Array.isArray(providers))) {
    throw new ConfigError(`Refusing to modify ${file}: "providers" must be an object`, "malformed")
  }
  const existing = (providers as Record<string, unknown> | undefined)?.[providerID]
  if (existing !== undefined && !overwrite) {
    throw new ConfigError(`Provider '${providerID}' already exists in ${file}`, "duplicate")
  }
  if (expect && JSON.stringify(existing) !== JSON.stringify(expect.entry)) {
    throw new ConfigError(
      `Provider '${providerID}' was ${existing === undefined ? "removed from" : expect.entry === undefined ? "created in" : "changed in"} ${file} while it was being checked; nothing was written`,
      "changed",
    )
  }

  let next = text
  const apply = (jsonPath: (string | number)[], value: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, value, FORMAT))
  }

  if (existing === undefined) {
    apply(["providers", providerID], {
      ...(provider.name ? { name: provider.name } : {}),
      package: provider.package,
      settings: { baseURL: provider.baseURL },
    })
  } else {
    if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
      throw new ConfigError(`Refusing to modify ${file}: providers.${providerID} must be an object`, "malformed")
    }
    const current = existing as Record<string, unknown>
    if (provider.name) apply(["providers", providerID, "name"], provider.name)
    if (typeof current.package !== "string") apply(["providers", providerID, "package"], provider.package)
    const settings = current.settings
    if (settings !== undefined && (typeof settings !== "object" || settings === null || Array.isArray(settings))) {
      throw new ConfigError(`Refusing to modify ${file}: providers.${providerID}.settings must be an object`, "malformed")
    }
    apply(["providers", providerID, "settings", "baseURL"], provider.baseURL)
  }

  // Validate our own output before it can replace a working file.
  parseConfig(next, file)
  return { text: next.endsWith("\n") ? next : `${next}\n`, replaced: existing !== undefined }
}

/**
 * Adds manually specified models to `providers.<id>.models` in the project config,
 * merging with any models already defined there. When the same config file also
 * declares this plugin (a `plugins` entry with this package), the provider is opted
 * into `options.providers.<id>.discover = true` in the same write, so dynamic
 * discovery keeps running alongside the manual models. If the plugin is not declared
 * in the file, only the models are written and `pluginConfigured` comes back false.
 */
export async function persistManualModels(
  directory: string,
  providerID: string,
  models: Record<string, PersistedModel>,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<{ path: string; pluginConfigured: boolean }> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(options.signal)
    const target = await canonicalTarget(directory)
    const sameTarget = async () => {
      const again = await canonicalTarget(directory)
      return again.path === target.path && again.canonical === target.canonical && again.exists === target.exists
    }
    const outcome = await withLock(target.canonical, () =>
      withFileLock(target.canonical, options.signal, options.lockTimeout ?? LOCK_TIMEOUT, async (held) => {
        if (!(await sameTarget())) return undefined
        const original = target.exists ? await fs.readFile(target.canonical, "utf8") : undefined
        let pluginConfigured = false
        const next = editModels(original ?? "{}\n", target.path, providerID, models, (configured) => {
          pluginConfigured = configured
        })
        const precommit = async () => {
          await held.verify()
          if (!(await sameTarget())) throw new Conflict()
        }
        try {
          await atomicWrite(target.canonical, next, original, options.signal, undefined, precommit)
        } catch (error) {
          if (error instanceof Conflict) return undefined
          throw error
        }
        return { path: target.path, pluginConfigured }
      }),
    )
    if (outcome) return outcome
  }
  throw new ConfigError(`Config ${directory} kept changing while saving; nothing was overwritten. Try again.`, "conflict")
}

function editModels(
  text: string,
  file: string,
  providerID: string,
  models: Record<string, PersistedModel>,
  reportPlugin: (configured: boolean) => void,
): string {
  const config = parseConfig(text, file)
  const providers = config.providers
  if (providers !== undefined && (typeof providers !== "object" || providers === null || Array.isArray(providers))) {
    throw new ConfigError(`Refusing to modify ${file}: "providers" must be an object`, "malformed")
  }
  const existing = (providers as Record<string, unknown> | undefined)?.[providerID]
  if (existing !== undefined && (typeof existing !== "object" || existing === null || Array.isArray(existing))) {
    throw new ConfigError(`Refusing to modify ${file}: providers.${providerID} must be an object`, "malformed")
  }
  const currentModels = isRecord(existing) && isRecord(existing.models) ? (existing.models as Record<string, unknown>) : undefined
  const merged: Record<string, PersistedModel> = { ...(currentModels as Record<string, PersistedModel> | undefined), ...models }

  let next = text
  const apply = (jsonPath: (string | number)[], value: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, value, FORMAT))
  }

  if (existing === undefined) {
    throw new ConfigError(`Provider '${providerID}' does not exist in ${file}; add it with Providers+ first`, "invalid")
  }
  apply(["providers", providerID, "models"], merged)

  // Keep dynamic discovery running for a provider that now has explicit models: opt it in
  // via this plugin's options, but only when this file declares the plugin itself.
  const plugins = config.plugins
  if (Array.isArray(plugins)) {
    const index = plugins.findIndex(
      (entry) => isRecord(entry) && typeof entry.package === "string" && PLUGIN_PACKAGE_NAMES.includes(entry.package),
    )
    if (index >= 0) {
      apply(["plugins", index, "options", "providers", providerID, "discover"], true)
      reportPlugin(true)
    } else {
      reportPlugin(false)
    }
  } else {
    reportPlugin(false)
  }

  // Validate our own output before it can replace a working file.
  parseConfig(next, file)
  return next.endsWith("\n") ? next : `${next}\n`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Package specifier of a `plugins` entry when it declares one of this plugin's packages (version suffix tolerated). */
function pluginEntryPackage(entry: unknown): string | undefined {
  const raw = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.package === "string" ? entry.package : undefined
  if (raw === undefined) return undefined
  const at = raw.startsWith("@") ? raw.indexOf("@", raw.indexOf("/") + 1) : raw.lastIndexOf("@")
  const base = at > 0 ? raw.slice(0, at) : raw
  return PLUGIN_PACKAGE_NAMES.includes(base) ? raw : undefined
}

export interface PluginOptionPersistResult {
  readonly path: string
  /** False when this config does not declare this plugin: the setting applies to the session only. */
  readonly persisted: boolean
}

export type AutoRefreshPersistResult = PluginOptionPersistResult
export type ModelThinkingPersistResult = PluginOptionPersistResult
export type ModelLimitPersistResult = PluginOptionPersistResult

function nestedValue(keys: readonly string[], value: unknown): unknown {
  let result = value
  for (let index = keys.length - 1; index >= 0; index--) result = { [keys[index]]: result }
  return result
}

/**
 * Writes plugin-owned options to the global config when it declares this plugin (the normal
 * setup); otherwise falls back to the project config when that declares it. The last `plugins`
 * entry that declares one of this plugin's packages is the effective one (OpenCode resolves
 * later entries over earlier ones); an object entry is updated in place and a string entry is
 * converted to an object entry carrying the option. When neither config declares this plugin
 * at all, nothing is written (`persisted: false`) — creating a second registration could
 * override options the user configured elsewhere.
 */
async function persistPluginOption(
  projectDirectory: string,
  providerID: string | undefined,
  rest: readonly string[],
  value: unknown,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<PluginOptionPersistResult> {
  if (!path.isAbsolute(projectDirectory)) throw new ConfigError("Location directory must be absolute", "invalid")
  const globalDirectory = resolveGlobalConfigDir()
  const globalResult = await persistPluginOptionIn(globalDirectory, providerID, rest, value, options)
  if (globalResult.persisted) return globalResult
  if (path.resolve(projectDirectory) === path.resolve(globalDirectory)) return globalResult
  const projectResult = await persistPluginOptionIn(projectDirectory, providerID, rest, value, options)
  return projectResult.persisted ? projectResult : globalResult
}

async function persistPluginOptionIn(
  directory: string,
  providerID: string | undefined,
  rest: readonly string[],
  value: unknown,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<PluginOptionPersistResult> {
  if (!path.isAbsolute(directory)) throw new ConfigError("Location directory must be absolute", "invalid")
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(options.signal)
    const target = await canonicalTarget(directory)
    const sameTarget = async () => {
      const again = await canonicalTarget(directory)
      return again.path === target.path && again.canonical === target.canonical && again.exists === target.exists
    }
    const outcome = await withLock(target.canonical, () =>
      withFileLock(target.canonical, options.signal, options.lockTimeout ?? LOCK_TIMEOUT, async (held) => {
        if (!(await sameTarget())) return undefined
        const original = target.exists ? await fs.readFile(target.canonical, "utf8") : undefined
        let persisted = false
        const next = editPluginOption(original ?? "{}\n", target.path, providerID, rest, value, (written) => {
          persisted = written
        })
        if (!persisted) return { path: target.path, persisted }
        // An idempotent retry (for example a settings RPC replayed after a config-save hot
        // reload interrupted its response) must not rewrite the file: touching it would
        // trigger another full plugin reload and make the toggle feel stuck.
        if (next === original) return { path: target.path, persisted }
        const precommit = async () => {
          await held.verify()
          if (!(await sameTarget())) throw new Conflict()
        }
        try {
          await atomicWrite(target.canonical, next, original, options.signal, undefined, precommit)
        } catch (error) {
          if (error instanceof Conflict) return undefined
          throw error
        }
        return { path: target.path, persisted }
      }),
    )
    if (outcome) return outcome
  }
  throw new ConfigError(`Config ${directory} kept changing while saving; nothing was overwritten. Try again.`, "conflict")
}

/**
 * Writes `plugins[<entry>].options.providers.<id>.autoRefresh = enabled` into the global
 * config (or the project config when only it declares the plugin), so the per-provider auto
 * refresh survives restarts.
 */
export async function persistAutoRefresh(
  directory: string,
  providerID: string,
  enabled: boolean,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<AutoRefreshPersistResult> {
  return persistPluginOption(directory, providerID, ["autoRefresh"], enabled, options)
}

/** Writes the global plugin option `requestTimeoutSeconds` for managed provider requests. */
export async function persistRequestTimeout(
  directory: string,
  seconds: number,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<PluginOptionPersistResult> {
  return persistPluginOption(directory, undefined, ["requestTimeoutSeconds"], seconds, options)
}

/**
 * Writes `plugins[<entry>].options.providers.<id>.models.<modelID>.thinking` into the global
 * config (or the project config when only it declares the plugin), so a model's thinking/effort
 * choice survives restarts.
 */
export async function persistModelThinking(
  directory: string,
  providerID: string,
  modelID: string,
  thinking: { readonly enabled: boolean; readonly effort?: string },
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<ModelThinkingPersistResult> {
  const value = { enabled: thinking.enabled, ...(thinking.effort ? { effort: thinking.effort } : {}) }
  return persistPluginOption(directory, providerID, ["models", modelID, "thinking"], value, options)
}

/**
 * Writes `plugins[<entry>].options.providers.<id>.models.<modelID>.limit` into the global
 * config (or the project config when only it declares the plugin), so a model's max
 * context/input/output overrides survive restarts. `undefined` removes the override.
 */
export async function persistModelLimit(
  directory: string,
  providerID: string,
  modelID: string,
  limit: { readonly context?: number; readonly input?: number; readonly output?: number } | undefined,
  options: {
    readonly signal?: AbortSignal
    /** Test seam: how long to wait for a live lock owner (default 10 s). */
    readonly lockTimeout?: number
  } = {},
): Promise<ModelLimitPersistResult> {
  const value = limit
    ? {
        ...(limit.context !== undefined ? { context: limit.context } : {}),
        ...(limit.input !== undefined ? { input: limit.input } : {}),
        ...(limit.output !== undefined ? { output: limit.output } : {}),
      }
    : undefined
  const writes = value && Object.keys(value).length > 0 ? value : undefined
  return persistPluginOption(directory, providerID, ["models", modelID, "limit"], writes, options)
}

function editPluginOption(
  text: string,
  file: string,
  providerID: string | undefined,
  rest: readonly string[],
  value: unknown,
  reportPersisted: (persisted: boolean) => void,
): string {
  const config = parseConfig(text, file)
  const plugins = config.plugins
  reportPersisted(false)
  if (!Array.isArray(plugins)) return text
  // The last entry declaring this plugin wins in OpenCode's plugin resolution.
  let index = -1
  let entryPackage: string | undefined
  let entryIsObject = false
  for (let i = plugins.length - 1; i >= 0; i--) {
    const pkg = pluginEntryPackage(plugins[i])
    if (pkg === undefined) continue
    index = i
    entryPackage = pkg
    entryIsObject = isRecord(plugins[i])
    break
  }
  if (index < 0 || entryPackage === undefined) return text

  let next = text
  const apply = (jsonPath: (string | number)[], nextValue: unknown) => {
    next = applyEdits(next, modify(next, jsonPath, nextValue, FORMAT))
  }
  const optionPath = (tail: readonly (string | number)[]) =>
    providerID === undefined
      ? ["plugins", index, "options", ...tail]
      : ["plugins", index, "options", "providers", providerID, ...tail]
  if (entryIsObject) {
    apply(optionPath(rest), value)
  } else {
    // Convert a bare string entry in place: same registration, now with options.
    apply(["plugins", index], {
      package: entryPackage,
      options:
        providerID === undefined
          ? nestedValue(rest, value)
          : { providers: { [providerID]: nestedValue(rest, value) } },
    })
  }
  reportPersisted(true)

  // Validate our own output before it can replace a working file.
  parseConfig(next, file)
  return next.endsWith("\n") ? next : `${next}\n`
}
