import type { Plugin } from "@opencode/plugin/tui"
import {
  DynamicProvidersRpc,
  isAddModelResult,
  isAddProviderResult,
  isRefreshResult,
  isSetAutoRefreshResult,
  isSetModelThinkingResult,
  isStatusResult,
  type AddModelResult,
  type AddProviderResult,
  type ModelType,
  type RefreshResult,
  type SetAutoRefreshResult,
  type SetModelThinkingInput,
  type SetModelThinkingResult,
  type StatusResult,
} from "./rpc.js"

export { MODEL_TYPES } from "./rpc.js"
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
    addModel: async (input: { providerID: string; modelIDs: string[]; type?: ModelType }): Promise<AddModelResult> => {
      const result: unknown = await client.addModel(input, options)
      if (!isAddModelResult(result)) throw new UnexpectedResult()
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
