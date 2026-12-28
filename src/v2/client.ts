import type { Plugin } from "@opencode/plugin/tui"
import {
  DynamicProvidersRpc,
  isAccountKeyResult,
  isAddModelResult,
  isAddProviderResult,
  isManageResult,
  isRefreshResult,
  isSessionContextInfo,
  isSetAutoRefreshResult,
  isSetModelLimitResult,
  isSetModelThinkingResult,
  isSetRequestTimeoutResult,
  isSetSessionAutoCompactResult,
  isSetSessionContextResult,
  isSetSessionThinkingResult,
  isSettingsInfo,
  isStatusResult,
  type AccountKeyInput,
  type AccountKeyResult,
  type AddAccountInput,
  type AddModelLimit,
  type AddModelResult,
  type AddProviderResult,
  type EditAccountInput,
  type ManageResult,
  type ModelType,
  type RefreshResult,
  type RemoveAccountInput,
  type RemoveModelInput,
  type RemoveProviderInput,
  type SessionAutoCompactErrorCode,
  type SessionContextInfo,
  type SetAutoRefreshResult,
  type SetModelLimitInput,
  type SetModelLimitResult,
  type SetModelThinkingInput,
  type SetModelThinkingResult,
  type SetRequestTimeoutResult,
  type SetSessionAutoCompactResult,
  type SetSessionContextInput,
  type SetSessionContextResult,
  type SetSessionThinkingInput,
  type SetSessionThinkingResult,
  type SettingsInfo,
  type StatusResult,
  type SwitchAccountInput,
  type UpdateProviderInput,
} from "./rpc.js"

export { inferApiStyle, MODEL_TYPES } from "./rpc.js"
export type { ModelType } from "./rpc.js"

/** Shared TUI-side plumbing: the RPC client wrapper used by the commands and the Providers+ UI. */

export type Context = Plugin.Context

export class UnexpectedResult extends Error {
  constructor() {
    super("The server returned an unexpected response. Is the server plugin the same version?")
  }
}

export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message
  }
  return String(error)
}

/** RPC client narrowed by runtime guards. All discovery/persistence happens on the server. */
export function rpcApi(ctx: Context) {
  const client = ctx.client.rpc(DynamicProvidersRpc)
  // Discovery, credentials and config writes all happen on the server for this location,
  // including for remote-attached TUIs. The TUI never touches the local filesystem.
  const options = ctx.location ? { location: { directory: ctx.location.directory } } : undefined
  return {
    refresh: async (input: { providerID?: string }): Promise<RefreshResult> => {
      const result: unknown = await client.refresh(input, options)
      if (!isRefreshResult(result)) throw new UnexpectedResult()
      return result
    },
    addProvider: async (input: { providerID: string; baseURL: string; apiKey?: string; apiStyle?: "openai" | "anthropic"; overwrite?: boolean }): Promise<AddProviderResult> => {
      const result: unknown = await client.addProvider(input, options)
      if (!isAddProviderResult(result)) throw new UnexpectedResult()
      return result
    },
    addModel: async (input: { providerID: string; modelIDs: string[]; type?: ModelType; limit?: AddModelLimit }): Promise<AddModelResult> => {
      const result: unknown = await client.addModel(input, options)
      if (!isAddModelResult(result)) throw new UnexpectedResult()
      return result
    },
    updateProvider: async (input: UpdateProviderInput): Promise<ManageResult> => {
      const result: unknown = await client.updateProvider(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    removeProvider: async (input: RemoveProviderInput): Promise<ManageResult> => {
      const result: unknown = await client.removeProvider(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    removeModel: async (input: RemoveModelInput): Promise<ManageResult> => {
      const result: unknown = await client.removeModel(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    setModelLimit: async (input: SetModelLimitInput): Promise<SetModelLimitResult> => {
      const result: unknown = await client.setModelLimit(input, options)
      if (!isSetModelLimitResult(result)) throw new UnexpectedResult()
      return result
    },
    addAccount: async (input: AddAccountInput): Promise<ManageResult> => {
      const result: unknown = await client.addAccount(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    editAccount: async (input: EditAccountInput): Promise<ManageResult> => {
      const result: unknown = await client.editAccount(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    getAccountKey: async (input: AccountKeyInput): Promise<AccountKeyResult> => {
      const result: unknown = await client.getAccountKey(input, options)
      if (!isAccountKeyResult(result)) throw new UnexpectedResult()
      return result
    },
    switchAccount: async (input: SwitchAccountInput): Promise<ManageResult> => {
      const result: unknown = await client.switchAccount(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    removeAccount: async (input: RemoveAccountInput): Promise<ManageResult> => {
      const result: unknown = await client.removeAccount(input, options)
      if (!isManageResult(result)) throw new UnexpectedResult()
      return result
    },
    getSessionContext: async (input: { sessionID: string }): Promise<SessionContextInfo> => {
      const result: unknown = await client.getSessionContext(input, options)
      if (!isSessionContextInfo(result)) throw new UnexpectedResult()
      return result
    },
    setSessionContext: async (input: SetSessionContextInput): Promise<SetSessionContextResult> => {
      const result: unknown = await client.setSessionContext(input, options)
      if (!isSetSessionContextResult(result)) throw new UnexpectedResult()
      return result
    },
    setSessionAutoCompact: async (input: { sessionID: string; tokens: number; queue?: boolean; subagentTokens?: number; subagentQueue?: boolean }): Promise<SetSessionAutoCompactResult> => {
      const result: unknown = await client.setSessionAutoCompact(input, options)
      if (!isSetSessionAutoCompactResult(result)) throw new UnexpectedResult()
      return result
    },
    setSessionThinking: async (input: SetSessionThinkingInput): Promise<SetSessionThinkingResult> => {
      const result: unknown = await client.setSessionThinking(input, options)
      if (!isSetSessionThinkingResult(result)) throw new UnexpectedResult()
      return result
    },
    getSettings: async (): Promise<SettingsInfo> => {
      const result: unknown = await client.getSettings({}, options)
      if (!isSettingsInfo(result)) throw new UnexpectedResult()
      return result
    },
    setRequestTimeout: async (input: { seconds: number }): Promise<SetRequestTimeoutResult> => {
      const result: unknown = await client.setRequestTimeout(input, options)
      if (!isSetRequestTimeoutResult(result)) throw new UnexpectedResult()
      return result
    },
    setAutoRefresh: async (input: { providerID: string; enabled: boolean }): Promise<SetAutoRefreshResult> => {
      const result: unknown = await client.setAutoRefresh(input, options)
      if (!isSetAutoRefreshResult(result)) throw new UnexpectedResult()
      return result
    },
    setModelThinking: async (input: SetModelThinkingInput): Promise<SetModelThinkingResult> => {
      const result: unknown = await client.setModelThinking(input, options)
      if (!isSetModelThinkingResult(result)) throw new UnexpectedResult()
      return result
    },
    status: async (): Promise<StatusResult["providers"]> => {
      const result: unknown = await client.status({}, options)
      if (!isStatusResult(result)) throw new UnexpectedResult()
      return result.providers
    },
  }
}

export type ProvidersApi = ReturnType<typeof rpcApi>
