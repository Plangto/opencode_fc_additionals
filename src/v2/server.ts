import type { Plugin } from "@opencode/plugin"
import { parseOptions } from "./options.js"
import { DynamicProvidersRpc, MODEL_TYPES, isModelType } from "./rpc.js"
import { createService, legacyEnvName, type AccountKeyInput, type AddAccountInput, type AddModelInput, type AddProviderInput, type EditAccountInput, type RefreshResult, type RemoveAccountInput, type RemoveModelInput, type RemoveProviderInput, type SetAutoRefreshInput, type SetAutoRefreshResult, type SetModelLimitInput, type SetModelLimitResult, type SetModelThinkingInput, type SetModelThinkingResult, type SetSessionThinkingInput, type SwitchAccountInput, type UpdateProviderInput } from "./service.js"

export const id = "opencode-fc-additionals-v2"

export { DynamicProvidersRpc, RPC_ID } from "./rpc.js"
export type { AccountKeyInput, AccountKeyResult, AddAccountInput, AddModelResult, AddProviderResult, EditAccountInput, ManageResult, ProviderAccount, ProviderStatus, RefreshResult, RemoveAccountInput, RemoveModelInput, RemoveProviderInput, SetAutoRefreshResult, SetModelLimitResult, SetModelThinkingResult, SetSessionThinkingResult, SwitchAccountInput, UpdateProviderInput } from "./rpc.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function optionalApiStyle(value: unknown): "openai" | "anthropic" | undefined {
  return value === "openai" || value === "anthropic" ? value : undefined
}

export function parseAddProviderInput(raw: unknown, allowApiKey: boolean): AddProviderInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const baseURL = optionalString(raw.baseURL)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!baseURL) return "Invalid input: baseURL is required."
  const apiKey = allowApiKey ? optionalString(raw.apiKey) : undefined
  const apiStyle = optionalApiStyle(raw.apiStyle)
  return {
    providerID,
    baseURL,
    name: optionalString(raw.name),
    ...(apiKey ? { apiKey } : {}),
    ...(apiStyle ? { apiStyle } : {}),
    overwrite: raw.overwrite === true,
  }
}

export function parseAddModelInput(raw: unknown): AddModelInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const modelIDs = Array.isArray(raw.modelIDs) ? raw.modelIDs.filter((value): value is string => typeof value === "string") : []
  if (!providerID) return "Invalid input: providerID is required."
  if (modelIDs.length === 0) return "Invalid input: at least one model ID is required."
  let type: AddModelInput["type"]
  if (raw.type !== undefined) {
    if (!isModelType(raw.type)) return `Invalid input: type must be one of ${MODEL_TYPES.join(", ")}.`
    type = raw.type
  }
  let limit: AddModelInput["limit"]
  if (raw.limit !== undefined) {
    if (!isRecord(raw.limit)) return "Invalid input: limit must be an object."
    for (const key of ["input", "output"] as const) {
      const value = raw.limit[key]
      if (value === undefined) continue
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100_000_000) {
        return `Invalid input: limit.${key} must be an integer between 1 and 100000000.`
      }
    }
    const inputLimit = raw.limit.input as number | undefined
    const outputLimit = raw.limit.output as number | undefined
    if (inputLimit !== undefined || outputLimit !== undefined) {
      limit = {
        ...(inputLimit !== undefined ? { input: inputLimit } : {}),
        ...(outputLimit !== undefined ? { output: outputLimit } : {}),
      }
    }
  }
  return {
    providerID,
    modelIDs,
    ...(type !== undefined ? { type } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

export function parseAddAccountInput(raw: unknown): AddAccountInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const label = optionalString(raw.label)?.trim()
  const apiKey = optionalString(raw.apiKey)
  if (!providerID) return "Invalid input: providerID is required."
  if (!label) return "Invalid input: label is required."
  if (label.length > 64) return "Invalid input: label must be 64 characters or fewer."
  if (!apiKey || !apiKey.trim()) return "Invalid input: apiKey is required."
  return { providerID, label, apiKey }
}

export function parseEditAccountInput(raw: unknown): EditAccountInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const accountID = optionalString(raw.accountID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!accountID) return "Invalid input: accountID is required."
  let label: string | undefined
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string") return "Invalid input: label must be a string."
    label = raw.label.trim()
    if (!label) return "Invalid input: label must not be empty."
    if (label.length > 64) return "Invalid input: label must be 64 characters or fewer."
  }
  let apiKey: string | undefined
  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== "string" || !raw.apiKey.trim()) return "Invalid input: apiKey must be a non-empty string."
    if (raw.apiKey.length > 8192) return "Invalid input: apiKey must be 8192 characters or fewer."
    apiKey = raw.apiKey
  }
  if (label === undefined && apiKey === undefined) {
    return "Invalid input: provide label and/or apiKey."
  }
  return {
    providerID,
    accountID,
    ...(label !== undefined ? { label } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  }
}

