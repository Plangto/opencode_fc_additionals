import { isValidUrl } from "./security.js"

import type { ApiStyle, DisplayStyle } from "./discovery.js"

export interface ProviderConfig {
  name?: string
  npm?: string
  api?: string
  dynamic?: boolean
  displayStyle?: DisplayStyle
  /** Wire protocol used for discovery (default `openai`). */
  apiStyle?: ApiStyle
  /**
   * Prefix for discovered models' display names, e.g. `"myproxy"` shows "myproxy: gpt-4o".
   * Use it when two providers expose the same model IDs and the duplicates are ambiguous.
   */
  modelPrefix?: string
  /** Per-provider 5h auto refresh and startup discovery (default on; explicit `false` disables both). */
  autoRefresh?: boolean
  options?: {
    baseURL?: string
    apiKey?: string
    [key: string]: unknown
  }
  models?: Record<string, unknown>
  [key: string]: unknown
}

export interface OpenCodeConfig {
  provider?: Record<string, ProviderConfig>
  [key: string]: unknown
}

export function getApiKey(provider: ProviderConfig, providerId: string): string | undefined {
  if (provider.options?.apiKey) return provider.options.apiKey
  const envKey = `OPENCODE_LOCAL_${providerId.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")}_API_KEY`
  return process.env[envKey]
}

export function isAutoRefreshEnabled(provider: ProviderConfig): boolean {
  return provider.autoRefresh !== false
}

export function shouldDiscover(provider: ProviderConfig): boolean {
  const baseURL = provider.options?.baseURL
  if (!isAutoRefreshEnabled(provider)) return false
  if (!baseURL || !isValidUrl(baseURL)) return false
  if (provider.dynamic === true) return true
  const models = provider.models
  return !models || Object.keys(models).length === 0
}
