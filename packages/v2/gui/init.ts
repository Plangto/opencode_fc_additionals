import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC_ID = "opencode-fc-additionals-v2"
const MODEL_TYPES = ["chat", "decision", "image", "video", "realtime", "embedding", "transcription"] as const

interface ModelDetail {
  readonly id: string
  readonly name: string
  readonly type?: string
  readonly source?: "discovered" | "custom"
  readonly context?: number
  readonly inputLimit?: number
  readonly output?: number
  readonly input?: readonly string[]
  readonly tools?: boolean
  readonly reasoning?: boolean
  readonly thinking?: { readonly toggle: boolean; readonly efforts: readonly string[] }
  readonly preference?: { readonly enabled: boolean; readonly effort?: string }
}

interface ProviderAccount {
  readonly id: string
  readonly label: string
  readonly method: string
  readonly active: boolean
}

interface ProviderStatus {
  readonly id: string
  readonly baseURL: string
  readonly models: number
  readonly modelIDs: readonly string[]
  readonly modelDetails?: readonly ModelDetail[]
  readonly refreshedAt?: number
  readonly lastError?: string
  readonly pending?: boolean
  readonly autoRefresh?: boolean
  readonly accounts?: readonly ProviderAccount[]
}

interface StatusResult {
  readonly providers: readonly ProviderStatus[]
  readonly requestTimeoutSeconds?: number
}

interface RefreshResult {
  readonly providerCount: number
  readonly totalModels: number
  readonly failures: number
  readonly updatedProviderIds: readonly string[]
  readonly warnings: readonly string[]
  readonly errors: readonly string[]
}

interface ActionResult {
  readonly ok: boolean
  readonly message?: string
  readonly code?: string
}

interface SessionContextInfo {
  readonly sessionID: string
  readonly providerID?: string
  readonly modelID?: string
  readonly context?: number
  readonly defaultContext?: number
  readonly autoCompactAt?: number
  readonly usedTokens?: number
}

interface SessionContextState {
  readonly loading: boolean
  readonly context?: number
  readonly defaultContext?: number
  readonly autoCompactAt?: number
  readonly usedTokens?: number
  readonly modelID?: string
}