export function parseAccountKeyInput(raw: unknown): AccountKeyInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const accountID = optionalString(raw.accountID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!accountID) return "Invalid input: accountID is required."
  return { providerID, accountID }
}

export function parseSwitchAccountInput(raw: unknown): SwitchAccountInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const accountID = optionalString(raw.accountID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!accountID) return "Invalid input: accountID is required."
  return { providerID, accountID }
}

export function parseRemoveAccountInput(raw: unknown): RemoveAccountInput | string {
  return parseSwitchAccountInput(raw)
}

export function parseRemoveProviderInput(raw: unknown): RemoveProviderInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  return { providerID }
}

export function parseRemoveModelInput(raw: unknown): RemoveModelInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const modelID = optionalString(raw.modelID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!modelID) return "Invalid input: modelID is required."
  return { providerID, modelID }
}

export function parseUpdateProviderInput(raw: unknown): UpdateProviderInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (raw.newProviderID !== undefined && (typeof raw.newProviderID !== "string" || !raw.newProviderID.trim())) {
    return "Invalid input: newProviderID must be a non-empty string."
  }
  if (raw.name !== undefined && typeof raw.name !== "string") return "Invalid input: name must be a string."
  if (raw.baseURL !== undefined && (typeof raw.baseURL !== "string" || !raw.baseURL.trim())) {
    return "Invalid input: baseURL must be a non-empty string."
  }
  const newProviderID = optionalString(raw.newProviderID)?.trim()
  const baseURL = optionalString(raw.baseURL)?.trim()
  return {
    providerID,
    ...(newProviderID ? { newProviderID } : {}),
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    ...(baseURL ? { baseURL } : {}),
  }
}

export function parseSetAutoRefreshInput(raw: unknown): SetAutoRefreshInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (typeof raw.enabled !== "boolean") return "Invalid input: enabled must be a boolean."
  return { providerID, enabled: raw.enabled }
}

export function parseSetModelThinkingInput(raw: unknown): SetModelThinkingInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const modelID = optionalString(raw.modelID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!modelID) return "Invalid input: modelID is required."
  if (typeof raw.enabled !== "boolean") return "Invalid input: enabled must be a boolean."
  const effort = optionalString(raw.effort)?.trim()
  if (raw.effort !== undefined && (!effort || effort.length > 64)) return "Invalid input: effort must be a non-empty string (max 64 characters)."
  return { providerID, modelID, enabled: raw.enabled, ...(effort ? { effort } : {}) }
}

export function parseSetSessionThinkingInput(raw: unknown): SetSessionThinkingInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const sessionID = optionalString(raw.sessionID)?.trim()
  if (!sessionID || sessionID.length > 256) return "Invalid input: sessionID is required (max 256 characters)."
  const parsed = parseSetModelThinkingInput(raw)
  if (typeof parsed === "string") return parsed
  return { sessionID, ...parsed }
}

