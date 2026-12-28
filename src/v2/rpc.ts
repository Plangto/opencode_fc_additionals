import type { Rpc } from "@opencode/plugin/rpc"

/** Shared server/TUI contract. Plain data only, so the TUI can import it without server code. */
export const RPC_ID = "opencode-fc-additionals-v2"

/**
 * Infers the discovery wire protocol from a pasted base URL or endpoint. Anthropic hosts,
 * `/anthropic` paths and pasted `/messages` endpoints use the Anthropic Messages protocol;
 * everything else is treated as OpenAI-compatible.
 */
export function inferApiStyle(baseURL: string): "openai" | "anthropic" {
  let url: URL
  try {
    url = new URL(baseURL)
  } catch {
    return "openai"
  }
  if (/anthropic/i.test(url.hostname)) return "anthropic"
  const pathname = url.pathname.toLowerCase().replace(/\/+$/, "")
  if (pathname.endsWith("/messages") || /\/anthropic(\/|$)/.test(pathname)) return "anthropic"
  return "openai"
}

// OpenCode 2.0.21 rejects JSON Schema `pattern` in RPC schemas ("patterns is set to error");
// provider IDs are validated by the server handler instead.
const providerID = { type: "string", minLength: 1, maxLength: 128 } as const
const strings = { type: "array", items: { type: "string" } } as const

/** Model kinds OpenCode routes differently (only `chat` models appear in session pickers). */
export const MODEL_TYPES = ["chat", "decision", "image", "video", "realtime", "embedding", "transcription"] as const
export type ModelType = (typeof MODEL_TYPES)[number]

export function isModelType(value: unknown): value is ModelType {
  return typeof value === "string" && (MODEL_TYPES as readonly string[]).includes(value)
}

const modelType = { type: "string", enum: MODEL_TYPES } as const

const thinkingSupportSchema = {
  type: "object",
  properties: {
    toggle: { type: "boolean" },
    efforts: strings,
  },
  required: ["toggle", "efforts"],
  additionalProperties: false,
} as const

const thinkingPreferenceSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    effort: { type: "string" },
  },
  required: ["enabled"],
  additionalProperties: false,
} as const

const modelDetailSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    type: modelType,
    /** Where the model came from: endpoint discovery or a custom config entry. */
    source: { type: "string", enum: ["discovered", "custom"] },
    context: { type: "integer", minimum: 0 },
    inputLimit: { type: "integer", minimum: 0 },
    output: { type: "integer", minimum: 0 },
    input: strings,
    tools: { type: "boolean" },
    reasoning: { type: "boolean" },
    thinking: thinkingSupportSchema,
    preference: thinkingPreferenceSchema,
  },
  required: ["id", "name"],
  additionalProperties: false,
} as const

export const ACCOUNT_METHODS = ["key", "oauth", "external", "env"] as const
export type AccountMethod = (typeof ACCOUNT_METHODS)[number]

const accountStatus = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    method: { type: "string", enum: ACCOUNT_METHODS },
    active: { type: "boolean" },
  },
  required: ["id", "label", "method", "active"],
  additionalProperties: false,
} as const

const providerStatus = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    baseURL: { type: "string" },
    models: { type: "integer", minimum: 0 },
    modelIDs: strings,
    modelDetails: { type: "array", items: modelDetailSchema },
    refreshedAt: { type: "number" },
    lastError: { type: "string" },
    pending: { type: "boolean" },
    autoRefresh: { type: "boolean" },
    accounts: { type: "array", items: accountStatus },
  },
  required: ["id", "baseURL", "models", "modelIDs"],
  additionalProperties: false,
} as const

const refreshOutput = {
  type: "object",
  properties: {
    providerCount: { type: "integer", minimum: 0 },
    totalModels: { type: "integer", minimum: 0 },
    failures: { type: "integer", minimum: 0 },
    updatedProviderIds: strings,
    warnings: strings,
    errors: strings,
    providers: { type: "array", items: providerStatus },
    cancelled: { type: "boolean" },
  },
  required: ["providerCount", "totalModels", "failures", "updatedProviderIds", "warnings", "errors", "providers"],
  additionalProperties: false,
} as const

export const ADD_ERROR_CODES = ["invalid", "duplicate", "approval_required", "discovery_failed", "config_error", "conflict", "cancelled"] as const

export const ADD_MODEL_ERROR_CODES = ["invalid", "config_error", "conflict", "cancelled"] as const

const apiStyle = { type: "string", enum: ["openai", "anthropic"] } as const

const addModelOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: ADD_MODEL_ERROR_CODES },
    message: { type: "string" },
    added: strings,
    skipped: strings,
    configPath: { type: "string" },
    /** False when the config does not declare this plugin: discovery stops for the provider unless the option is added. */
    discoveryKept: { type: "boolean" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const addOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: ADD_ERROR_CODES },
    message: { type: "string" },
    modelCount: { type: "integer", minimum: 0 },
    configPath: { type: "string" },
    credentialStored: { type: "boolean" },
    warnings: strings,
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const statusOutput = {
  type: "object",
  properties: {
    providers: { type: "array", items: providerStatus },
    requestTimeoutSeconds: { type: "integer", minimum: 5, maximum: 86400 },
  },
  required: ["providers"],
  additionalProperties: false,
} as const

export const AUTO_REFRESH_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const
export const MODEL_THINKING_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const
export const MODEL_LIMIT_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const
export const MANAGE_ERROR_CODES = ["invalid", "credential_error", "config_error", "conflict", "cancelled"] as const

const manageOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: MANAGE_ERROR_CODES },
    message: { type: "string" },
    providerID: { type: "string" },
    accounts: { type: "array", items: accountStatus },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const accountKeyOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: MANAGE_ERROR_CODES },
    message: { type: "string" },
    providerID: { type: "string" },
    accountID: { type: "string" },
    apiKey: { type: "string" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const setAutoRefreshOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: AUTO_REFRESH_ERROR_CODES },
    message: { type: "string" },
    providerID: { type: "string" },
    enabled: { type: "boolean" },
    /** False when the project config does not declare this plugin: the toggle applies to the session only. */
    persisted: { type: "boolean" },
    configPath: { type: "string" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const setModelThinkingOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: MODEL_THINKING_ERROR_CODES },
    message: { type: "string" },
    providerID: { type: "string" },
    modelID: { type: "string" },
    enabled: { type: "boolean" },
    effort: { type: "string" },
    /** False when the project config does not declare this plugin: the choice applies to the session only. */
    persisted: { type: "boolean" },
    configPath: { type: "string" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const modelLimitValues = {
  type: "object",
  properties: {
    context: { type: "integer", minimum: 1, maximum: 100000000 },
    input: { type: "integer", minimum: 1, maximum: 100000000 },
    output: { type: "integer", minimum: 1, maximum: 100000000 },
  },
  additionalProperties: false,
} as const

const addModelLimitValues = {
  type: "object",
  properties: {
    input: { type: "integer", minimum: 1, maximum: 100000000 },
    output: { type: "integer", minimum: 1, maximum: 100000000 },
  },
  additionalProperties: false,
} as const

export const SESSION_CONTEXT_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const
export const SESSION_AUTO_COMPACT_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const
export const SESSION_THINKING_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const
export const REQUEST_TIMEOUT_ERROR_CODES = ["invalid", "config_error", "cancelled"] as const

const sessionThinkingEntrySchema = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    modelID: { type: "string" },
    enabled: { type: "boolean" },
    effort: { type: "string" },
  },
  required: ["providerID", "modelID", "enabled"],
  additionalProperties: false,
} as const

const sessionContextInfoSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    providerID: { type: "string" },
    modelID: { type: "string" },
    context: { type: "integer", minimum: 1000, maximum: 100000000 },
    defaultContext: { type: "integer", minimum: 1, maximum: 100000000 },
    /** Custom token threshold that triggers automatic compaction for this session. */
    autoCompactAt: { type: "integer", minimum: 1000, maximum: 100000000 },
    /** True when auto-compaction is queued behind the current turn; false/absent sends it without queue. */
    autoCompactQueue: { type: "boolean" },
    /** Shared auto-compact token threshold for subagent sessions. */
    subagentAutoCompactAt: { type: "integer", minimum: 1000, maximum: 100000000 },
    /** True when subagent auto-compaction is queued behind the active turn. */
    subagentAutoCompactQueue: { type: "boolean" },
    /** Latest measured context size for this session, when known. */
    usedTokens: { type: "integer", minimum: 0, maximum: 100000000 },
    /** Per-model thinking choices stored for this session only. */
    thinkingPreferences: { type: "array", items: sessionThinkingEntrySchema },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const setSessionThinkingOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: SESSION_THINKING_ERROR_CODES },
    message: { type: "string" },
    sessionID: { type: "string" },
    providerID: { type: "string" },
    modelID: { type: "string" },
    enabled: { type: "boolean" },
    effort: { type: "string" },
    /** True when the session's current model received the variant now. */
    applied: { type: "boolean" },
    /** False when the session storage was unavailable: works for this OpenCode run only. */
    persisted: { type: "boolean" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const setSessionContextOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: SESSION_CONTEXT_ERROR_CODES },
    message: { type: "string" },
    sessionID: { type: "string" },
    providerID: { type: "string" },
    modelID: { type: "string" },
    context: { type: "integer", minimum: 1000, maximum: 100000000 },
    defaultContext: { type: "integer", minimum: 1, maximum: 100000000 },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const setSessionAutoCompactOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: SESSION_AUTO_COMPACT_ERROR_CODES },
    message: { type: "string" },
    sessionID: { type: "string" },
    autoCompactAt: { type: "integer", minimum: 1000, maximum: 100000000 },
    autoCompactQueue: { type: "boolean" },
    subagentAutoCompactAt: { type: "integer", minimum: 1000, maximum: 100000000 },
    subagentAutoCompactQueue: { type: "boolean" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const settingsSchema = {
  type: "object",
  properties: {
    requestTimeoutSeconds: { type: "integer", minimum: 5, maximum: 86400 },
  },
  required: ["requestTimeoutSeconds"],
  additionalProperties: false,
} as const

const setRequestTimeoutOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: REQUEST_TIMEOUT_ERROR_CODES },
    message: { type: "string" },
    requestTimeoutSeconds: { type: "integer", minimum: 5, maximum: 86400 },
    /** False when the config does not declare this plugin: the timeout applies to the session only. */
    persisted: { type: "boolean" },
    configPath: { type: "string" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

const setModelLimitOutput = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string", enum: MODEL_LIMIT_ERROR_CODES },
    message: { type: "string" },
    providerID: { type: "string" },
    modelID: { type: "string" },
    limit: modelLimitValues,
    /** False when the project config does not declare this plugin: the choice applies to the session only. */
    persisted: { type: "boolean" },
    configPath: { type: "string" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

export const DynamicProvidersRpc = {
  id: RPC_ID,
  methods: {
    status: {
      input: {
        type: "object",
        properties: {
          // `wait: false` returns the current snapshot immediately without queueing behind
          // in-flight startup discovery (used by the GUI for fast first paint).
          wait: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: statusOutput,
    },
    refresh: {
      input: {
        type: "object",
        properties: { providerID },
        additionalProperties: false,
      },
      output: refreshOutput,
    },
    addProvider: {
      input: {
        type: "object",
        properties: {
          providerID,
          baseURL: { type: "string", minLength: 1, maxLength: 2048 },
          name: { type: "string", maxLength: 256 },
          apiKey: { type: "string", maxLength: 8192 },
          apiStyle,
          overwrite: { type: "boolean" },
        },
        required: ["providerID", "baseURL"],
        additionalProperties: false,
      },
      output: addOutput,
    },
    addModel: {
      input: {
        type: "object",
        properties: {
          providerID,
          modelIDs: { ...strings, minItems: 1, maxItems: 256 },
          type: modelType,
          limit: addModelLimitValues,
        },
        required: ["providerID", "modelIDs"],
        additionalProperties: false,
      },
      output: addModelOutput,
    },
    getSessionContext: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1, maxLength: 256 },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: sessionContextInfoSchema,
    },
    setSessionContext: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1, maxLength: 256 },
          context: { type: "integer", minimum: 0, maximum: 100000000 },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: setSessionContextOutput,
    },
    setSessionThinking: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1, maxLength: 256 },
          providerID,
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
          enabled: { type: "boolean" },
          effort: { type: "string", minLength: 1, maxLength: 64 },
        },
        required: ["sessionID", "providerID", "modelID", "enabled"],
        additionalProperties: false,
      },
      output: setSessionThinkingOutput,
    },
    setSessionAutoCompact: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1, maxLength: 256 },
          /** Token threshold; 0 turns automatic compaction off for this session. */
          tokens: { type: "integer", minimum: 0, maximum: 100000000 },
          /** Queue the compaction behind the current turn (default false: send without queue). */
          queue: { type: "boolean" },
          /** Shared auto-compact threshold for subagent sessions; 0 turns it off. */
          subagentTokens: { type: "integer", minimum: 0, maximum: 100000000 },
          /** Queue subagent compaction behind the active turn (default false). */
          subagentQueue: { type: "boolean" },
        },
        required: ["sessionID", "tokens"],
        additionalProperties: false,
      },
      output: setSessionAutoCompactOutput,
    },
    getSettings: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: settingsSchema,
    },
    setRequestTimeout: {
      input: {
        type: "object",
        properties: {
          seconds: { type: "integer", minimum: 5, maximum: 86400 },
        },
        required: ["seconds"],
        additionalProperties: false,
      },
      output: setRequestTimeoutOutput,
    },
    setAutoRefresh: {
      input: {
        type: "object",
        properties: {
          providerID,
          enabled: { type: "boolean" },
        },
        required: ["providerID", "enabled"],
        additionalProperties: false,
      },
      output: setAutoRefreshOutput,
    },
    setModelThinking: {
      input: {
        type: "object",
        properties: {
          providerID,
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
          enabled: { type: "boolean" },
          effort: { type: "string", minLength: 1, maxLength: 64 },
        },
        required: ["providerID", "modelID", "enabled"],
        additionalProperties: false,
      },
      output: setModelThinkingOutput,
    },
    setModelLimit: {
      input: {
        type: "object",
        properties: {
          providerID,
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
          context: { type: "integer", minimum: 0, maximum: 100000000 },
          input: { type: "integer", minimum: 0, maximum: 100000000 },
          output: { type: "integer", minimum: 0, maximum: 100000000 },
        },
        required: ["providerID", "modelID"],
        additionalProperties: false,
      },
      output: setModelLimitOutput,
    },
    addAccount: {
      input: {
        type: "object",
        properties: {
          providerID,
          label: { type: "string", minLength: 1, maxLength: 64 },
          apiKey: { type: "string", minLength: 1, maxLength: 8192 },
        },
        required: ["providerID", "label", "apiKey"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
    editAccount: {
      input: {
        type: "object",
        properties: {
          providerID,
          accountID: { type: "string", minLength: 1, maxLength: 256 },
          label: { type: "string", minLength: 1, maxLength: 64 },
          apiKey: { type: "string", minLength: 1, maxLength: 8192 },
        },
        required: ["providerID", "accountID"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
    getAccountKey: {
      input: {
        type: "object",
        properties: {
          providerID,
          accountID: { type: "string", minLength: 1, maxLength: 256 },
        },
        required: ["providerID", "accountID"],
        additionalProperties: false,
      },
      output: accountKeyOutput,
    },
    switchAccount: {
      input: {
        type: "object",
        properties: {
          providerID,
          accountID: { type: "string", minLength: 1, maxLength: 256 },
        },
        required: ["providerID", "accountID"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
    removeAccount: {
      input: {
        type: "object",
        properties: {
          providerID,
          accountID: { type: "string", minLength: 1, maxLength: 256 },
        },
        required: ["providerID", "accountID"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
    removeProvider: {
      input: {
        type: "object",
        properties: { providerID },
        required: ["providerID"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
    removeModel: {
      input: {
        type: "object",
        properties: {
          providerID,
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
        },
        required: ["providerID", "modelID"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
    updateProvider: {
      input: {
        type: "object",
        properties: {
          providerID,
          newProviderID: providerID,
          name: { type: "string", maxLength: 256 },
          baseURL: { type: "string", minLength: 1, maxLength: 2048 },
        },
        required: ["providerID"],
        additionalProperties: false,
      },
      output: manageOutput,
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

export type DynamicProvidersRpc = typeof DynamicProvidersRpc

export interface ModelThinkingSupport {
  readonly toggle: boolean
  readonly efforts: readonly string[]
}

export interface ModelThinkingPreference {
  readonly enabled: boolean
  readonly effort?: string
}

/** Secret-free metadata for one model shown in Providers+. */
export interface ModelDetail {
  readonly id: string
  readonly name: string
  readonly type?: ModelType
  /** `custom` marks a config-defined model entry that discovery never rewrites. */
  readonly source?: "discovered" | "custom"
  readonly context?: number
  /** Effective max input tokens (discovery/config limit or plugin override). */
  readonly inputLimit?: number
  readonly output?: number
  readonly input?: readonly string[]
  readonly tools?: boolean
  readonly reasoning?: boolean
  readonly thinking?: ModelThinkingSupport
  readonly preference?: ModelThinkingPreference
}

/** Secret-free per-provider state, safe to return over RPC and tool output. */
export interface ProviderStatus {
  readonly id: string
  /** Configured display name, when set. */
  readonly name?: string
  readonly baseURL: string
  readonly models: number
  readonly modelIDs: readonly string[]
  /** Rich per-model metadata (name, limits, modalities, thinking support/preference). */
  readonly modelDetails?: readonly ModelDetail[]
  readonly refreshedAt?: number
  readonly lastError?: string
  /** Added in this session and not yet acknowledged by a config reload. */
  readonly pending?: boolean
  /** Per-provider auto refresh is on (default on; absent when explicitly off). */
  readonly autoRefresh?: boolean
  /** Named accounts from OpenCode's credential store for this provider. */
  readonly accounts?: readonly ProviderAccount[]
}

/** Secret-free account descriptor shown in Providers+. */
export interface ProviderAccount {
  readonly id: string
  readonly label: string
  readonly method: AccountMethod
  readonly active: boolean
}

export interface StatusResult {
  readonly providers: readonly ProviderStatus[]
  readonly requestTimeoutSeconds?: number
}

export interface RefreshResult {
  readonly providerCount: number
  readonly totalModels: number
  readonly failures: number
  readonly updatedProviderIds: readonly string[]
  readonly warnings: readonly string[]
  readonly errors: readonly string[]
  readonly providers: readonly ProviderStatus[]
  readonly cancelled?: boolean
}

export type AddErrorCode = (typeof ADD_ERROR_CODES)[number]

export type AddProviderResult =
  | {
      readonly ok: true
      readonly message: string
      readonly modelCount: number
      readonly configPath: string
      readonly credentialStored: boolean
      readonly warnings: readonly string[]
    }
  | {
      readonly ok: false
      readonly code: AddErrorCode
      readonly message: string
    }

export type AddModelErrorCode = (typeof ADD_MODEL_ERROR_CODES)[number]

export type AddModelResult =
  | {
      readonly ok: true
      readonly message: string
      readonly added: readonly string[]
      readonly skipped: readonly string[]
      readonly configPath?: string
      readonly discoveryKept: boolean
    }
  | {
      readonly ok: false
      readonly code: AddModelErrorCode
      readonly message: string
    }

export type AddModelLimit = {
  readonly input?: number
  readonly output?: number
}

export type SessionContextErrorCode = (typeof SESSION_CONTEXT_ERROR_CODES)[number]

export type SessionThinkingEntry = {
  readonly providerID: string
  readonly modelID: string
  readonly enabled: boolean
  readonly effort?: string
}

export type SessionContextInfo = {
  readonly sessionID: string
  readonly providerID?: string
  readonly modelID?: string
  readonly context?: number
  readonly defaultContext?: number
  readonly autoCompactAt?: number
  readonly autoCompactQueue?: boolean
  readonly subagentAutoCompactAt?: number
  readonly subagentAutoCompactQueue?: boolean
  readonly usedTokens?: number
  readonly thinkingPreferences?: readonly SessionThinkingEntry[]
}

export type SessionThinkingErrorCode = (typeof SESSION_THINKING_ERROR_CODES)[number]

export type SetSessionThinkingInput = {
  readonly sessionID: string
  readonly providerID: string
  readonly modelID: string
  readonly enabled: boolean
  readonly effort?: string
}

export type SetSessionThinkingResult =
  | {
      readonly ok: true
      readonly message: string
      readonly sessionID: string
      readonly providerID: string
      readonly modelID: string
      readonly enabled: boolean
      readonly effort?: string
      readonly applied: boolean
      readonly persisted: boolean
    }
  | {
      readonly ok: false
      readonly code: SessionThinkingErrorCode
      readonly message: string
    }

export type SessionAutoCompactErrorCode = (typeof SESSION_AUTO_COMPACT_ERROR_CODES)[number]

export type SetSessionAutoCompactInput = {
  readonly sessionID: string
  /** Token threshold; 0 disables automatic compaction for the session. */
  readonly tokens: number
  /** Queue the compaction behind the current turn (default false: send without queue). */
  readonly queue?: boolean
  /** Shared auto-compact threshold for subagent sessions; 0 turns it off. */
  readonly subagentTokens?: number
  /** Queue subagent compaction behind the active turn (default false). */
  readonly subagentQueue?: boolean
}

export type SetSessionAutoCompactResult =
  | {
      readonly ok: true
      readonly message: string
      readonly sessionID: string
      readonly autoCompactAt?: number
      readonly autoCompactQueue?: boolean
      readonly subagentAutoCompactAt?: number
      readonly subagentAutoCompactQueue?: boolean
    }
  | {
      readonly ok: false
      readonly code: SessionAutoCompactErrorCode
      readonly message: string
    }

export type RequestTimeoutErrorCode = (typeof REQUEST_TIMEOUT_ERROR_CODES)[number]

export interface SettingsInfo {
  readonly requestTimeoutSeconds: number
}

export type SetRequestTimeoutResult =
  | {
      readonly ok: true
      readonly message: string
      readonly requestTimeoutSeconds: number
      readonly persisted: boolean
      readonly configPath?: string
    }
  | {
      readonly ok: false
      readonly code: RequestTimeoutErrorCode
      readonly message: string
    }

export type SetSessionContextInput = {
  readonly sessionID: string
  /** Chosen context window in tokens; omit or 0 to reset to the model default. */
  readonly context?: number
}

export type SetSessionContextResult =
  | {
      readonly ok: true
      readonly message: string
      readonly sessionID: string
      readonly providerID?: string
      readonly modelID?: string
      readonly context?: number
      readonly defaultContext?: number
    }
  | {
      readonly ok: false
      readonly code: SessionContextErrorCode
      readonly message: string
    }

export type AutoRefreshErrorCode = (typeof AUTO_REFRESH_ERROR_CODES)[number]

export type SetAutoRefreshInput = {
  readonly providerID: string
  readonly enabled: boolean
}

export type SetAutoRefreshResult =
  | {
      readonly ok: true
      readonly message: string
      readonly providerID: string
      readonly enabled: boolean
      readonly persisted: boolean
      readonly configPath?: string
    }
  | {
      readonly ok: false
      readonly code: AutoRefreshErrorCode
      readonly message: string
    }

export type ManageErrorCode = (typeof MANAGE_ERROR_CODES)[number]

export type ManageResult =
  | {
      readonly ok: true
      readonly message: string
      readonly providerID?: string
      readonly accounts?: readonly ProviderAccount[]
    }
  | {
      readonly ok: false
      readonly code: ManageErrorCode
      readonly message: string
    }

export type AddAccountInput = {
  readonly providerID: string
  readonly label: string
  readonly apiKey: string
}

export type EditAccountInput = {
  readonly providerID: string
  readonly accountID: string
  readonly label?: string
  readonly apiKey?: string
}

export type AccountKeyInput = {
  readonly providerID: string
  readonly accountID: string
}

export type AccountKeyResult =
  | {
      readonly ok: true
      readonly message: string
      readonly providerID: string
      readonly accountID: string
      readonly apiKey: string
    }
  | {
      readonly ok: false
      readonly code: ManageErrorCode
      readonly message: string
    }

export type SwitchAccountInput = {
  readonly providerID: string
  readonly accountID: string
}

export type RemoveAccountInput = {
  readonly providerID: string
  readonly accountID: string
}

export type RemoveProviderInput = {
  readonly providerID: string
}

export type RemoveModelInput = {
  readonly providerID: string
  readonly modelID: string
}

export type UpdateProviderInput = {
  readonly providerID: string
  readonly newProviderID?: string
  /** Empty string clears the display name. */
  readonly name?: string
  readonly baseURL?: string
}

export type ModelThinkingErrorCode = (typeof MODEL_THINKING_ERROR_CODES)[number]

export type SetModelThinkingInput = {
  readonly providerID: string
  readonly modelID: string
  readonly enabled: boolean
  readonly effort?: string
}

export type SetModelThinkingResult =
  | {
      readonly ok: true
      readonly message: string
      readonly providerID: string
      readonly modelID: string
      readonly enabled: boolean
      readonly effort?: string
      readonly persisted: boolean
      readonly configPath?: string
    }
  | {
      readonly ok: false
      readonly code: ModelThinkingErrorCode
      readonly message: string
    }

export type ModelLimitErrorCode = (typeof MODEL_LIMIT_ERROR_CODES)[number]
export type ModelLimits = {
  readonly context?: number
  readonly input?: number
  readonly output?: number
}

export type SetModelLimitInput = {
  readonly providerID: string
  readonly modelID: string
  /** Omit to keep the current override; 0 restores the default. */
  readonly context?: number
  readonly input?: number
  readonly output?: number
}

export type SetModelLimitResult =
  | {
      readonly ok: true
      readonly message: string
      readonly providerID: string
      readonly modelID: string
      readonly limit?: ModelLimits
      readonly persisted: boolean
      readonly configPath?: string
    }
  | {
      readonly ok: false
      readonly code: ModelLimitErrorCode
      readonly message: string
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string")

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0

const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value)

export function isProviderAccount(value: unknown): value is ProviderAccount {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    typeof value.method === "string" &&
    (ACCOUNT_METHODS as readonly string[]).includes(value.method) &&
    typeof value.active === "boolean"
  )
}

export function isManageResult(value: unknown): value is ManageResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      optional(value.providerID, (v) => typeof v === "string") &&
      optional(value.accounts, (v) => Array.isArray(v) && v.every(isProviderAccount))
    )
  }
  return value.ok === false && typeof value.code === "string" && (MANAGE_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isAccountKeyResult(value: unknown): value is AccountKeyResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.providerID === "string" &&
      typeof value.accountID === "string" &&
      typeof value.apiKey === "string"
    )
  }
  return value.ok === false && typeof value.code === "string" && (MANAGE_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isProviderStatus(value: unknown): value is ProviderStatus {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    optional(value.name, (v) => typeof v === "string") &&
    typeof value.baseURL === "string" &&
    isCount(value.models) &&
    isStrings(value.modelIDs) &&
    optional(value.modelDetails, (v) => Array.isArray(v) && v.every(isModelDetail)) &&
    optional(value.refreshedAt, (v) => typeof v === "number" && Number.isFinite(v)) &&
    optional(value.lastError, (v) => typeof v === "string") &&
    optional(value.pending, (v) => typeof v === "boolean") &&
    optional(value.autoRefresh, (v) => typeof v === "boolean") &&
    optional(value.accounts, (v) => Array.isArray(v) && v.every(isProviderAccount))
  )
}

export function isModelThinkingSupport(value: unknown): value is ModelThinkingSupport {
  return isRecord(value) && typeof value.toggle === "boolean" && isStrings(value.efforts)
}

export function isModelThinkingPreference(value: unknown): value is ModelThinkingPreference {
  return isRecord(value) && typeof value.enabled === "boolean" && optional(value.effort, (v) => typeof v === "string")
}

export function isModelDetail(value: unknown): value is ModelDetail {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    optional(value.type, isModelType) &&
    optional(value.source, (v) => v === "discovered" || v === "custom") &&
    optional(value.context, (v) => isCount(v)) &&
    optional(value.inputLimit, (v) => isCount(v)) &&
    optional(value.output, (v) => isCount(v)) &&
    optional(value.input, isStrings) &&
    optional(value.tools, (v) => typeof v === "boolean") &&
    optional(value.reasoning, (v) => typeof v === "boolean") &&
    optional(value.thinking, isModelThinkingSupport) &&
    optional(value.preference, isModelThinkingPreference)
  )
}

export function isStatusResult(value: unknown): value is StatusResult {
  return (
    isRecord(value) &&
    Array.isArray(value.providers) &&
    value.providers.every(isProviderStatus) &&
    optional(
      value.requestTimeoutSeconds,
      (v) => typeof v === "number" && Number.isInteger(v) && v >= 5 && v <= 86400,
    )
  )
}

/**
 * Runtime narrowing for RPC results received by a client (the TUI). The output JSON
 * schemas above describe the union of both result shapes; these guards are the
 * discriminated check (success-only fields required on success, known code on failure).
 */
export function isRefreshResult(value: unknown): value is RefreshResult {
  return (
    isRecord(value) &&
    isCount(value.providerCount) &&
    isCount(value.totalModels) &&
    isCount(value.failures) &&
    isStrings(value.updatedProviderIds) &&
    isStrings(value.warnings) &&
    isStrings(value.errors) &&
    Array.isArray(value.providers) &&
    value.providers.every(isProviderStatus) &&
    optional(value.cancelled, (v) => typeof v === "boolean")
  )
}

export function isAddProviderResult(value: unknown): value is AddProviderResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return isCount(value.modelCount) && typeof value.configPath === "string" && typeof value.credentialStored === "boolean" && isStrings(value.warnings)
  }
  return value.ok === false && typeof value.code === "string" && (ADD_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isAddModelResult(value: unknown): value is AddModelResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      isStrings(value.added) &&
      isStrings(value.skipped) &&
      optional(value.configPath, (v) => typeof v === "string") &&
      typeof value.discoveryKept === "boolean"
    )
  }
  return value.ok === false && typeof value.code === "string" && (ADD_MODEL_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isSetAutoRefreshResult(value: unknown): value is SetAutoRefreshResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.providerID === "string" &&
      typeof value.enabled === "boolean" &&
      typeof value.persisted === "boolean" &&
      optional(value.configPath, (v) => typeof v === "string")
    )
  }
  return value.ok === false && typeof value.code === "string" && (AUTO_REFRESH_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isSetModelThinkingResult(value: unknown): value is SetModelThinkingResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.providerID === "string" &&
      typeof value.modelID === "string" &&
      typeof value.enabled === "boolean" &&
      optional(value.effort, (v) => typeof v === "string") &&
      typeof value.persisted === "boolean" &&
      optional(value.configPath, (v) => typeof v === "string")
    )
  }
  return value.ok === false && typeof value.code === "string" && (MODEL_THINKING_ERROR_CODES as readonly string[]).includes(value.code)
}

function isModelLimits(value: unknown): value is ModelLimits {
  return (
    isRecord(value) &&
    optional(value.context, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1) &&
    optional(value.input, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1) &&
    optional(value.output, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1)
  )
}

export function isSetModelLimitResult(value: unknown): value is SetModelLimitResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.providerID === "string" &&
      typeof value.modelID === "string" &&
      optional(value.limit, isModelLimits) &&
      typeof value.persisted === "boolean" &&
      optional(value.configPath, (v) => typeof v === "string")
    )
  }
  return value.ok === false && typeof value.code === "string" && (MODEL_LIMIT_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isSessionContextInfo(value: unknown): value is SessionContextInfo {
  return (
    isRecord(value) &&
    typeof value.sessionID === "string" &&
    optional(value.providerID, (v) => typeof v === "string") &&
    optional(value.modelID, (v) => typeof v === "string") &&
    optional(value.context, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1000) &&
    optional(value.defaultContext, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1) &&
    optional(value.autoCompactAt, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1000) &&
    optional(value.autoCompactQueue, (v) => typeof v === "boolean") &&
    optional(value.subagentAutoCompactAt, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1000) &&
    optional(value.subagentAutoCompactQueue, (v) => typeof v === "boolean") &&
    optional(value.usedTokens, (v) => isCount(v)) &&
    optional(
      value.thinkingPreferences,
      (v) =>
        Array.isArray(v) &&
        v.every(
          (entry) =>
            isRecord(entry) &&
            typeof entry.providerID === "string" &&
            typeof entry.modelID === "string" &&
            typeof entry.enabled === "boolean" &&
            optional(entry.effort, (effort) => typeof effort === "string"),
        ),
    )
  )
}

export function isSetSessionThinkingResult(value: unknown): value is SetSessionThinkingResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.sessionID === "string" &&
      typeof value.providerID === "string" &&
      typeof value.modelID === "string" &&
      typeof value.enabled === "boolean" &&
      optional(value.effort, (v) => typeof v === "string") &&
      typeof value.applied === "boolean" &&
      typeof value.persisted === "boolean"
    )
  }
  return value.ok === false && typeof value.code === "string" && (SESSION_THINKING_ERROR_CODES as readonly string[]).includes(value.code)
}

export function isSetSessionAutoCompactResult(value: unknown): value is SetSessionAutoCompactResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.sessionID === "string" &&
      optional(value.autoCompactAt, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1000) &&
      optional(value.autoCompactQueue, (v) => typeof v === "boolean") &&
      optional(value.subagentAutoCompactAt, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1000) &&
      optional(value.subagentAutoCompactQueue, (v) => typeof v === "boolean")
    )
  }
  return (
    value.ok === false &&
    typeof value.code === "string" &&
    (SESSION_AUTO_COMPACT_ERROR_CODES as readonly string[]).includes(value.code)
  )
}

export function isSettingsInfo(value: unknown): value is SettingsInfo {
  return (
    isRecord(value) &&
    typeof value.requestTimeoutSeconds === "number" &&
    Number.isInteger(value.requestTimeoutSeconds) &&
    value.requestTimeoutSeconds >= 5 &&
    value.requestTimeoutSeconds <= 86400
  )
}

export function isSetRequestTimeoutResult(value: unknown): value is SetRequestTimeoutResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.requestTimeoutSeconds === "number" &&
      Number.isInteger(value.requestTimeoutSeconds) &&
      value.requestTimeoutSeconds >= 5 &&
      value.requestTimeoutSeconds <= 86400 &&
      typeof value.persisted === "boolean" &&
      optional(value.configPath, (v) => typeof v === "string")
    )
  }
  return (
    value.ok === false &&
    typeof value.code === "string" &&
    (REQUEST_TIMEOUT_ERROR_CODES as readonly string[]).includes(value.code)
  )
}

export function isSetSessionContextResult(value: unknown): value is SetSessionContextResult {
  if (!isRecord(value) || typeof value.message !== "string") return false
  if (value.ok === true) {
    return (
      typeof value.sessionID === "string" &&
      optional(value.providerID, (v) => typeof v === "string") &&
      optional(value.modelID, (v) => typeof v === "string") &&
      optional(value.context, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1000) &&
      optional(value.defaultContext, (v) => typeof v === "number" && Number.isInteger(v) && v >= 1)
    )
  }
  return value.ok === false && typeof value.code === "string" && (SESSION_CONTEXT_ERROR_CODES as readonly string[]).includes(value.code)
}