function parseContextInput(raw: string): number | null {
  const text = raw.trim().replaceAll(/[,_\s]/g, "")
  if (text.length === 0) return 0
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(text)
  if (!match) return null
  const unit = match[2]?.toLowerCase()
  const tokens = Math.round(Number(match[1]) * (unit === "k" ? 1000 : unit === "m" ? 1000000 : 1))
  if (!Number.isFinite(tokens) || tokens < 0 || tokens > 100_000_000) return null
  if (tokens !== 0 && tokens < 1000) return null
  return tokens
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}k`
  return String(tokens)
}

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message
  }
  return String(error)
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const App = ctx.GetService("App")
  const Store = ctx.GetService("Store")

  let providers: ProviderStatus[] = []
  const selectedMemory = Store.Memory<string>("providers.selected", "")
  // Last status snapshot, shared across GUI plugin hot reloads (e.g. after a config save).
  // It keeps the open provider and its models painted while the reloaded plugin settles.
  const providersCache = Store.Memory<{ list: ProviderStatus[]; requestTimeoutSeconds?: number }>("providers.cache", { list: [] })
  const cached = providersCache.Get()
  providers = Array.isArray(cached?.list) ? cached.list : []
  let requestTimeoutSeconds = typeof cached?.requestTimeoutSeconds === "number" ? cached.requestTimeoutSeconds : 180
  let selected: string | null = selectedMemory.Get() || null
  let loading = providers.length === 0
  let error = ""
  const busyKeys = new Set<string>()
  const sessionContexts = new Map<string, SessionContextState>()
  const sessionContextLoading = new Set<string>()
  const changed = ctx.CreateSignal()
  let statusSeq = 0
  let statusRetry: ReturnType<typeof setTimeout> | undefined
  let missingStatusRetries = 0
  let errorStatusRetries = 0

  function touch(): void {
    changed.Fire()
  }

  function cacheProviders(): void {
    try {
      providersCache.Set({ list: providers, requestTimeoutSeconds })
    } catch {
      // Memory cache is best effort; the panel still works without it.
    }
  }

  function patchProvider(providerID: string, patch: (entry: ProviderStatus) => ProviderStatus): void {
    providers = providers.map((entry) => (entry.id === providerID ? patch(entry) : entry))
    cacheProviders()
    touch()
  }

  function patchModel(providerID: string, modelID: string, patch: (model: ModelDetail) => ModelDetail): void {
    patchProvider(providerID, (entry) => ({
      ...entry,
      modelDetails: (entry.modelDetails ?? []).map((model) => (model.id === modelID ? patch(model) : model)),
    }))
  }

  function scheduleStatusRetry(delay: number): void {
    if (statusRetry) return
    statusRetry = setTimeout(() => {
      statusRetry = undefined
      task.spawn(async () => {
        await loadStatus(true)
      })
    }, delay)
  }

  function isBusy(key: string): boolean {
    return busyKeys.has(key)
  }

  function begin(key: string): boolean {
    if (busyKeys.has(key)) return false
    busyKeys.add(key)
    touch()
    return true
  }

  function end(key: string): void {
    if (busyKeys.delete(key)) touch()
  }

  function selectProvider(providerID: string | null): void {
    selected = providerID
    const saved = providerID ?? ""
    if (selectedMemory.Get() !== saved) selectedMemory.Set(saved)
  }

  async function callRpc<T>(method: string, input: unknown = {}): Promise<T> {
    const res = await Server.RpcAsync<T>(RPC_ID, method, input)
    if (!res.ok) {
      const json = res.json as { message?: unknown; error?: unknown } | undefined
      const fromJson =
        json && typeof json.message === "string"
          ? json.message
          : json && typeof json.error === "string"
            ? json.error
            : undefined
      const text = (res.text ?? "").trim()
      let fromText: string | undefined
      if (text) {
        try {
          const parsed = JSON.parse(text) as { message?: unknown; error?: unknown }
          if (typeof parsed.message === "string") fromText = parsed.message
          else if (typeof parsed.error === "string") fromText = parsed.error
        } catch {
          fromText = text.slice(0, 500)
        }
      }
      throw new Error(fromJson ?? fromText ?? res.error ?? `Request failed (${res.status})`)
    }
    const body = res.json as { readonly output?: T } | T | undefined
    // Plugin RPC success responses are wrapped as {"output": <method result>}.
    if (body && typeof body === "object" && "output" in body) return (body as { readonly output: T }).output
    return body as T
  }

  /**
   * Idempotent settings saves can lose their transport while a config write hot-reloads the
   * host plugin. Retry briefly instead of making the user click again; the value written is
   * the same on every attempt.
   */
  async function callSettingsRpc<T>(method: string, input: unknown = {}): Promise<T> {
    const delays = [300, 700]
    let last: unknown
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await callRpc<T>(method, input)
      } catch (cause) {
        last = cause
        if (attempt < delays.length) await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
      }
    }
    throw last
  }

  async function loadStatus(wait = true): Promise<void> {
    const seq = ++statusSeq
    try {
      const data = await callRpc<StatusResult>("status", wait ? {} : { wait: false })
      if (seq !== statusSeq) return
      if (typeof data?.requestTimeoutSeconds === "number") requestTimeoutSeconds = data.requestTimeoutSeconds
      let next = Array.isArray(data?.providers) ? data.providers : []
      // A config save hot-reloads the server plugin; while the new instance starts, status can
      // briefly omit every provider. Keep the open provider's last snapshot until it returns
      // instead of clearing the selection and bouncing the user back to the provider list.
      if (selected) {
        const previous = providers.find((provider) => provider.id === selected)
        if (previous && !next.some((provider) => provider.id === selected)) {
          if (missingStatusRetries < 20) {
            next = [...next, previous]
            missingStatusRetries++
            scheduleStatusRetry(300)
          } else {
            // Still absent after several seconds: the provider was removed.
            missingStatusRetries = 0
            selectProvider(null)
          }
        } else {
          missingStatusRetries = 0
        }
      }
      providers = next
      cacheProviders()
      error = ""
      errorStatusRetries = 0
    } catch (cause) {
      if (seq !== statusSeq) return
      // Keep showing cached providers during a transient plugin reload; retry quietly.
      if (providers.length > 0 && errorStatusRetries < 10) {
        errorStatusRetries++
        scheduleStatusRetry(500)
      } else {
        error = errorText(cause)
      }
    } finally {
      if (seq === statusSeq) {
        loading = false
        touch()
      }
    }
  }

  function openProviders(): void {
    const route = App.Route()
    if (route && (route.kind === "session" || route.kind === "draft")) Layout.OpenPanel("providers")
    else Layout.OpenSettings("providers")
  }

  function startRefresh(providerID?: string): void {
    const key = providerID ? `refresh:${providerID}` : "refresh-all"
    if (!begin(key)) return
    task.spawn(async () => {
      try {
        const res = await callRpc<RefreshResult>("refresh", providerID ? { providerID } : {})
        if (res.failures > 0) {
          Toast.Error(
            "Providers+ refresh failed",
            (res.errors ?? []).join("\n") || `${res.failures} provider(s) failed.`,
          )
        } else {
          Toast.Success(
            "Providers+ refreshed",
            `Reloaded ${res.totalModels} model(s) from ${(res.updatedProviderIds ?? []).length} provider(s).`,
          )
        }
        for (const warning of res.warnings ?? []) Toast.Info("Providers+ warning", warning)
        await loadStatus()
      } catch (cause) {
        Toast.Error("Providers+ refresh failed", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function addProviderFlow(): void {
    if (isBusy("add-provider")) return
    task.spawn(async () => {
      try {
        const providerID = (await Dialog.PromptAsync({
          title: "Add provider — Provider ID",
          body: "Alphanumeric, hyphens and underscores only. Saved to your global OpenCode config.",
          placeholder: "my-proxy",
          confirmLabel: "Next",
        }))?.trim()
        if (!providerID) return

        const baseURL = (await Dialog.PromptAsync({
          title: "Add provider — Base URL",
          body: "API endpoint shared by all projects.",
          placeholder: "https://api.example.com/v1",
          confirmLabel: "Next",
        }))?.trim()
        if (!baseURL) return

        const nameRaw = await Dialog.PromptAsync({
          title: "Add provider — Display name",
          body: "Optional. Leave empty to use the ID.",
          placeholder: "My Proxy",
          confirmLabel: "Next",
        })
        if (nameRaw === null) return

        const apiKeyRaw = await Dialog.PromptAsync({
          title: "Add provider — API key",
          body: "Optional. Stored with OpenCode credentials; leave empty if not needed.",
          placeholder: "sk-...",
          confirmLabel: "Next",
          secret: true,
        })
        if (apiKeyRaw === null) return

        const apiStyle = await Dialog.SelectAsync({
          title: "Add provider — API style",
          options: [
            { value: "openai", label: "OpenAI-compatible", description: "GET /models with Bearer auth (default)" },
            { value: "anthropic", label: "Anthropic Messages", description: "x-api-key and anthropic-version headers" },
          ],
        })
        if (!apiStyle) return

        if (!begin("add-provider")) return
        const input: Record<string, unknown> = {
          providerID,
          baseURL,
          apiStyle: apiStyle === "anthropic" ? "anthropic" : "openai",
        }
        if (nameRaw.trim()) input.name = nameRaw.trim()
        if (apiKeyRaw.trim()) input.apiKey = apiKeyRaw.trim()
        const res = await callRpc<ActionResult>("addProvider", input)
        if (res?.ok) {
          Toast.Success("Provider added", res.message ?? `Provider '${providerID}' added.`)
          selectProvider(providerID)
          await loadStatus()
        } else {
          Toast.Error("Provider not added", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Provider not added", errorText(cause))
      } finally {
        end("add-provider")
      }
    })
  }

  function addModelsFlow(provider: ProviderStatus): void {
    const key = `add-model:${provider.id}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const raw = await Dialog.PromptAsync({
          title: `Add model IDs — ${provider.id}`,
          body: "Comma or space separated model IDs. Saved to your global OpenCode config.",
          placeholder: "model-a, model-b",
          confirmLabel: "Next",
        })
        if (!raw || !raw.trim()) return
        const modelIDs = raw
          .split(/[\s,]+/)
          .map((value) => value.trim())
          .filter((value) => value.length > 0)
        if (modelIDs.length === 0) return

        const type = await Dialog.SelectAsync({
          title: "Model type",
          options: MODEL_TYPES.map((value) => ({
            value,
            label: value,
            description: value === "chat" ? "Chat model (default)" : `OpenCode ${value} model`,
          })),
        })
        if (!type) return

        const inputRaw = await Dialog.PromptAsync({
          title: "Max input tokens (required)",
          body: "Maximum input tokens for these models. Default: 128000 (leave empty for the default).",
          placeholder: "128000",
          confirmLabel: "Next",
        })
        if (inputRaw === null) return
        const parsedInput = inputRaw.trim() === "" ? 128000 : parseContextInput(inputRaw)
        if (parsedInput === null || (parsedInput !== 0 && parsedInput < 1)) {
          Toast.Error("Models not added", "Invalid max input tokens. Enter a whole number (e.g. 128000 or 128k).")
          return
        }
        const maxInput = parsedInput === 0 ? 128000 : parsedInput

        const outputRaw = await Dialog.PromptAsync({
          title: "Max output tokens (required)",
          body: "Maximum output tokens for these models. Default: 4096 (leave empty for the default).",
          placeholder: "4096",
          confirmLabel: "Next",
        })
        if (outputRaw === null) return
        const parsedOutput = outputRaw.trim() === "" ? 4096 : parseContextInput(outputRaw)
        if (parsedOutput === null || (parsedOutput !== 0 && parsedOutput < 1)) {
          Toast.Error("Models not added", "Invalid max output tokens. Enter a whole number (e.g. 8192 or 8k).")
          return
        }
        const maxOutput = parsedOutput === 0 ? 4096 : parsedOutput
        const limit = { input: maxInput, output: maxOutput }

        if (!begin(key)) return
        const res = await callRpc<ActionResult & { readonly added?: readonly string[] }>("addModel", {
          providerID: provider.id,
          modelIDs,
          type,
          limit,
        })
        if (res?.ok) {
          Toast.Success("Models added", res.message ?? `Added ${modelIDs.length} model(s).`)
          await loadStatus()
          await askAddedModelThinking(provider.id, res.added ?? [])
        } else {
          Toast.Error("Models not added", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Models not added", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  async function askAddedModelThinking(providerID: string, added: readonly string[]): Promise<void> {
    if (added.length === 0) return
    const provider = providers.find((entry) => entry.id === providerID)
    if (!provider) return
    for (const modelID of added) {
      const detail = (provider.modelDetails ?? []).find((entry) => entry.id === modelID)
      const support = detail?.thinking
      if (!detail || !support) continue
      const options: DialogSelectOption[] = []
      const allEfforts = support.efforts ?? []
      const efforts = allEfforts.filter((effort) => effort !== "none")
      if (support.toggle || allEfforts.includes("none") || efforts.length === 0) {
        options.push({ value: "off", label: "Default thinking: off (none, default)", description: "New chats turn thinking off" })
      }
      for (const effort of efforts) {
        options.push({ value: `on:${effort}`, label: `Default thinking: ${effort}`, description: `New chats use reasoning effort ${effort}` })
      }
      if (efforts.length === 0 && support.toggle) {
        options.push({ value: "on", label: "Default thinking: on", description: "New chats turn thinking on" })
      }
      options.push({ value: "", label: "Use model default (leave unset)", description: "Keep the model's normal thinking behavior" })
      if (options.length <= 1) continue
      const pick = await Dialog.SelectAsync({
        title: `Default thinking - ${providerID}/${modelID}`,
        body: "Choose the default thinking level for new chats. 'off' is the default for custom models.",
        options,
      })
      if (pick === null || pick === undefined || pick === "") continue
      const input: Record<string, unknown> = { providerID, modelID, enabled: pick !== "off" }
      if (pick.startsWith("on:")) input.effort = pick.slice(3)
      try {
        const res = await callRpc<ActionResult>("setModelThinking", input)
        if (res?.ok) {
          const preference = {
            enabled: pick !== "off",
            ...(pick.startsWith("on:") ? { effort: pick.slice(3) } : {}),
          }
          patchModel(providerID, modelID, (entry) => ({ ...entry, preference }))
          Toast.Success("Default thinking saved", res.message ?? "")
        } else {
          Toast.Error("Default thinking not saved", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Default thinking not saved", errorText(cause))
      }
    }
  }

  function toggleAutoRefresh(provider: ProviderStatus, enabled: boolean): void {
    const key = `auto:${provider.id}`
    if (busyKeys.has(key)) return
    const current = providers.find((entry) => entry.id === provider.id) ?? provider
    const previous = current.autoRefresh === true
    if (previous === enabled) return
    // Flip the switch immediately and skip a full status reload: the setting only changes this
    // provider's auto-refresh flag, and a config save hot-reloads the plugin in the background.
    providers = providers.map((entry) => (entry.id === provider.id ? { ...entry, autoRefresh: enabled || undefined } : entry))
    cacheProviders()
    busyKeys.add(key)
    touch()
    task.spawn(async () => {
      try {
        const res = await callSettingsRpc<ActionResult & { readonly enabled?: boolean; readonly persisted?: boolean }>("setAutoRefresh", {
          providerID: provider.id,
          enabled,
        })
        if (res?.ok) {
          const actual = res.enabled === undefined ? enabled : res.enabled
          if (actual !== enabled) {
            patchProvider(provider.id, (entry) => ({ ...entry, autoRefresh: actual || undefined }))
          }
          Toast.Success("Auto refresh updated", res.message ?? "")
        } else {
          patchProvider(provider.id, (entry) => ({ ...entry, autoRefresh: previous || undefined }))
          Toast.Error("Auto refresh not saved", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        // Re-read the backend state when possible: a config-save hot reload can interrupt the
        // response after the option was already written.
        try {
          const data = await callRpc<StatusResult>("status", { wait: false })
          const latest = (Array.isArray(data?.providers) ? data.providers : []).find((entry) => entry.id === provider.id)
          if (latest && latest.autoRefresh === enabled) {
            patchProvider(provider.id, (entry) => ({ ...entry, autoRefresh: latest.autoRefresh }))
            Toast.Success("Auto refresh updated", `Auto refresh ${enabled ? "enabled" : "disabled"} for '${provider.id}'.`)
          } else {
            patchProvider(provider.id, (entry) => ({ ...entry, autoRefresh: previous || undefined }))
            Toast.Error("Auto refresh not saved", errorText(cause))
          }
        } catch {
          patchProvider(provider.id, (entry) => ({ ...entry, autoRefresh: previous || undefined }))
          Toast.Error("Auto refresh not saved", errorText(cause))
        }
      } finally {
        if (busyKeys.delete(key)) touch()
      }
    })
  }

  function thinkingText(model: ModelDetail): string {
    const preference = model.preference
    if (!preference) return "unset"
    if (!preference.enabled) return "off"
    return preference.effort ?? "on"
  }

  function pickThinking(provider: ProviderStatus, model: ModelDetail): void {
    const key = `thinking:${provider.id}:${model.id}`
    if (isBusy(key)) return
    const support = model.thinking
    if (!support) {
      Toast.Info("Default thinking", `Model '${model.id}' has no thinking levels.`)
      return
    }
    task.spawn(async () => {
      try {
        const options: DialogSelectOption[] = []
        const allEfforts = support.efforts ?? []
        const efforts = allEfforts.filter((effort) => effort !== "none")
        for (const effort of efforts) {
          options.push({
            value: `on:${effort}`,
            label: `Default think: ${effort}`,
            description: `New chats use reasoning effort ${effort}`,
          })
        }
        if (efforts.length === 0 && support.toggle) {
          options.push({ value: "on", label: "Default think: on", description: "New chats turn thinking on" })
        }
        if (support.toggle || allEfforts.includes("none")) {
          options.push({ value: "off", label: "Default think: off", description: "New chats turn thinking off" })
        }
        if (options.length === 0) return

        let current: string | undefined
        if (model.preference) {
          if (!model.preference.enabled || model.preference.effort === "none") current = "off"
          else if (model.preference.effort) current = `on:${model.preference.effort}`
          else current = "on"
        }
        const pick = await Dialog.SelectAsync({
          title: `Default thinking - ${provider.id}/${model.id}`,
          body: "Choose the default thinking level for new chats. You can still switch levels per chat in OpenCode's model picker.",
          options,
          ...(current && options.some((option) => option.value === current) ? { value: current } : {}),
        })
        if (!pick) return

        const input: Record<string, unknown> = { providerID: provider.id, modelID: model.id, enabled: pick !== "off" }
        if (pick.startsWith("on:")) input.effort = pick.slice(3)
        if (!begin(key)) return
        const res = await callSettingsRpc<ActionResult & { readonly enabled?: boolean; readonly effort?: string }>("setModelThinking", input)
        if (res?.ok) {
          const preference = {
            enabled: res.enabled === undefined ? pick !== "off" : res.enabled,
            ...(res.effort !== undefined ? { effort: res.effort } : pick.startsWith("on:") ? { effort: pick.slice(3) } : {}),
          }
          patchModel(provider.id, model.id, (entry) => ({ ...entry, preference }))
          Toast.Success("Default thinking saved", res.message ?? "")
        } else {
          Toast.Error("Default thinking not saved", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Default thinking not saved", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  async function editLimitField(provider: ProviderStatus, model: ModelDetail, field: "context" | "input" | "output"): Promise<void> {
    const current = field === "context" ? model.context : field === "input" ? model.inputLimit : model.output
    const label = field === "context" ? "Max context" : field === "input" ? "Max input" : "Max output"
    const raw = await Dialog.PromptAsync({
      title: `${label} — ${provider.id}/${model.id}`,
      body: "Enter a token limit. Enter 0 for the default.",
      ...(current !== undefined ? { initial: String(current) } : {}),
      placeholder: "default",
      confirmLabel: "Save",
    })
    if (raw === null) return
    const trimmed = raw.trim()
    const value = trimmed === "" ? 0 : Number(trimmed)
    if (!Number.isInteger(value) || value < 0) {
      Toast.Error("Setting not saved", "Enter a whole number (0 for default).")
      return
    }
    const key = `limit:${provider.id}:${model.id}`
    if (!begin(key)) return
    try {
      const res = await callSettingsRpc<
        ActionResult & { readonly limit?: { readonly context?: number; readonly input?: number; readonly output?: number } }
      >("setModelLimit", {
        providerID: provider.id,
        modelID: model.id,
        [field]: value,
      })
      if (res?.ok) {
        const modelField = field === "input" ? "inputLimit" : field
        if (value > 0) {
          patchModel(provider.id, model.id, (entry) => ({ ...entry, [modelField]: value }))
        } else if (res.limit?.[field] !== undefined) {
          patchModel(provider.id, model.id, (entry) => ({ ...entry, [modelField]: res.limit?.[field] }))
        } else {
          // Reset to the model's default: reload effective limits without leaving the provider.
          await loadStatus()
        }
        Toast.Success("Model settings saved", res.message ?? "")
      } else {
        Toast.Error("Setting not saved", res?.message ?? "Request failed.")
      }
    } catch (cause) {
      Toast.Error("Setting not saved", errorText(cause))
    } finally {
      end(key)
    }
  }

  function openModelSettings(provider: ProviderStatus, model: ModelDetail): void {
    task.spawn(async () => {
      try {
        const options: DialogSelectOption[] = [
          {
            value: "thinking",
            label: `Default think: ${thinkingText(model)}`,
            description: model.thinking ? "Default thinking level for new chats" : "This model has no thinking levels",
          },
          {
            value: "context",
            label: `Max context: ${model.context ?? "default"}`,
            description: "Change context window",
          },
          {
            value: "input",
            label: `Max input: ${model.inputLimit ?? "default"}`,
            description: "Change max input tokens",
          },
          {
            value: "output",
            label: `Max output: ${model.output ?? "default"}`,
            description: "Change max output tokens",
          },
        ]
        const field = await Dialog.SelectAsync({
          title: `Model settings — ${provider.id}/${model.id}`,
          body: "Choose a setting to change.",
          options,
        })
        if (!field) return
        if (field === "thinking") {
          pickThinking(provider, model)
          return
        }
        if (field === "context" || field === "input" || field === "output") {
          await editLimitField(provider, model, field)
        }
      } catch (cause) {
        Toast.Error("Setting not saved", errorText(cause))
      }
    })
  }

  function addAccountFlow(provider: ProviderStatus): void {
    const key = `add-account:${provider.id}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const accountLabel = (await Dialog.PromptAsync({
          title: `Add account — ${provider.id}`,
          body: "Enter a name for this account.",
          placeholder: "Personal",
          confirmLabel: "Next",
        }))?.trim()
        if (!accountLabel) return

        const apiKeyRaw = await Dialog.PromptAsync({
          title: `Add account — API key (${accountLabel})`,
          body: "The key is stored in OpenCode credentials.",
          placeholder: "sk-...",
          confirmLabel: "Add account",
          secret: true,
        })
        if (!apiKeyRaw || !apiKeyRaw.trim()) return

        if (!begin(key)) return
        const res = await callRpc<ActionResult>("addAccount", {
          providerID: provider.id,
          label: accountLabel,
          apiKey: apiKeyRaw.trim(),
        })
        if (res?.ok) Toast.Success("Account added", res.message ?? `Account '${accountLabel}' added.`)
        else Toast.Error("Account not added", res?.message ?? "Request failed.")
        await loadStatus()
      } catch (cause) {
        Toast.Error("Account not added", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function switchAccount(provider: ProviderStatus, account: ProviderAccount): void {
    const key = `switch-account:${provider.id}:${account.id}`
    if (account.active || !begin(key)) return
    task.spawn(async () => {
      try {
        const res = await callRpc<ActionResult>("switchAccount", { providerID: provider.id, accountID: account.id })
        if (res?.ok) Toast.Success("Account selected", res.message ?? `Switched to '${account.label}'.`)
        else Toast.Error("Account not selected", res?.message ?? "Request failed.")
        await loadStatus()
      } catch (cause) {
        Toast.Error("Account not selected", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function removeAccountFlow(provider: ProviderStatus, account: ProviderAccount): void {
    const key = `remove-account:${provider.id}:${account.id}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const confirmed = await Dialog.ConfirmAsync({
          title: `Remove account — ${account.label}`,
          body: `Remove account '${account.label}' from '${provider.id}'?`,
          confirmLabel: "Remove account",
          destructive: true,
        })
        if (!confirmed) return
        if (!begin(key)) return
        const res = await callRpc<ActionResult>("removeAccount", { providerID: provider.id, accountID: account.id })
        if (res?.ok) Toast.Success("Account removed", res.message ?? `Account '${account.label}' removed.`)
        else Toast.Error("Account not removed", res?.message ?? "Request failed.")
        await loadStatus()
      } catch (cause) {
        Toast.Error("Account not removed", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function removeProviderFlow(provider: ProviderStatus): void {
    const key = `remove-provider:${provider.id}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const confirmed = await Dialog.ConfirmAsync({
          title: `Delete provider — ${provider.id}`,
          body: `Delete provider '${provider.id}' from your global OpenCode config?`,
          confirmLabel: "Delete provider",
          destructive: true,
        })
        if (!confirmed) return
        if (!begin(key)) return
        const res = await callRpc<ActionResult>("removeProvider", { providerID: provider.id })
        if (res?.ok) {
          Toast.Success("Provider deleted", res.message ?? `Provider '${provider.id}' deleted.`)
          selectProvider(null)
        } else {
          Toast.Error("Provider not deleted", res?.message ?? "Request failed.")
        }
        await loadStatus()
      } catch (cause) {
        Toast.Error("Provider not deleted", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function ensureSessionContext(sessionId: string): void {
    if (!sessionId || sessionContexts.has(sessionId) || sessionContextLoading.has(sessionId)) return
    sessionContextLoading.add(sessionId)
    sessionContexts.set(sessionId, { loading: true })
    task.spawn(async () => {
      try {
        const info = await callRpc<SessionContextInfo>("getSessionContext", { sessionID: sessionId })
        sessionContexts.set(sessionId, {
          loading: false,
          ...(info.context !== undefined ? { context: info.context } : {}),
          ...(info.defaultContext !== undefined ? { defaultContext: info.defaultContext } : {}),
          ...(info.autoCompactAt !== undefined ? { autoCompactAt: info.autoCompactAt } : {}),
          ...(info.usedTokens !== undefined ? { usedTokens: info.usedTokens } : {}),
          ...(info.modelID !== undefined ? { modelID: info.modelID } : {}),
        })
      } catch {
        sessionContexts.set(sessionId, { loading: false })
      } finally {
        sessionContextLoading.delete(sessionId)
        touch()
      }
    })
  }

  function changeSessionContext(sessionId: string, fixedValue?: string): void {
    const key = `session-context:${sessionId}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        let raw = fixedValue
        if (raw === undefined) {
          const state = sessionContexts.get(sessionId)
          const answer = await Dialog.PromptAsync({
            title: "Session context limit",
            body: "Max context tokens for this session. Enter 0 or leave empty to use the model default. OpenCode auto-compacts near the limit.",
            ...(state?.context !== undefined ? { initial: String(state.context) } : {}),
            placeholder: "e.g. 200000, 600k, 1.2m (0 = default)",
            confirmLabel: "Save",
          })
          if (answer === null) return
          raw = answer
        }
        const context = parseContextInput(raw)
        if (context === null) {
          Toast.Error("Setting not saved", "Enter a token count (e.g. 200000 or 600k), or 0 for the model default.")
          return
        }
        if (!begin(key)) return
        const res = await callRpc<ActionResult>("setSessionContext", { sessionID: sessionId, context })
        if (res?.ok) {
          Toast.Success("Session context updated", res.message ?? "")
          sessionContexts.delete(sessionId)
          ensureSessionContext(sessionId)
          await loadStatus()
        } else {
          Toast.Error("Session context not changed", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Session context not changed", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function changeSessionAutoCompact(sessionId: string, fixedValue?: string): void {
    const key = `session-auto-compact:${sessionId}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        let raw = fixedValue
        if (raw === undefined) {
          const state = sessionContexts.get(sessionId)
          const answer = await Dialog.PromptAsync({
            title: "Session auto-compact threshold",
            body: "When this session reaches this many tokens, automatically queue a compaction without interrupting the AI. Enter 0 or leave empty to turn it off.",
            ...(state?.autoCompactAt !== undefined ? { initial: String(state.autoCompactAt) } : {}),
            placeholder: "e.g. 100000, 100k (0 = off)",
            confirmLabel: "Save",
          })
          if (answer === null) return
          raw = answer
        }
        const tokens = parseContextInput(raw ?? "")
        if (tokens === null) {
          Toast.Error("Setting not saved", "Enter a token count (e.g. 100000 or 100k), or 0 to turn it off.")
          return
        }
        if (!begin(key)) return
        const res = await callRpc<ActionResult & { readonly autoCompactAt?: number }>("setSessionAutoCompact", {
          sessionID: sessionId,
          tokens,
        })
        if (res?.ok) {
          const state = sessionContexts.get(sessionId)
          sessionContexts.set(sessionId, {
            loading: state?.loading === true,
            ...(state?.context !== undefined ? { context: state.context } : {}),
            ...(state?.defaultContext !== undefined ? { defaultContext: state.defaultContext } : {}),
            ...(state?.usedTokens !== undefined ? { usedTokens: state.usedTokens } : {}),
            ...(state?.modelID !== undefined ? { modelID: state.modelID } : {}),
            ...(res.autoCompactAt !== undefined ? { autoCompactAt: res.autoCompactAt } : {}),
          })
          Toast.Success("Auto-compact updated", res.message ?? "")
          touch()
        } else {
          Toast.Error("Auto-compact not changed", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Auto-compact not changed", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function changeRequestTimeout(): void {
    const key = "request-timeout"
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const answer = await Dialog.PromptAsync({
          title: "Provider request timeout (seconds)",
          body: "Whole-request timeout for managed providers (OpenCode settings.timeout). Default: 180 seconds. Providers with their own settings.timeout keep it.",
          initial: String(requestTimeoutSeconds),
          placeholder: "180",
          confirmLabel: "Save",
        })
        if (answer === null) return
        const trimmed = answer.trim()
        const seconds = trimmed === "" ? 180 : Number(trimmed)
        if (!Number.isInteger(seconds) || seconds < 5 || seconds > 86400) {
          Toast.Error("Setting not saved", "Enter a whole number of seconds between 5 and 86400.")
          return
        }
        if (!begin(key)) return
        const res = await callSettingsRpc<
          ActionResult & { readonly requestTimeoutSeconds?: number; readonly persisted?: boolean }
        >("setRequestTimeout", { seconds })
        if (res?.ok) {
          requestTimeoutSeconds = res.requestTimeoutSeconds ?? seconds
          cacheProviders()
          Toast.Success("Request timeout saved", res.message ?? "")
          touch()
        } else {
          Toast.Error("Setting not saved", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Setting not saved", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function accountRow(view: View, provider: ProviderStatus, account: ProviderAccount): UiNode {
    const active = account.active
    const isEnv = account.method === "env"
    const switching = isBusy(`switch-account:${provider.id}:${account.id}`)
    const removing = isBusy(`remove-account:${provider.id}:${account.id}`)
    return ui.frame(
      {
        key: `account-${provider.id}-${account.id}`,
        direction: "row",
        w: "full",
        align: "center",
        gap: 8,
        px: 10,
        py: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 6,
      },
      [
        ui.col({ grow: 1, gap: 2 }, [
          ui.row({ align: "center", gap: 6, wrap: true }, [
            ui.text(account.label, { size: 12, weight: "semibold", color: "text-strong" }),
            ...(active ? [ui.badge({ text: "active", variant: "accent" })] : []),
          ]),
          ui.text(isEnv ? "Environment variable" : account.method === "key" ? "API key" : account.method, {
            size: 11,
            color: "text-weak",
          }),
        ]),
        ...(!active && !isEnv
          ? [
              ui.button({
                text: switching ? "Switching..." : "Use",
                size: "small",
                variant: "outline",
                disabled: switching,
                onPress: view.Handler(() => switchAccount(provider, account)),
              }),
            ]
          : []),
        ...(!isEnv
          ? [
              ui.button({
                text: removing ? "Deleting..." : "Delete",
                size: "small",
                variant: "ghost",
                disabled: removing,
                onPress: view.Handler(() => removeAccountFlow(provider, account)),
              }),
            ]
          : []),
      ],
    )
  }

  function providerList(view: View): UiNode[] {
    return providers.map((provider) => {
      const open = view.Handler(() => {
        selectProvider(provider.id)
        touch()
      })
      const badges: UiNode[] = []
      if (provider.pending) badges.push(ui.badge({ text: "pending", variant: "warning" }))
      if (provider.autoRefresh) badges.push(ui.badge({ text: "auto refresh 5h", variant: "accent" }))
      if (provider.lastError) badges.push(ui.badge({ text: "error", variant: "danger" }))
      const activeAccount = (provider.accounts ?? []).find((account) => account.active)
      const refreshing = isBusy(`refresh:${provider.id}`)
      return ui.frame(
        {
          key: `provider-${provider.id}`,
          direction: "row",
          w: "full",
          align: "center",
          gap: 10,
          px: 12,
          py: 10,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          radius: 8,
          onPress: open,
        },
        [
          ui.col({ grow: 1, gap: 2 }, [
            ui.row({ align: "center", gap: 6, wrap: true }, [
              ui.text(provider.id, { size: 13, weight: "semibold", color: "text-strong" }),
              ...badges,
            ]),
            ui.text(provider.baseURL, { size: 11, mono: true, color: "text-weak", truncate: true }),
            ...(activeAccount
              ? [ui.text(`Account: ${activeAccount.label}`, { size: 11, color: "text-weak", truncate: true })]
              : []),
            ...(provider.lastError
              ? [ui.text(provider.lastError, { size: 11, color: "status-danger", wrap: true })]
              : []),
          ]),
          ui.text(`${provider.models} model${provider.models === 1 ? "" : "s"}`, { size: 11, color: "text-weak" }),
          ui.iconButton({
            key: `refresh-${provider.id}`,
            icon: "refresh",
            label: `Refresh ${provider.id}`,
            help: refreshing ? "Refreshing models..." : "Refresh models",
            variant: "ghost",
            size: "small",
            disabled: refreshing,
            onPress: view.Handler(() => startRefresh(provider.id)),
          }),
          ui.button({ text: "Open", size: "small", variant: "outline", onPress: open }),
        ],
      )
    })
  }

  function modelRow(view: View, provider: ProviderStatus, model: ModelDetail): UiNode {
    const meta: string[] = []
    if (model.context !== undefined) meta.push(`max context ${model.context}`)
    if (model.inputLimit !== undefined) meta.push(`max input ${model.inputLimit}`)
    if (model.output !== undefined) meta.push(`max output ${model.output}`)
    if (model.input && model.input.length > 0) meta.push(`modalities ${model.input.join(", ")}`)
    meta.push(model.tools ? "tools" : "no tools")
    if (model.reasoning) meta.push("reasoning")
    const type = model.type ?? "chat"
    const badges: UiNode[] = []
    if (model.source === "custom") badges.push(ui.badge({ text: "custom", variant: "neutral" }))
    if (type !== "chat") badges.push(ui.badge({ text: type, variant: "neutral" }))
    if (model.thinking) {
      badges.push(ui.badge({ text: `default think: ${thinkingText(model)}`, variant: "accent" }))
    }
    return ui.frame(
      {
        key: `model-${model.id}`,
        direction: "row",
        w: "full",
        align: "center",
        gap: 10,
        px: 10,
        py: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 6,
      },
      [
        ui.col({ grow: 1, gap: 2 }, [
          ui.row({ align: "center", gap: 6, wrap: true }, [
            ui.text(model.id, { size: 12, mono: true, color: "text-strong", wrap: true }),
            ...badges,
          ]),
          ...(model.name && model.name !== model.id
            ? [ui.text(model.name, { size: 11, color: "text-weak", wrap: true })]
            : []),
          ui.text(meta.join(" · "), { size: 11, color: "text-weak", wrap: true }),
        ]),
        ui.button({
          text: "Settings",
          size: "small",
          variant: "outline",
          disabled: isBusy(`thinking:${provider.id}:${model.id}`) || isBusy(`limit:${provider.id}:${model.id}`),
          onPress: view.Handler(() => openModelSettings(provider, model)),
        }),
      ],
    )
  }

  function detailView(view: View, provider: ProviderStatus): UiNode {
    const back = view.Handler(() => {
      selectProvider(null)
      touch()
    })
    const models = Array.isArray(provider.modelDetails) ? provider.modelDetails : []
    const badges: UiNode[] = []
    if (provider.pending) badges.push(ui.badge({ text: "pending", variant: "warning" }))
    if (provider.autoRefresh) badges.push(ui.badge({ text: "auto refresh 5h", variant: "accent" }))
    if (provider.lastError) badges.push(ui.badge({ text: "error", variant: "danger" }))
    const refreshing = isBusy(`refresh:${provider.id}`)
    const addingModel = isBusy(`add-model:${provider.id}`)
    const togglingAuto = isBusy(`auto:${provider.id}`)
    const addingAccount = isBusy(`add-account:${provider.id}`)
    const refreshLabel = refreshing ? "Refreshing..." : "Refresh models"
    const accounts = Array.isArray(provider.accounts) ? provider.accounts : []
    const deleting = isBusy(`remove-provider:${provider.id}`)
    return ui.col({ w: "full", gap: 10 }, [
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.button({ text: "Back", size: "small", variant: "ghost", icon: "arrow-left", onPress: back }),
        ui.text(provider.id, { size: 17, weight: "semibold", color: "text-strong" }),
        ...badges,
      ]),
      ui.text(provider.baseURL, { size: 12, mono: true, color: "text-weak", wrap: true }),
      ...(provider.lastError
        ? [
            ui.frame(
              { w: "full", px: 10, py: 8, fill: "status-danger-bg", border: "status-danger", borderWidth: 1, radius: 6 },
              [ui.text(provider.lastError, { size: 12, color: "status-danger", wrap: true })],
            ),
          ]
        : []),
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.button({
          text: refreshLabel,
          size: "small",
          variant: "outline",
          icon: "refresh",
          disabled: refreshing,
          onPress: view.Handler(() => startRefresh(provider.id)),
        }),
        ui.button({
          text: addingModel ? "Adding..." : "Add model IDs",
          size: "small",
          variant: "outline",
          icon: "plus",
          disabled: addingModel,
          onPress: view.Handler(() => addModelsFlow(provider)),
        }),
        ui.row({ align: "center", gap: 6 }, [
          ui.text("Auto refresh (5h)", { size: 12, color: "text-base" }),
          ui.switch({
            checked: provider.autoRefresh === true,
            disabled: togglingAuto,
            onChange: view.Handler((event) =>
              toggleAutoRefresh(
                provider,
                event.checked === undefined ? !(provider.autoRefresh === true) : event.checked,
              ),
            ),
          }),
        ]),
      ]),
      ui.divider(),
      ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
        ui.text("Accounts", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.button({
          text: addingAccount ? "Adding..." : "Add account",
          size: "small",
          variant: "outline",
          icon: "plus",
          disabled: addingAccount,
          onPress: view.Handler(() => addAccountFlow(provider)),
        }),
      ]),
      ...(accounts.length === 0
        ? [ui.text("No accounts yet.", { size: 12, color: "text-weak", wrap: true })]
        : [ui.col({ w: "full", gap: 6 }, accounts.map((account) => accountRow(view, provider, account)))]),
      ui.divider(),
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(`${provider.models} model${provider.models === 1 ? "" : "s"}`, {
          size: 12,
          weight: "semibold",
          color: "text-strong",
        }),
        ...(provider.refreshedAt
          ? [
              ui.text(`Updated ${new Date(provider.refreshedAt).toLocaleString()}`, {
                size: 11,
                color: "text-weak",
              }),
            ]
          : []),
      ]),
      ...(models.length === 0
        ? [ui.text("No models discovered yet. Refresh models or add model IDs.", { size: 12, color: "text-weak", wrap: true })]
        : [ui.col({ w: "full", gap: 6 }, models.map((model) => modelRow(view, provider, model)))]),
      ui.divider(),
      ui.row({ w: "full", align: "center", justify: "end", gap: 8, wrap: true }, [
        ui.button({
          text: deleting ? "Deleting..." : "Delete provider",
          size: "small",
          variant: "danger",
          icon: "trash",
          disabled: deleting,
          onPress: view.Handler(() => removeProviderFlow(provider)),
        }),
      ]),
    ])
  }

  function sessionContextCard(view: View, sessionId: string): UiNode {
    const state = sessionContexts.get(sessionId)
    const key = `session-context:${sessionId}`
    const saving = isBusy(key)
    const current =
      state?.loading === true
        ? "Loading..."
        : state?.context !== undefined
          ? `${formatTokenCount(state.context)} tokens (custom)`
          : state?.defaultContext !== undefined
            ? `${formatTokenCount(state.defaultContext)} tokens (model default)`
            : "Model default"
    const compactAt =
      state?.autoCompactAt !== undefined
        ? `Auto-compact: queues at ${formatTokenCount(state.autoCompactAt)} tokens (does not interrupt the AI).`
        : "Auto-compact: off (model default window compaction still applies)."
    const used =
      state?.usedTokens !== undefined
        ? `Used: ${formatTokenCount(state.usedTokens)} tokens. ${state?.context !== undefined ? `Auto-compacts near ${formatTokenCount(Math.max(0, state.context - Math.max(Math.floor(state.context * 0.15), state.context >= 32000 ? 16000 : 0)))} tokens.` : ""}`
        : state?.context !== undefined
          ? `Auto-compacts near ${formatTokenCount(Math.max(0, state.context - Math.max(Math.floor(state.context * 0.15), state.context >= 32000 ? 16000 : 0)))} tokens.`
          : "OpenCode auto-compacts near the model's context limit."
    const savingAuto = isBusy(`session-auto-compact:${sessionId}`)
    return ui.frame(
      {
        key: `session-context-${sessionId}`,
        direction: "row",
        w: "full",
        align: "center",
        gap: 10,
        px: 12,
        py: 10,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
      },
      [
        ui.col({ grow: 1, gap: 2 }, [
          ui.text("Session context", { size: 12, weight: "semibold", color: "text-strong" }),
          ui.text(`Current: ${current}`, { size: 11, color: "text-weak", wrap: true }),
          ui.text(used, { size: 11, color: "text-weaker", wrap: true }),
          ui.text(compactAt, { size: 11, color: "text-weaker", wrap: true }),
        ]),
        ui.row({ align: "center", gap: 6, wrap: true }, [
          ui.button({
            text: saving ? "Saving..." : state?.context !== undefined ? "Change limit" : "Set limit",
            size: "small",
            variant: "outline",
            disabled: saving || state?.loading === true,
            onPress: view.Handler(() => changeSessionContext(sessionId)),
          }),
          ...(state?.context !== undefined
            ? [
                ui.button({
                  text: "Reset",
                  size: "small",
                  variant: "ghost",
                  disabled: saving,
                  onPress: view.Handler(() => changeSessionContext(sessionId, "0")),
                }),
              ]
            : []),
          ui.button({
            text: savingAuto ? "Saving..." : state?.autoCompactAt !== undefined ? "Change auto-compact" : "Set auto-compact",
            size: "small",
            variant: "outline",
            disabled: savingAuto || state?.loading === true,
            onPress: view.Handler(() => changeSessionAutoCompact(sessionId)),
          }),
          ...(state?.autoCompactAt !== undefined
            ? [
                ui.button({
                  text: "Off",
                  size: "small",
                  variant: "ghost",
                  disabled: savingAuto,
                  onPress: view.Handler(() => changeSessionAutoCompact(sessionId, "0")),
                }),
              ]
            : []),
        ]),
      ],
    )
  }

  function requestTimeoutCard(view: View): UiNode {
    const saving = isBusy("request-timeout")
    return ui.frame(
      {
        key: "request-timeout-card",
        direction: "row",
        w: "full",
        align: "center",
        gap: 10,
        px: 12,
        py: 10,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
      },
      [
        ui.col({ grow: 1, gap: 2 }, [
          ui.text("Provider request timeout", { size: 12, weight: "semibold", color: "text-strong" }),
          ui.text(`Whole-request timeout for managed providers: ${requestTimeoutSeconds}s (OpenCode settings.timeout). Providers with their own settings.timeout keep it.`, {
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
        ]),
        ui.button({
          text: saving ? "Saving..." : `Change (${requestTimeoutSeconds}s)`,
          size: "small",
          variant: "outline",
          disabled: saving,
          onPress: view.Handler(() => changeRequestTimeout()),
        }),
      ],
    )
  }

  function buildPanel(view: View, sessionId?: string): UiNode {
    const header = ui.col({ w: "full", gap: 4 }, [
      ui.text("opencode_fc_additionals", { size: 11, color: "text-weak" }),
      ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
        ui.text("Providers+", { size: 20, weight: "semibold", color: "text-strong" }),
        ui.row({ align: "center", gap: 6, wrap: true }, [
          ui.button({
            text: "Add provider",
            size: "small",
            variant: "primary",
            icon: "plus",
            disabled: isBusy("add-provider"),
            onPress: view.Handler(() => addProviderFlow()),
          }),
          ui.button({
            text: isBusy("refresh-all") ? "Refreshing..." : "Refresh all",
            size: "small",
            variant: "outline",
            icon: "refresh",
            disabled: isBusy("refresh-all"),
            onPress: view.Handler(() => startRefresh()),
          }),
        ]),
      ]),
    ])

    const body: UiNode[] = []
    if (error) {
      body.push(
        ui.frame(
          { w: "full", px: 10, py: 8, fill: "status-danger-bg", border: "status-danger", borderWidth: 1, radius: 6 },
          [ui.text(error, { size: 12, color: "status-danger", wrap: true })],
        ),
      )
    }

    const sessionCard = sessionId ? [sessionContextCard(view, sessionId)] : []
    const timeoutCard = !sessionId ? [requestTimeoutCard(view)] : []
    const current = selected ? providers.find((provider) => provider.id === selected) : undefined
    if (loading) {
      body.push(ui.text("Loading providers...", { size: 12, color: "text-weak" }))
    } else if (current) {
      body.push(detailView(view, current))
    } else if (providers.length === 0) {
      body.push(
        ui.col({ w: "full", gap: 6, pad: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 }, [
          ui.text("No dynamic providers configured.", { size: 13, weight: "semibold", color: "text-strong" }),
          ui.text(
            "Add a provider, or set providers.<id>.settings.baseURL in your global opencode.json(c). Providers are shared by all projects.",
            { size: 12, color: "text-weak", wrap: true },
          ),
        ]),
      )
    } else {
      body.push(ui.col({ w: "full", gap: 8 }, providerList(view)))
    }

    body.push(
      ui.text("Providers and models are saved to your global OpenCode config. TUI command: /providers", {
        size: 11,
        color: "text-weaker",
        wrap: true,
      }),
    )

    // `grow: 1` + `minH: 0` lets this column take the panel's bounded height so `scrollY`
    // actually scrolls the provider/model list instead of expanding to content height.
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 10, pad: 14, fill: "bg-base", scrollY: true }, [
      header,
      ...sessionCard,
      ...timeoutCard,
      ui.divider(),
      ...body,
    ])
  }

  const render = (view: View, sessionId?: string) => {
    if (sessionId) ensureSessionContext(sessionId)
    const contextState = sessionId ? sessionContexts.get(sessionId) : undefined
    return view.Memo(
      "providers-plus",
      `${changed.Version()}:${loading}:${selected ?? ""}:${[...busyKeys].sort().join(",")}:${error}:${requestTimeoutSeconds}:${sessionId ?? ""}:${contextState?.loading === true ? 1 : 0}:${contextState?.context ?? ""}:${contextState?.defaultContext ?? ""}:${contextState?.autoCompactAt ?? ""}:${contextState?.usedTokens ?? ""}:${providers
        .map((provider) => `${provider.id}:${provider.models}:${provider.autoRefresh === true}:${provider.pending === true}:${provider.lastError ?? ""}:${(provider.accounts ?? []).map((account) => `${account.id}:${account.label}:${account.active ? 1 : 0}`).join(",")}`)
        .join("|")}`,
      () => buildPanel(view, sessionId),
    )
  }

  ctx.AddPanel({
    id: "providers",
    title: "Providers+",
    description: "Manage dynamic providers and models",
    icon: "providers",
    order: 20,
    mobile: { title: "Providers+", order: 20, kind: "tab", icon: "providers" },
    render: (view, props) => render(view, typeof props?.sessionId === "string" ? props.sessionId : undefined),
  })

  ctx.AddSettingsPage({
    id: "providers",
    title: "Providers+",
    description: "opencode_fc_additionals: dynamic providers, models, default thinking levels and refreshes",
    icon: "providers",
    render: (view) => render(view),
  })

  ctx.AddCommand({
    id: "open",
    title: "Providers+: providers & models",
    description:
      "opencode_fc_additionals: manage providers and models, add model IDs, pick default thinking level, refresh",
    keywords: "opencode_fc_additionals providers models thinking refresh",
    group: "opencode_fc_additionals",
    slash: { name: "providers" },
    run: () => openProviders(),
  })

  ctx.AddTitlebarItem({
    id: "open-providers",
    alwaysInTitlebar: true,
    show: () => ({ icon: "providers", label: "Providers+", busy: busyKeys.size > 0 }),
    run: () => openProviders(),
  })

  try {
    Server.OnEvent("config.updated", { allServers: true }).Connect(() => {
      task.spawn(async () => {
        await loadStatus()
      })
    })
    Server.Connected.Connect((connected) => {
      if (connected) {
        task.spawn(async () => {
          await loadStatus()
        })
      }
    })
  } catch {
    // Events are optional: manual refresh and every action still reload the status.
  }

  task.spawn(async () => {
    // First paint uses the immediate snapshot (providers show up even while startup
    // discovery is still fetching models); then settle to pick up the discovered models.
    await loadStatus(false)
    await loadStatus(true)
  })
})