export function parseSetSessionAutoCompactInput(
  raw: unknown,
): { readonly sessionID: string; readonly tokens: number; readonly queue?: boolean } | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const sessionID = optionalString(raw.sessionID)?.trim()
  if (!sessionID || sessionID.length > 256) return "Invalid input: sessionID is required (max 256 characters)."
  if (typeof raw.tokens !== "number" || !Number.isInteger(raw.tokens) || raw.tokens < 0 || raw.tokens > 100_000_000) {
    return "Invalid input: tokens must be an integer between 0 and 100000000."
  }
  if (raw.queue !== undefined && typeof raw.queue !== "boolean") return "Invalid input: queue must be a boolean."
  if (raw.subagentTokens !== undefined) {
    if (typeof raw.subagentTokens !== "number" || !Number.isInteger(raw.subagentTokens) || raw.subagentTokens < 0 || raw.subagentTokens > 100_000_000) {
      return "Invalid input: subagentTokens must be an integer between 0 and 100000000."
    }
  }
  if (raw.subagentQueue !== undefined && typeof raw.subagentQueue !== "boolean") return "Invalid input: subagentQueue must be a boolean."
  return {
    sessionID,
    tokens: raw.tokens,
    ...(typeof raw.queue === "boolean" ? { queue: raw.queue } : {}),
    ...(typeof raw.subagentTokens === "number" ? { subagentTokens: raw.subagentTokens } : {}),
    ...(typeof raw.subagentQueue === "boolean" ? { subagentQueue: raw.subagentQueue } : {}),
  }
}

export function parseSetRequestTimeoutInput(raw: unknown): { readonly seconds: number } | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  if (typeof raw.seconds !== "number" || !Number.isInteger(raw.seconds) || raw.seconds < 5 || raw.seconds > 86_400) {
    return "Invalid input: seconds must be an integer between 5 and 86400."
  }
  return { seconds: raw.seconds }
}

export function parseSetModelLimitInput(raw: unknown): SetModelLimitInput | string {
  if (!isRecord(raw)) return "Invalid input: expected an object."
  const providerID = optionalString(raw.providerID)?.trim()
  const modelID = optionalString(raw.modelID)?.trim()
  if (!providerID) return "Invalid input: providerID is required."
  if (!modelID) return "Invalid input: modelID is required."
  const values: Record<string, number> = {}
  for (const key of ["context", "input", "output"] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100_000_000) {
      return `Invalid input: ${key} must be an integer between 0 and 100000000.`
    }
    values[key] = value
  }
  if (Object.keys(values).length === 0) return "Invalid input: at least one of context, input or output is required."
  return { providerID, modelID, ...values }
}

