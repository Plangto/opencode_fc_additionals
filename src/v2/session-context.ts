/**
 * Per-session context window helpers. Pure functions shared by the server, the TUI
 * flows and the tests: token parsing, derived catalog model IDs and limit overrides.
 */

/** Storage key prefix for per-session context overrides. */
export const SESSION_CONTEXT_STORAGE_PREFIX = "sessionContext/"

/** Storage key prefix for per-session automatic compaction token thresholds. */
export const SESSION_AUTO_COMPACT_STORAGE_PREFIX = "sessionAutoCompact/"

/** Storage key prefix for per-session per-model thinking choices. */
export const SESSION_THINKING_STORAGE_PREFIX = "sessionThinking/"

/** Smallest and largest accepted per-session auto-compact threshold (tokens). */
export const SESSION_AUTO_COMPACT_MIN = 1_000
export const SESSION_AUTO_COMPACT_MAX = 100_000_000

/** Smallest and largest accepted session context limit (tokens). */
export const SESSION_CONTEXT_MIN = 1_000
export const SESSION_CONTEXT_MAX = 100_000_000

/** Suffix that marks a derived catalog model entry for one context limit. */
const DERIVED_MARKER = "~ctx"

/** Compact token display: 600000 -> "600k", 1200000 -> "1.2M". */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}k`
  return String(tokens)
}

/**
 * Parses a user-entered token count. Empty input returns `undefined`; malformed input
 * returns `null`; otherwise a rounded non-negative integer is returned.
 * Accepts plain digits, thousands separators and `k`/`m` suffixes ("600k", "1.2m").
 */
export function parseTokenCount(raw: string): number | undefined | null {
  const text = raw.trim().replaceAll(/[,_\s]/g, "")
  if (text.length === 0) return undefined
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(text)
  if (!match) return null
  const value = Number(match[1])
  const unit = match[2]?.toLowerCase()
  const multiplier = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1
  const tokens = Math.round(value * multiplier)
  if (!Number.isFinite(tokens) || tokens < 0 || tokens > SESSION_CONTEXT_MAX) return null
  return tokens
}

/** Catalog ID of the derived model used to apply a per-session context limit. */
export function derivedContextModelID(baseID: string, context: number): string {
  return `${baseID}${DERIVED_MARKER}${context}`
}

/** Reads a derived context model ID back into its base model ID and limit. */
export function parseDerivedContextModelID(id: string): { readonly baseID: string; readonly context: number } | undefined {
  const index = id.lastIndexOf(DERIVED_MARKER)
  if (index <= 0) return undefined
  const raw = id.slice(index + DERIVED_MARKER.length)
  if (!/^\d+$/.test(raw)) return undefined
  const context = Number(raw)
  if (!Number.isFinite(context) || context < SESSION_CONTEXT_MIN || context > SESSION_CONTEXT_MAX) return undefined
  return { baseID: id.slice(0, index), context }
}

/**
 * `limit` for a derived context model: the chosen context window with no separate input
 * limit, so OpenCode's auto-compaction computes its ceiling from the chosen context.
 */
export function contextOverrideLimit(
  limit: { readonly context: number; readonly input?: number; readonly output: number },
  context: number,
): { readonly context: number; readonly output: number } {
  return { context, output: limit.output }
}

/**
 * Token ceiling where OpenCode V2 automatic compaction starts for a window of `context`
 * tokens (15% of the window, or 16k on windows of 32k and more). Used for messages only.
 */
export function autoCompactThreshold(context: number): number {
  if (!Number.isFinite(context) || context <= 0) return context
  const reserve = Math.floor(context * 0.15)
  const buffer = Math.max(reserve, context >= 32_000 ? 16_000 : 0)
  return Math.max(0, context - buffer)
}