export function formatRefresh(result: RefreshResult): string {
  if (result.cancelled) return result.errors.join("\n")
  if (result.providerCount === 0 && result.errors.length === 0) {
    return "No dynamic providers configured. Add an OpenAI-compatible provider with settings.baseURL and no explicit models first."
  }
  const lines = [
    result.failures === 0
      ? `Reloaded ${result.totalModels} model(s) from ${result.updatedProviderIds.length} provider(s).`
      : `Reloaded ${result.totalModels} model(s) with ${result.failures} failure(s).`,
  ]
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`)
  for (const error of result.errors) lines.push(`Error: ${error}`)
  return lines.join("\n")
}

const setup: Plugin.Plugin["setup"] = async (ctx) => {
  const service = createService(ctx, parseOptions(ctx.options))
  // Session settings load in the background so plugin registration and the first fold never wait.
  void service.init().catch(() => undefined)

  // Keep an active per-session context override when a TUI prompt re-sends the base model.
  try {
    if (ctx.session?.hook) {
      await ctx.session.hook("prompt", async (event) => {
        try {
          await service.handleSessionPrompt(event.sessionID)
        } catch {
          // The prompt hook must never break a turn.
        }
      })
    }
  } catch {
    // Session hooks are optional on older hosts; explicit RPC still works.
  }

  // Per-session automatic compaction: watch token usage without interrupting an active turn.
  // These experimental hooks exist on newer hosts; register each independently and best-effort.
  try {
    const hook = ctx.session?.hook as unknown as
      | ((name: string, callback: (event: unknown) => Promise<void> | void) => Promise<unknown>)
      | undefined
    if (hook) {
      for (const name of ["experimental.step", "experimental.idle"] as const) {
        try {
          await hook(name, (event) => {
            // Never block the host turn on the transcript read.
            void service.handleSessionActivity(event).catch(() => {
              // Observation hooks must never fail a session step.
            })
          })
        } catch {
          // Hook unavailable on this host version.
        }
      }
    }
  } catch {
    // Session hooks are optional on older hosts.
  }

  await ctx.integration.transform((integrations) => service.transformIntegrations(integrations))
  await ctx.provider.transform((providers) => service.transformProviders(providers))
  await ctx.model.transform((models) => service.observeModels(models))

  await ctx.tool.transform((tools) => {
    tools.add({
      name: "refresh-models",
      description:
        "Re-discover models from every dynamic OpenAI-compatible provider and update the live model list. " +
        "Clears the models.dev metadata cache. Providers that fail or return no models keep their previous models.",
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", description: "Refresh only this provider (optional)" },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        const providerID = isRecord(input) ? optionalString(input.providerID) : undefined
        const result = await service.refresh({ providerID, clearCache: true }, { caller: "agent", signal: context?.signal })
        return { content: formatRefresh(result) }
      },
    })
    tools.add({
      name: "add-provider",
      description:
        "Add an OpenAI-compatible or Anthropic-style provider with dynamic model discovery to this project's opencode.json(c). " +
        "Validates the endpoint and discovers models before saving. Does not accept API keys. A new provider is " +
        "added credential-free, and only on an origin that is already configured for a dynamic provider (or listed " +
        "in the plugin option agentOrigins); updating an existing provider on its same approved origin uses that " +
        "provider's active credential, as OpenCode execution already does. An existing provider's origin cannot be " +
        "changed; anything else returns approval-required without contacting the endpoint. For other or " +
        "authenticated endpoints ask the user to open Providers+ (/providers) in the TUI.",
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", description: "Unique provider ID (alphanumeric, hyphens, underscores only)" },
          baseURL: { type: "string", description: "Base URL of the API endpoint (e.g. https://api.example.com/v1)" },
          name: { type: "string", description: "Display name (optional)" },
          apiStyle: { type: "string", enum: ["openai", "anthropic"], description: "Wire protocol: 'openai' (default, OpenAI-compatible) or 'anthropic' (Anthropic Messages API)" },
          overwrite: { type: "boolean", description: "Update the base URL (same origin only) if the provider already exists (default: false)" },
        },
        required: ["providerID", "baseURL"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const parsed = parseAddProviderInput(input, false)
        if (typeof parsed === "string") return { content: parsed }
        const result = await service.addProvider(parsed, { caller: "agent", signal: context?.signal })
        if (!result.ok) {
          const hint =
            result.code === "discovery_failed" && !/Providers\+/.test(result.message)
              ? ` If the endpoint requires authentication, ask the user to open Providers+ (/providers) in the TUI (or set ${legacyEnvName(parsed.providerID)} for the server and configure the provider).`
              : ""
          return { content: `${result.message}${hint}` }
        }
        return { content: [result.message, `Saved to ${result.configPath}.`, ...result.warnings].join("\n") }
      },
    })
  })

  // RPC callers are interactive clients (the TUI wizard), not the model.
  await ctx.rpc.register(DynamicProvidersRpc, {
    status: async (input, context) => {
      // `wait: false` is the fast path for first paint: report configured providers and
      // whatever inventory is already present, without queueing behind startup discovery.
      const requestTimeoutSeconds = service.requestTimeoutSeconds()
      if (isRecord(input) && input.wait === false) return { providers: service.status(), requestTimeoutSeconds }
      return { providers: await service.settledStatus({ signal: context?.signal }), requestTimeoutSeconds }
    },
    refresh: async (input, context) => {
      const providerID = isRecord(input) ? optionalString(input.providerID) : undefined
      return service.refresh({ providerID, clearCache: true }, { caller: "user", signal: context?.signal })
    },
    getSessionContext: async (input, context) => {
      const sessionID = isRecord(input) ? optionalString(input.sessionID) ?? "" : ""
      return service.getSessionContext({ sessionID }, { signal: context?.signal })
    },
    setSessionContext: async (input, context) => {
      const sessionID = isRecord(input) ? optionalString(input.sessionID) ?? "" : ""
      const raw = isRecord(input) ? input.context : undefined
      const value = typeof raw === "number" ? raw : undefined
      return service.setSessionContext({ sessionID, ...(value !== undefined ? { context: value } : {}) }, { signal: context?.signal })
    },
    setSessionAutoCompact: async (input, context) => {
      const parsed = parseSetSessionAutoCompactInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.setSessionAutoCompact(parsed, { signal: context?.signal })
    },
    setSessionThinking: async (input, context) => {
      const parsed = parseSetSessionThinkingInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.setSessionThinking(parsed, { signal: context?.signal })
    },
    getSettings: async () => ({ requestTimeoutSeconds: service.requestTimeoutSeconds() }),
    setRequestTimeout: async (input, context) => {
      const parsed = parseSetRequestTimeoutInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.setRequestTimeout(parsed, { signal: context?.signal })
    },
    addProvider: async (input, context) => {
      const parsed = parseAddProviderInput(input, true)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.addProvider(parsed, { caller: "user", signal: context?.signal })
    },
    addModel: async (input, context) => {
      const parsed = parseAddModelInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.addModel(parsed, { signal: context?.signal })
    },
    setAutoRefresh: async (input, context) => {
      const parsed = parseSetAutoRefreshInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.setAutoRefresh(parsed, { signal: context?.signal })
    },
    setModelThinking: async (input, context) => {
      const parsed = parseSetModelThinkingInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.setModelThinking(parsed, { signal: context?.signal })
    },
    setModelLimit: async (input, context) => {
      const parsed = parseSetModelLimitInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.setModelLimit(parsed, { signal: context?.signal })
    },
    addAccount: async (input, context) => {
      const parsed = parseAddAccountInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.addAccount(parsed, { signal: context?.signal })
    },
    editAccount: async (input, context) => {
      const parsed = parseEditAccountInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.editAccount(parsed, { signal: context?.signal })
    },
    getAccountKey: async (input, context) => {
      const parsed = parseAccountKeyInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.getAccountKey(parsed, { signal: context?.signal })
    },
    switchAccount: async (input, context) => {
      const parsed = parseSwitchAccountInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.switchAccount(parsed, { signal: context?.signal })
    },
    removeAccount: async (input, context) => {
      const parsed = parseRemoveAccountInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.removeAccount(parsed, { signal: context?.signal })
    },
    removeProvider: async (input, context) => {
      const parsed = parseRemoveProviderInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.removeProvider(parsed, { signal: context?.signal })
    },
    removeModel: async (input, context) => {
      const parsed = parseRemoveModelInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.removeModel(parsed, { signal: context?.signal })
    },
    updateProvider: async (input, context) => {
      const parsed = parseUpdateProviderInput(input)
      if (typeof parsed === "string") return { ok: false, code: "invalid", message: parsed }
      return service.updateProvider(parsed, { signal: context?.signal })
    },
  })

  // One startup discovery, detached so plugin boot is not blocked on the network. No polling.
  service.start()

  return () => service.dispose()
}

const plugin: Plugin.Plugin = { id, setup }

export default plugin
