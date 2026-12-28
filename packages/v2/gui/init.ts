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
  readonly name?: string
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
  readonly providers?: readonly ProviderStatus[]
  readonly cancelled?: boolean
}

interface ActionResult {
  readonly ok: boolean
  readonly message?: string
  readonly code?: string
  readonly providerID?: string
  readonly accounts?: readonly ProviderAccount[]
}

interface SessionThinkingPreference {
  readonly providerID: string
  readonly modelID: string
  readonly enabled: boolean
  readonly effort?: string
}

interface SessionContextInfo {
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
  readonly thinkingPreferences?: readonly SessionThinkingPreference[]
}

interface SessionContextState {
  readonly loading: boolean
  readonly context?: number
  readonly defaultContext?: number
  readonly autoCompactAt?: number
  readonly autoCompactQueue?: boolean
  readonly subagentAutoCompactAt?: number
  readonly subagentAutoCompactQueue?: boolean
  readonly usedTokens?: number
  readonly modelID?: string
  readonly thinkingPreferences?: readonly SessionThinkingPreference[]
}

interface TextEditorConnection {
  Disconnect(): void
}

interface TextEditor extends Editor {}

interface EditProviderDialogState {
  readonly providerID: string
  readonly originalName: string
  readonly originalBaseURL: string
  readonly idEditor: TextEditor
  readonly nameEditor: TextEditor
  readonly urlEditor: TextEditor
  readonly connections: TextEditorConnection[]
  saving: boolean
  error: string
}

interface EditAccountDialogState {
  readonly providerID: string
  readonly accountID: string
  readonly originalLabel: string
  readonly labelEditor: TextEditor
  readonly keyEditor: TextEditor
  readonly maskEditor: TextEditor
  readonly connections: TextEditorConnection[]
  originalKey?: string
  keyShown: boolean
  loadingKey: boolean
  saving: boolean
  error: string
}

interface AddAccountDialogState {
  readonly providerID: string
  readonly labelEditor: TextEditor
  readonly keyEditor: TextEditor
  readonly maskEditor: TextEditor
  readonly connections: TextEditorConnection[]
  keyShown: boolean
  saving: boolean
  error: string
}

interface AddProviderDialogState {
  readonly idEditor: TextEditor
  readonly nameEditor: TextEditor
  readonly urlEditor: TextEditor
  readonly keyEditor: TextEditor
  readonly maskEditor: TextEditor
  readonly connections: TextEditorConnection[]
  keyShown: boolean
  apiStyle: "openai" | "anthropic"
  saving: boolean
  error: string
}

interface AutoCompactDropdownState {
  readonly sessionId: string
  readonly mainEditor: TextEditor
  readonly subagentEditor: TextEditor
  readonly connections: TextEditorConnection[]
  mainQueue: boolean
  subagentQueue: boolean
  subagentsOpen: boolean
  saving: boolean
  error: string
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
  let activeSessionId: string | undefined
  const changed = ctx.CreateSignal()
  const removedProviderIDs = new Set<string>()
  // Per-provider model IDs deleted in this window: stale status snapshots can briefly still
  // list them after the config save hot reload, so hide them until a status confirms they are gone.
  const removedModelIDs = new Map<string, Set<string>>()
  // Latest requested auto-refresh state per provider while a save is in flight; optimistic UI
  // state survives status reloads triggered by the config-save plugin hot reload.
  const autoRefreshDesired = new Map<string, boolean>()
  const autoRefreshConfirmed = new Map<string, boolean>()
  const autoRefreshSaving = new Set<string>()
  let statusSeq = 0
  let statusRetry: ReturnType<typeof setTimeout> | undefined
  let missingStatusRetries = 0
  let errorStatusRetries = 0
  const EDIT_DIALOG_ID = "edit-provider"
  let editDialog: EditProviderDialogState | undefined
  let editDialogReady = false
  // Host text editors must be created once at setup, in fixed order, so the dialog fields
  // stay bound to the same host editors across renders and hot reloads.
  let editIdEditor: TextEditor | undefined
  let editNameEditor: TextEditor | undefined
  let editUrlEditor: TextEditor | undefined
  try {
    editIdEditor = ctx.CreateEditor("")
    editNameEditor = ctx.CreateEditor("")
    editUrlEditor = ctx.CreateEditor("")
  } catch {
    // Host text editors are unavailable; Edit falls back to the prompt dialogs.
  }
  const EDIT_ACCOUNT_DIALOG_ID = "edit-account"
  let accountDialog: EditAccountDialogState | undefined
  let accountDialogReady = false
  let accountLabelEditor: TextEditor | undefined
  let accountKeyEditor: TextEditor | undefined
  let accountMaskEditor: TextEditor | undefined
  try {
    accountLabelEditor = ctx.CreateEditor("")
    accountKeyEditor = ctx.CreateEditor("")
    accountMaskEditor = ctx.CreateEditor("")
  } catch {
    // Host text editors are unavailable; account Edit falls back to prompts.
  }
  const ADD_ACCOUNT_DIALOG_ID = "add-account"
  let addAccountDialog: AddAccountDialogState | undefined
  let addAccountDialogReady = false
  let addAccountLabelEditor: TextEditor | undefined
  let addAccountKeyEditor: TextEditor | undefined
  let addAccountMaskEditor: TextEditor | undefined
  try {
    addAccountLabelEditor = ctx.CreateEditor("")
    addAccountKeyEditor = ctx.CreateEditor("")
    addAccountMaskEditor = ctx.CreateEditor("")
  } catch {
    // Host text editors are unavailable; Add account falls back to prompts.
  }
  const ADD_PROVIDER_DIALOG_ID = "add-provider"
  let addProviderDialog: AddProviderDialogState | undefined
  let addProviderDialogReady = false
  let addProviderIdEditor: TextEditor | undefined
  let addProviderNameEditor: TextEditor | undefined
  let addProviderUrlEditor: TextEditor | undefined
  let addProviderKeyEditor: TextEditor | undefined
  let addProviderMaskEditor: TextEditor | undefined
  try {
    addProviderIdEditor = ctx.CreateEditor("")
    addProviderNameEditor = ctx.CreateEditor("")
    addProviderUrlEditor = ctx.CreateEditor("")
    addProviderKeyEditor = ctx.CreateEditor("")
    addProviderMaskEditor = ctx.CreateEditor("")
  } catch {
    // Host text editors are unavailable; Add provider falls back to prompts.
  }
  const AUTO_COMPACT_DIALOG_ID = "session-auto-compact"
  let autoCompactDropdown: AutoCompactDropdownState | undefined
  let autoCompactDialogReady = false
  let autoCompactMainEditor: TextEditor | undefined
  let autoCompactSubagentEditor: TextEditor | undefined
  try {
    autoCompactMainEditor = ctx.CreateEditor("")
    autoCompactSubagentEditor = ctx.CreateEditor("")
  } catch {
    // Host text editors are unavailable; Auto-compact falls back to prompts.
  }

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
        if (attempt < delays.length) await new Promise<void>((resolve) => setTimeout(() => resolve(), delays[attempt]))
      }
    }
    throw last
  }

  function markModelRemoved(providerID: string, modelID: string): void {
    const models = removedModelIDs.get(providerID)
    if (models) models.add(modelID)
    else removedModelIDs.set(providerID, new Set([modelID]))
  }

  function unmarkModelRemoved(providerID: string, modelID: string): void {
    const models = removedModelIDs.get(providerID)
    if (!models) return
    models.delete(modelID)
    if (models.size === 0) removedModelIDs.delete(providerID)
  }

  function adoptProviders(next: readonly ProviderStatus[]): void {
    let list = [...next]
    // A deleted provider can briefly reappear in a stale status while the config-save hot
    // reload settles; hide it until the server confirms it is gone.
    for (const id of [...removedProviderIDs]) {
      if (list.some((provider) => provider.id === id)) list = list.filter((provider) => provider.id !== id)
      else removedProviderIDs.delete(id)
    }
    // Same protection for deleted custom models: hide them from stale snapshots until the
    // provider's status no longer lists them anywhere.
    for (const [providerID, modelIDs] of [...removedModelIDs]) {
      const provider = list.find((entry) => entry.id === providerID)
      if (!provider) {
        removedModelIDs.delete(providerID)
        continue
      }
      const details = Array.isArray(provider.modelDetails) ? provider.modelDetails : []
      const ids = Array.isArray(provider.modelIDs) ? provider.modelIDs : []
      const stillListed = [...modelIDs].some((id) => details.some((detail) => detail.id === id) || ids.includes(id))
      if (!stillListed) {
        removedModelIDs.delete(providerID)
        continue
      }
      const remainingDetails = details.filter((detail) => !modelIDs.has(detail.id))
      const remainingIDs = ids.filter((id) => !modelIDs.has(id))
      list = list.map((entry) =>
        entry.id !== providerID
          ? entry
          : {
              ...entry,
              ...(Array.isArray(entry.modelDetails) ? { modelDetails: remainingDetails } : {}),
              modelIDs: remainingIDs,
              models: remainingIDs.length,
            },
      )
    }
    list = list.map((provider) => {
      const desired = autoRefreshDesired.get(provider.id)
      if (desired === undefined) {
        autoRefreshConfirmed.set(provider.id, provider.autoRefresh === true)
        return provider
      }
      return { ...provider, autoRefresh: desired || undefined }
    })
    // A config save hot-reloads the server plugin; while the new instance starts, status can
    // briefly omit every provider. Keep the open provider's last snapshot until it returns
    // instead of clearing the selection and bouncing the user back to the provider list.
    if (selected) {
      const previous = providers.find((provider) => provider.id === selected)
      if (previous && !list.some((provider) => provider.id === selected)) {
        if (missingStatusRetries < 20) {
          list = [...list, previous]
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
    providers = list
    cacheProviders()
  }

  async function loadStatus(wait = true): Promise<void> {
    const seq = ++statusSeq
    try {
      const data = await callRpc<StatusResult>("status", wait ? {} : { wait: false })
      if (seq !== statusSeq) return
      if (typeof data?.requestTimeoutSeconds === "number") requestTimeoutSeconds = data.requestTimeoutSeconds
      adoptProviders(Array.isArray(data?.providers) ? data.providers : [])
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
        // RefreshResult already carries the fresh status; adopt it without another RPC.
        if (Array.isArray(res.providers)) adoptProviders(res.providers)
      } catch (cause) {
        Toast.Error("Providers+ refresh failed", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function addProviderFlow(): void {
    openAddProvider()
  }

  /** Fallback when host text editors or custom dialogs are unavailable. */
  function addProviderPrompts(): void {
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
          removedProviderIDs.delete(providerID)
          removedModelIDs.delete(providerID)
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

  function isEditingProvider(providerID: string): boolean {
    return editDialog?.providerID === providerID && editDialog.saving
  }

  function disposeEditDialog(): void {
    const state = editDialog
    if (!state) return
    for (const connection of state.connections) {
      try {
        connection.Disconnect()
      } catch {
        // The editor signal is already gone after a hot reload.
      }
    }
    editDialog = undefined
  }

  function closeEditDialog(): void {
    disposeEditDialog()
    try {
      Dialog.Close()
    } catch {
      // The dialog may already be closed.
    }
    touch()
  }

  function editDialogDismissed(): void {
    disposeEditDialog()
    touch()
  }

  function isEditingAccount(providerID: string, accountID: string): boolean {
    return accountDialog?.providerID === providerID && accountDialog?.accountID === accountID && accountDialog.saving
  }

  function disposeAccountDialog(): void {
    const state = accountDialog
    if (!state) return
    for (const connection of state.connections) {
      try {
        connection.Disconnect()
      } catch {
        // The editor signal is already gone after a hot reload.
      }
    }
    accountDialog = undefined
  }

  function closeAccountDialog(): void {
    disposeAccountDialog()
    try {
      Dialog.Close()
    } catch {
      // The dialog may already be closed.
    }
    touch()
  }

  function accountDialogDismissed(): void {
    disposeAccountDialog()
    touch()
  }

  function openEditAccount(provider: ProviderStatus, account: ProviderAccount): void {
    if (accountDialog?.saving) return
    if (!accountDialogReady || !accountLabelEditor || !accountKeyEditor || !accountMaskEditor) {
      editAccountPrompts(provider, account)
      return
    }
    disposeAccountDialog()
    try {
      accountLabelEditor.SetText(account.label)
      accountKeyEditor.SetText("")
      accountMaskEditor.SetText("")
    } catch (cause) {
      Toast.Error("Edit account", errorText(cause))
      return
    }
    const state: EditAccountDialogState = {
      providerID: provider.id,
      accountID: account.id,
      originalLabel: account.label,
      labelEditor: accountLabelEditor,
      keyEditor: accountKeyEditor,
      maskEditor: accountMaskEditor,
      connections: [],
      keyShown: false,
      loadingKey: true,
      saving: false,
      error: "",
    }
    accountDialog = state
    const submit = (): void => {
      task.spawn(async () => {
        await saveEditAccount(state)
      })
    }
    state.connections.push(
      state.labelEditor.Submitted.Connect(submit),
      state.keyEditor.Submitted.Connect(submit),
    )
    try {
      Dialog.Open(EDIT_ACCOUNT_DIALOG_ID, { providerID: provider.id, accountID: account.id })
    } catch (cause) {
      disposeAccountDialog()
      Toast.Error("Edit account", errorText(cause))
      return
    }
    touch()
    task.spawn(async () => {
      await loadAccountKey(state)
    })
  }

  async function loadAccountKey(state: EditAccountDialogState): Promise<void> {
    try {
      const res = await callRpc<ActionResult & { readonly apiKey?: string }>("getAccountKey", {
        providerID: state.providerID,
        accountID: state.accountID,
      })
      if (accountDialog !== state) return
      if (res?.ok && typeof res.apiKey === "string" && res.apiKey.length > 0) {
        state.originalKey = res.apiKey
        state.error = ""
        if (!state.keyEditor.Text()) {
          state.keyEditor.SetText(res.apiKey)
          state.maskEditor.SetText("•".repeat(res.apiKey.length))
        }
      } else {
        state.error = res?.message ?? "Could not read the current API key. Enter a new key to replace it."
      }
    } catch (cause) {
      if (accountDialog !== state) return
      state.error = `Could not read the current API key: ${errorText(cause)}`
    } finally {
      if (accountDialog === state) {
        state.loadingKey = false
        touch()
      }
    }
  }

  function toggleAccountKey(state: EditAccountDialogState): void {
    if (accountDialog !== state || state.loadingKey) return
    state.keyShown = !state.keyShown
    if (!state.keyShown) {
      const length = state.keyEditor.Text().length
      state.maskEditor.SetText(length > 0 ? "•".repeat(length) : "")
    }
    touch()
  }

  function openEditProvider(provider: ProviderStatus): void {
    if (editDialog?.saving) return
    if (!editDialogReady || !editIdEditor || !editNameEditor || !editUrlEditor) {
      editProviderPrompts(provider)
      return
    }
    disposeEditDialog()
    try {
      editIdEditor.SetText(provider.id)
      editNameEditor.SetText(provider.name ?? "")
      editUrlEditor.SetText(provider.baseURL)
    } catch (cause) {
      Toast.Error("Edit provider", errorText(cause))
      return
    }
    const state: EditProviderDialogState = {
      providerID: provider.id,
      originalName: provider.name ?? "",
      originalBaseURL: provider.baseURL,
      idEditor: editIdEditor,
      nameEditor: editNameEditor,
      urlEditor: editUrlEditor,
      connections: [],
      saving: false,
      error: "",
    }
    editDialog = state
    const submit = (): void => {
      task.spawn(async () => {
        await saveEditProvider(state)
      })
    }
    state.connections.push(
      state.idEditor.Submitted.Connect(submit),
      state.nameEditor.Submitted.Connect(submit),
      state.urlEditor.Submitted.Connect(submit),
    )
    try {
      Dialog.Open(EDIT_DIALOG_ID, { providerID: provider.id })
    } catch (cause) {
      disposeEditDialog()
      Toast.Error("Edit provider", errorText(cause))
      return
    }
    touch()
  }

  /** Fallback when host text editors or custom dialogs are unavailable. */
  function editProviderPrompts(provider: ProviderStatus): void {
    task.spawn(async () => {
      try {
        const idRaw = await Dialog.PromptAsync({
          title: `Edit provider — Provider ID (${provider.id})`,
          body: "Alphanumeric, hyphens and underscores only. Changing the ID renames providers.<id> in your global OpenCode config.",
          initial: provider.id,
          placeholder: provider.id,
          confirmLabel: "Next",
        })
        if (idRaw === null) return
        const newProviderID = idRaw.trim() || provider.id

        const nameRaw = await Dialog.PromptAsync({
          title: `Edit provider — Display name (${provider.id})`,
          body: "Optional. Leave empty to use the ID.",
          initial: provider.name ?? "",
          placeholder: provider.id,
          confirmLabel: "Next",
        })
        if (nameRaw === null) return
        const name = nameRaw.trim()

        const urlRaw = await Dialog.PromptAsync({
          title: `Edit provider — Base URL (${provider.id})`,
          body: "API endpoint shared by all projects.",
          initial: provider.baseURL,
          placeholder: "https://api.example.com/v1",
          confirmLabel: "Save",
        })
        if (urlRaw === null) return
        const baseURL = urlRaw.trim()
        if (!baseURL) {
          Toast.Error("Provider not updated", "Base URL is required.")
          return
        }

        const input: Record<string, unknown> = { providerID: provider.id }
        if (newProviderID !== provider.id) input.newProviderID = newProviderID
        if (name !== (provider.name ?? "")) input.name = name
        if (baseURL !== provider.baseURL) input.baseURL = baseURL
        if (Object.keys(input).length === 1) {
          Toast.Info("Provider not changed", "Nothing to save.")
          return
        }
        const res = await callRpc<ActionResult>("updateProvider", input)
        if (res?.ok) {
          const finalID = typeof res.providerID === "string" && res.providerID ? res.providerID : newProviderID
          Toast.Success("Provider updated", res.message ?? `Provider '${finalID}' updated.`)
          if (finalID !== provider.id) {
            removedProviderIDs.add(provider.id)
            removedModelIDs.delete(provider.id)
            autoRefreshDesired.delete(provider.id)
            autoRefreshConfirmed.delete(provider.id)
            providers = providers.map((entry) =>
              entry.id === provider.id
                ? {
                    ...entry,
                    id: finalID,
                    ...(typeof input.name === "string" && input.name.length > 0 ? { name: input.name } : {}),
                  }
                : entry,
            )
            cacheProviders()
          }
          selectProvider(finalID)
          await loadStatus()
        } else {
          Toast.Error("Provider not updated", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Provider not updated", errorText(cause))
      }
    })
  }

  async function saveEditProvider(state: EditProviderDialogState): Promise<void> {
    if (editDialog !== state || state.saving) return
    const newProviderID = state.idEditor.Text().trim() || state.providerID
    const name = state.nameEditor.Text().trim()
    const baseURL = state.urlEditor.Text().trim()
    if (!baseURL) {
      state.error = "Base URL is required."
      touch()
      return
    }
    const input: Record<string, unknown> = { providerID: state.providerID }
    if (newProviderID !== state.providerID) input.newProviderID = newProviderID
    if (name !== state.originalName) input.name = name
    if (baseURL !== state.originalBaseURL) input.baseURL = baseURL
    if (Object.keys(input).length === 1) {
      Toast.Info("Provider not changed", "Nothing to save.")
      return
    }
    state.saving = true
    state.error = ""
    touch()
    try {
      const res = await callRpc<ActionResult>("updateProvider", input)
      if (res?.ok) {
        const finalID = typeof res.providerID === "string" && res.providerID ? res.providerID : newProviderID
        Toast.Success("Provider updated", res.message ?? `Provider '${finalID}' updated.`)
        if (finalID !== state.providerID) {
          removedProviderIDs.add(state.providerID)
          removedModelIDs.delete(state.providerID)
          autoRefreshDesired.delete(state.providerID)
          autoRefreshConfirmed.delete(state.providerID)
          providers = providers.map((entry) =>
            entry.id === state.providerID
              ? {
                  ...entry,
                  id: finalID,
                  ...(input.name !== undefined
                    ? typeof input.name === "string" && input.name.length > 0
                      ? { name: input.name }
                      : { name: undefined }
                    : {}),
                }
              : entry,
          )
          cacheProviders()
        }
        selectProvider(finalID)
        disposeEditDialog()
        try {
          Dialog.Close()
        } catch {
          // The dialog may already be closed.
        }
        touch()
        await loadStatus()
      } else {
        state.saving = false
        state.error = res?.message ?? "Request failed."
        touch()
      }
    } catch (cause) {
      state.saving = false
      state.error = errorText(cause)
      touch()
    }
  }

  async function saveEditAccount(state: EditAccountDialogState): Promise<void> {
    if (accountDialog !== state || state.saving) return
    const label = state.labelEditor.Text().trim()
    const enteredKey = state.keyEditor.Text().trim()
    const apiKey = enteredKey && enteredKey !== state.originalKey ? enteredKey : ""
    if (!label) {
      state.error = "Account name is required."
      touch()
      return
    }
    if (label.length > 64) {
      state.error = "Account name must be 64 characters or fewer."
      touch()
      return
    }
    if (label === state.originalLabel && !apiKey) {
      state.error = "Enter a new name or API key."
      touch()
      return
    }
    state.saving = true
    state.error = ""
    touch()
    try {
      const input: Record<string, unknown> = {
        providerID: state.providerID,
        accountID: state.accountID,
        label,
      }
      if (apiKey) input.apiKey = apiKey
      const res = await callRpc<ActionResult>("editAccount", input)
      if (res?.ok) {
        Toast.Success("Account updated", res.message ?? `Account '${label}' updated.`)
        disposeAccountDialog()
        try {
          Dialog.Close()
        } catch {
          // The dialog may already be closed.
        }
        touch()
        await loadStatus()
      } else {
        state.saving = false
        state.error = res?.message ?? "Request failed."
        touch()
      }
    } catch (cause) {
      state.saving = false
      state.error = errorText(cause)
      touch()
    }
  }

  function editAccountDialog(view: View): UiNode | null {
    const state = accountDialog
    if (!state) return null
    const provider = providers.find((entry) => entry.id === state.providerID)
    const summary = provider?.name && provider.name !== provider.id ? `${state.providerID} (${provider.name})` : state.providerID
    const saving = state.saving
    const submit = (): void => {
      task.spawn(async () => {
        await saveEditAccount(state)
      })
    }
    return ui.col({ key: "edit-account-dialog", w: "full" }, [
      ui.row({ key: "edit-account-dialog-title", w: "full", pad: 16, align: "center" }, [
        ui.text(`Edit account — ${state.originalLabel}`, {
          size: 13,
          weight: "medium",
          lineHeight: 16,
          tracking: -0.04,
          color: "text-chrome",
        }),
      ]),
      ui.box({ w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
      ui.col({ key: "edit-account-dialog-body", w: "full", px: 16, pt: 16, pb: 8, gap: 16 }, [
        ui.text(`Editing account '${state.originalLabel}' for ${summary}. Use the eye icon to show or hide the current API key.`, {
          size: 13,
          weight: "regular",
          lineHeight: 20,
          wrap: true,
          color: "text-muted",
        }),
        editProviderField(
          "account-label",
          "Account name",
          "1 to 64 characters. This name is shown in Providers+.",
          state.labelEditor,
          { placeholder: state.originalLabel },
        ),
        apiKeyField(view, {
          keyPrefix: "edit-account-key",
          label: "API key",
          keyEditor: state.keyEditor,
          maskEditor: state.maskEditor,
          keyShown: state.keyShown,
          loading: state.loadingKey,
          saving,
          onToggle: () => toggleAccountKey(state),
          placeholder: "Enter API key",
        }),
        ...(state.error
          ? [
              ui.text(state.error, {
                key: "edit-account-dialog-error",
                size: 11,
                lineHeight: 16,
                wrap: true,
                color: "status-danger",
                role: "status",
              }),
            ]
          : []),
      ]),
      ui.row({ key: "edit-account-dialog-footer", w: "full", pad: 16, gap: 8 }, [
        ui.spacer(),
        ui.button({
          key: "edit-account-cancel",
          text: "Cancel",
          variant: "neutral",
          onPress: () => closeAccountDialog(),
        }),
        ui.button({
          key: "edit-account-save",
          text: saving ? "Saving..." : "Save",
          variant: "contrast",
          disabled: saving,
          onPress: submit,
        }),
      ]),
    ])
  }

  function apiKeyField(
    view: View,
    options: {
      readonly keyPrefix: string
      readonly label: string
      readonly keyEditor: TextEditor
      readonly maskEditor: TextEditor
      readonly keyShown: boolean
      readonly loading?: boolean
      readonly saving: boolean
      readonly onToggle: () => void
      readonly placeholder: string
    },
  ): UiNode {
    const loading = options.loading === true
    return ui.col({ key: `${options.keyPrefix}-group`, w: "full", gap: 8 }, [
      ui.text(options.label, { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" }),
      ui.box({ key: `${options.keyPrefix}-shell`, w: "full", h: 32 }, [
        ui.field({
          key: `${options.keyPrefix}-${options.keyShown ? "shown" : "hidden"}`,
          editor: options.keyShown ? options.keyEditor : options.maskEditor,
          size: "large",
          w: "full",
          pr: 36,
          mono: true,
          readOnly: !options.keyShown,
          disabled: loading || options.saving,
          placeholder: loading ? "Loading current key..." : options.keyShown ? options.placeholder : "",
        }),
        ui.iconButton({
          key: `${options.keyPrefix}-eye`,
          icon: options.keyShown ? "outline-eye" : "outline-eye-slash",
          label: options.keyShown ? "Hide API key" : "Show API key",
          help: options.keyShown ? "Hide API key" : "Show API key",
          variant: "ghost",
          size: "small",
          color: "icon-strong",
          pin: { right: 4, top: 4 },
          disabled: loading || options.saving,
          onPress: view.Handler(options.onToggle),
        }),
      ]),
    ])
  }

  function disposeAddAccountDialog(): void {
    const state = addAccountDialog
    if (!state) return
    for (const connection of state.connections) {
      try {
        connection.Disconnect()
      } catch {
        // The editor signal is already gone after a hot reload.
      }
    }
    addAccountDialog = undefined
  }

  function closeAddAccountDialog(): void {
    disposeAddAccountDialog()
    try {
      Dialog.Close()
    } catch {
      // The dialog may already be closed.
    }
    touch()
  }

  function addAccountDialogDismissed(): void {
    disposeAddAccountDialog()
    touch()
  }

  function openAddAccount(provider: ProviderStatus): void {
    if (addAccountDialog?.saving) return
    if (!addAccountDialogReady || !addAccountLabelEditor || !addAccountKeyEditor || !addAccountMaskEditor) {
      addAccountPrompts(provider)
      return
    }
    disposeAddAccountDialog()
    try {
      addAccountLabelEditor.SetText("")
      addAccountKeyEditor.SetText("")
      addAccountMaskEditor.SetText("")
    } catch (cause) {
      Toast.Error("Add account", errorText(cause))
      return
    }
    const state: AddAccountDialogState = {
      providerID: provider.id,
      labelEditor: addAccountLabelEditor,
      keyEditor: addAccountKeyEditor,
      maskEditor: addAccountMaskEditor,
      connections: [],
      keyShown: true,
      saving: false,
      error: "",
    }
    addAccountDialog = state
    const submit = (): void => {
      task.spawn(async () => {
        await saveAddAccount(state)
      })
    }
    state.connections.push(
      state.labelEditor.Submitted.Connect(submit),
      state.keyEditor.Submitted.Connect(submit),
    )
    try {
      Dialog.Open(ADD_ACCOUNT_DIALOG_ID, { providerID: provider.id })
    } catch (cause) {
      disposeAddAccountDialog()
      Toast.Error("Add account", errorText(cause))
      return
    }
    touch()
  }

  function toggleAddAccountKey(state: AddAccountDialogState): void {
    if (addAccountDialog !== state) return
    state.keyShown = !state.keyShown
    if (!state.keyShown) {
      const length = state.keyEditor.Text().length
      state.maskEditor.SetText(length > 0 ? "•".repeat(length) : "")
    }
    touch()
  }

  async function saveAddAccount(state: AddAccountDialogState): Promise<void> {
    if (addAccountDialog !== state || state.saving) return
    const label = state.labelEditor.Text().trim()
    const apiKey = state.keyEditor.Text().trim()
    if (!label) {
      state.error = "Account name is required."
      touch()
      return
    }
    if (label.length > 64) {
      state.error = "Account name must be 64 characters or fewer."
      touch()
      return
    }
    if (!apiKey) {
      state.error = "API key is required."
      touch()
      return
    }
    state.saving = true
    state.error = ""
    touch()
    try {
      const res = await callRpc<ActionResult>("addAccount", {
        providerID: state.providerID,
        label,
        apiKey,
      })
      if (res?.ok) {
        Toast.Success("Account added", res.message ?? `Account '${label}' added.`)
        disposeAddAccountDialog()
        try {
          Dialog.Close()
        } catch {
          // The dialog may already be closed.
        }
        touch()
        await loadStatus()
      } else {
        state.saving = false
        state.error = res?.message ?? "Request failed."
        touch()
      }
    } catch (cause) {
      state.saving = false
      state.error = errorText(cause)
      touch()
    }
  }

  function addAccountDialogView(view: View): UiNode | null {
    const state = addAccountDialog
    if (!state) return null
    const provider = providers.find((entry) => entry.id === state.providerID)
    const summary = provider?.name && provider.name !== provider.id ? `${state.providerID} (${provider.name})` : state.providerID
    const saving = state.saving
    const submit = (): void => {
      task.spawn(async () => {
        await saveAddAccount(state)
      })
    }
    return ui.col({ key: "add-account-dialog", w: "full" }, [
      ui.row({ key: "add-account-dialog-title", w: "full", pad: 16, align: "center" }, [
        ui.text(`Add account — ${state.providerID}`, {
          size: 13,
          weight: "medium",
          lineHeight: 16,
          tracking: -0.04,
          color: "text-chrome",
        }),
      ]),
      ui.box({ w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
      ui.col({ key: "add-account-dialog-body", w: "full", px: 16, pt: 16, pb: 8, gap: 16 }, [
        ui.text(`Add an API key account for ${summary}. Use the eye button to hide or show the key.`, {
          size: 13,
          weight: "regular",
          lineHeight: 20,
          wrap: true,
          color: "text-muted",
        }),
        editProviderField(
          "add-account-label",
          "Account name",
          "1 to 64 characters. This name is shown in Providers+.",
          state.labelEditor,
          { placeholder: "Personal" },
        ),
        apiKeyField(view, {
          keyPrefix: "add-account-key",
          label: "API key",
          keyEditor: state.keyEditor,
          maskEditor: state.maskEditor,
          keyShown: state.keyShown,
          saving,
          onToggle: () => toggleAddAccountKey(state),
          placeholder: "sk-...",
        }),
        ...(state.error
          ? [
              ui.text(state.error, {
                key: "add-account-dialog-error",
                size: 11,
                lineHeight: 16,
                wrap: true,
                color: "status-danger",
                role: "status",
              }),
            ]
          : []),
      ]),
      ui.row({ key: "add-account-dialog-footer", w: "full", pad: 16, gap: 8 }, [
        ui.spacer(),
        ui.button({
          key: "add-account-cancel",
          text: "Cancel",
          variant: "neutral",
          onPress: () => closeAddAccountDialog(),
        }),
        ui.button({
          key: "add-account-save",
          text: saving ? "Adding..." : "Add account",
          variant: "contrast",
          disabled: saving,
          onPress: submit,
        }),
      ]),
    ])
  }

  function disposeAddProviderDialog(): void {
    const state = addProviderDialog
    if (!state) return
    for (const connection of state.connections) {
      try {
        connection.Disconnect()
      } catch {
        // The editor signal is already gone after a hot reload.
      }
    }
    addProviderDialog = undefined
  }

  function closeAddProviderDialog(): void {
    disposeAddProviderDialog()
    try {
      Dialog.Close()
    } catch {
      // The dialog may already be closed.
    }
    touch()
  }

  function addProviderDialogDismissed(): void {
    disposeAddProviderDialog()
    touch()
  }

  function openAddProvider(): void {
    if (addProviderDialog?.saving) return
    if (
      !addProviderDialogReady ||
      !addProviderIdEditor ||
      !addProviderNameEditor ||
      !addProviderUrlEditor ||
      !addProviderKeyEditor ||
      !addProviderMaskEditor
    ) {
      addProviderPrompts()
      return
    }
    disposeAddProviderDialog()
    try {
      addProviderIdEditor.SetText("")
      addProviderNameEditor.SetText("")
      addProviderUrlEditor.SetText("")
      addProviderKeyEditor.SetText("")
      addProviderMaskEditor.SetText("")
    } catch (cause) {
      Toast.Error("Add provider", errorText(cause))
      return
    }
    const state: AddProviderDialogState = {
      idEditor: addProviderIdEditor,
      nameEditor: addProviderNameEditor,
      urlEditor: addProviderUrlEditor,
      keyEditor: addProviderKeyEditor,
      maskEditor: addProviderMaskEditor,
      connections: [],
      keyShown: true,
      apiStyle: "openai",
      saving: false,
      error: "",
    }
    addProviderDialog = state
    const submit = (): void => {
      task.spawn(async () => {
        await saveAddProvider(state)
      })
    }
    state.connections.push(
      state.idEditor.Submitted.Connect(submit),
      state.nameEditor.Submitted.Connect(submit),
      state.urlEditor.Submitted.Connect(submit),
      state.keyEditor.Submitted.Connect(submit),
    )
    try {
      Dialog.Open(ADD_PROVIDER_DIALOG_ID, {})
    } catch (cause) {
      disposeAddProviderDialog()
      Toast.Error("Add provider", errorText(cause))
      return
    }
    touch()
  }

  function toggleAddProviderKey(state: AddProviderDialogState): void {
    if (addProviderDialog !== state) return
    state.keyShown = !state.keyShown
    if (!state.keyShown) {
      const length = state.keyEditor.Text().length
      state.maskEditor.SetText(length > 0 ? "•".repeat(length) : "")
    }
    touch()
  }

  async function saveAddProvider(state: AddProviderDialogState): Promise<void> {
    if (addProviderDialog !== state || state.saving) return
    const providerID = state.idEditor.Text().trim()
    const name = state.nameEditor.Text().trim()
    const baseURL = state.urlEditor.Text().trim()
    const apiKey = state.keyEditor.Text().trim()
    if (!providerID) {
      state.error = "Provider ID is required."
      touch()
      return
    }
    if (!baseURL) {
      state.error = "Base URL is required."
      touch()
      return
    }
    state.saving = true
    state.error = ""
    touch()
    try {
      const input: Record<string, unknown> = {
        providerID,
        baseURL,
        apiStyle: state.apiStyle,
      }
      if (name) input.name = name
      if (apiKey) input.apiKey = apiKey
      const res = await callRpc<ActionResult>("addProvider", input)
      if (res?.ok) {
        Toast.Success("Provider added", res.message ?? `Provider '${providerID}' added.`)
        removedProviderIDs.delete(providerID)
        selectProvider(providerID)
        disposeAddProviderDialog()
        try {
          Dialog.Close()
        } catch {
          // The dialog may already be closed.
        }
        touch()
        await loadStatus()
      } else {
        state.saving = false
        state.error = res?.message ?? "Request failed."
        touch()
      }
    } catch (cause) {
      state.saving = false
      state.error = errorText(cause)
      touch()
    }
  }

  function addProviderDialogView(view: View): UiNode | null {
    const state = addProviderDialog
    if (!state) return null
    const saving = state.saving
    const submit = (): void => {
      task.spawn(async () => {
        await saveAddProvider(state)
      })
    }
    return ui.col({ key: "add-provider-dialog", w: "full" }, [
      ui.row({ key: "add-provider-dialog-title", w: "full", pad: 16, align: "center" }, [
        ui.text("Add provider", {
          size: 13,
          weight: "medium",
          lineHeight: 16,
          tracking: -0.04,
          color: "text-chrome",
        }),
      ]),
      ui.box({ w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
      ui.col({ key: "add-provider-dialog-body", w: "full", px: 16, pt: 16, pb: 8, gap: 16 }, [
        ui.text("Add a dynamic provider to your global OpenCode config. Use the eye button to hide or show the API key.", {
          size: 13,
          weight: "regular",
          lineHeight: 20,
          wrap: true,
          color: "text-muted",
        }),
        editProviderField(
          "add-provider-id",
          "Provider ID",
          "Alphanumeric, hyphens and underscores only. Saved to your global OpenCode config.",
          state.idEditor,
          { placeholder: "my-proxy" },
        ),
        editProviderField(
          "add-provider-name",
          "Display name",
          "Optional. Leave empty to use the ID.",
          state.nameEditor,
          { placeholder: "My Proxy" },
        ),
        editProviderField(
          "add-provider-url",
          "Base URL",
          "API endpoint shared by all projects.",
          state.urlEditor,
          { placeholder: "https://api.example.com/v1" },
        ),
        apiKeyField(view, {
          keyPrefix: "add-provider-key",
          label: "API key",
          keyEditor: state.keyEditor,
          maskEditor: state.maskEditor,
          keyShown: state.keyShown,
          saving,
          onToggle: () => toggleAddProviderKey(state),
          placeholder: "sk-...",
        }),
        ui.col({ key: "edit-add-provider-style-group", w: "full", gap: 6 }, [
          ui.text("API style", { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" }),
          ui.row({ gap: 6, wrap: true }, [
            ui.button({
              key: "add-provider-style-openai",
              text: "OpenAI-compatible",
              size: "small",
              variant: state.apiStyle === "openai" ? "contrast" : "outline",
              disabled: saving,
              onPress: () => {
                state.apiStyle = "openai"
                touch()
              },
            }),
            ui.button({
              key: "add-provider-style-anthropic",
              text: "Anthropic Messages",
              size: "small",
              variant: state.apiStyle === "anthropic" ? "contrast" : "outline",
              disabled: saving,
              onPress: () => {
                state.apiStyle = "anthropic"
                touch()
              },
            }),
          ]),
        ]),
        ...(state.error
          ? [
              ui.text(state.error, {
                key: "add-provider-dialog-error",
                size: 11,
                lineHeight: 16,
                wrap: true,
                color: "status-danger",
                role: "status",
              }),
            ]
          : []),
      ]),
      ui.row({ key: "add-provider-dialog-footer", w: "full", pad: 16, gap: 8 }, [
        ui.spacer(),
        ui.button({
          key: "add-provider-cancel",
          text: "Cancel",
          variant: "neutral",
          onPress: () => closeAddProviderDialog(),
        }),
        ui.button({
          key: "add-provider-save",
          text: saving ? "Adding..." : "Add provider",
          variant: "contrast",
          disabled: saving,
          onPress: submit,
        }),
      ]),
    ])
  }

  function editProviderField(
    key: string,
    label: string,
    hint: string,
    editor: TextEditor,
    props: Record<string, unknown> = {},
  ): UiNode {
    return ui.col({ key: `edit-${key}-group`, w: "full", gap: 8 }, [
      ui.text(label, { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" }),
      ui.field({ key: `edit-${key}`, editor, size: "large", w: "full", ...props }),
      ui.text(hint, { size: 11, color: "text-weak", wrap: true }),
    ])
  }

  // Same structure as the official Desktop form dialog: title row, divider, body, footer.
  function editProviderDialog(view: View): UiNode | null {
    const state = editDialog
    if (!state) return null
    const provider = providers.find((entry) => entry.id === state.providerID)
    const currentName = provider?.name ?? state.originalName
    const summary = currentName && currentName !== state.providerID ? `${state.providerID} (${currentName})` : state.providerID
    const saving = state.saving
    const submit = (): void => {
      task.spawn(async () => {
        await saveEditProvider(state)
      })
    }
    return ui.col({ key: "edit-provider-dialog", w: "full" }, [
      ui.row({ key: "edit-provider-dialog-title", w: "full", pad: 16, align: "center" }, [
        ui.text(`Edit provider — ${state.providerID}`, {
          size: 13,
          weight: "medium",
          lineHeight: 16,
          tracking: -0.04,
          color: "text-chrome",
        }),
      ]),
      ui.box({ w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
      ui.col({ key: "edit-provider-dialog-body", w: "full", px: 16, pt: 16, pb: 8, gap: 16 }, [
        ui.text(`Editing ${summary}. Changes save to your global OpenCode config.`, {
          size: 13,
          weight: "regular",
          lineHeight: 20,
          wrap: true,
          color: "text-muted",
        }),
        editProviderField(
          "id",
          "Provider ID",
          "Alphanumeric, hyphens and underscores only. Changing it renames the provider.",
          state.idEditor,
          { placeholder: state.providerID, mono: true },
        ),
        editProviderField("name", "Display name", "Optional. Leave empty to use the ID.", state.nameEditor, {
          placeholder: state.providerID,
        }),
        editProviderField("base-url", "Base URL", "API endpoint shared by all projects.", state.urlEditor, {
          mono: true,
          placeholder: "https://api.example.com/v1",
        }),
        ...(state.error
          ? [
              ui.text(state.error, {
                key: "edit-provider-dialog-error",
                size: 11,
                lineHeight: 16,
                wrap: true,
                color: "status-danger",
                role: "status",
              }),
            ]
          : []),
      ]),
      ui.row({ key: "edit-provider-dialog-footer", w: "full", pad: 16, gap: 8 }, [
        ui.spacer(),
        ui.button({
          key: "edit-provider-cancel",
          text: "Cancel",
          variant: "neutral",
          onPress: () => closeEditDialog(),
        }),
        ui.button({
          key: "edit-provider-save",
          text: saving ? "Saving..." : "Save",
          variant: "contrast",
          disabled: saving,
          onPress: submit,
        }),
      ]),
    ])
  }

  function addModelsFlow(provider: ProviderStatus, sessionId?: string): void {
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
          for (const added of res.added ?? modelIDs) unmarkModelRemoved(provider.id, added)
          await loadStatus()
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

  async function askAddedModelThinking(providerID: string, added: readonly string[], sessionId?: string): Promise<void> {
    if (added.length === 0) return
    const sid = resolveSessionId(sessionId)
    if (!sid) {
      Toast.Info("Thinking per chat", "Models added. Open a chat to choose its thinking level; each chat keeps its own choice.")
      return
    }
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
        options.push({ value: "off", label: "Session thinking: off", description: "This chat turns thinking off" })
      }
      for (const effort of efforts) {
        options.push({ value: `on:${effort}`, label: `Session thinking: ${effort}`, description: `This chat uses reasoning effort ${effort}` })
      }
      if (efforts.length === 0 && support.toggle) {
        options.push({ value: "on", label: "Session thinking: on", description: "This chat turns thinking on" })
      }
      if (options.length === 0) continue
      const pick = await Dialog.SelectAsync({
        title: `Session thinking - ${providerID}/${modelID}`,
        body: "Choose the thinking level for this chat only. Other chats keep their own level.",
        options,
      })
      if (pick === null || pick === undefined) continue
      const input: Record<string, unknown> = { sessionID: sid, providerID, modelID, enabled: pick !== "off" }
      if (pick.startsWith("on:")) input.effort = pick.slice(3)
      try {
        const res = await callRpc<ActionResult & { readonly enabled?: boolean; readonly effort?: string; readonly persisted?: boolean }>(
          "setSessionThinking",
          input,
        )
        if (res?.ok) {
          const preference = {
            providerID,
            modelID,
            enabled: res.enabled === undefined ? pick !== "off" : res.enabled,
            ...(res.effort !== undefined ? { effort: res.effort } : pick.startsWith("on:") ? { effort: pick.slice(3) } : {}),
          }
          patchModel(providerID, modelID, (entry) => ({
            ...entry,
            preference: { enabled: preference.enabled, ...(preference.effort ? { effort: preference.effort } : {}) },
          }))
          rememberSessionThinking(sid, preference)
          Toast.Success("Session thinking saved", res.message ?? "")
        } else {
          Toast.Error("Session thinking not saved", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Session thinking not saved", errorText(cause))
      }
    }
  }

  async function saveAutoRefreshPreference(
    providerID: string,
    enabled: boolean,
  ): Promise<ActionResult & { readonly enabled?: boolean; readonly persisted?: boolean }> {
    const input = { providerID, enabled }
    let last: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      let result: (ActionResult & { readonly enabled?: boolean; readonly persisted?: boolean }) | undefined
      try {
        result = await callRpc<ActionResult & { readonly enabled?: boolean; readonly persisted?: boolean }>("setAutoRefresh", input)
      } catch (cause) {
        last = cause
      }
      if (result?.ok) return result
      // Only an interrupted/cancelled transport is ambiguous. A definitive failure result is
      // returned to the caller so the switch reverts with the server's message.
      if (result?.ok === false && result.code !== "cancelled") return result
      // A config save hot-reloads the plugin and may interrupt the response. Check the
      // authoritative status first so an already-applied save confirms immediately instead of
      // rewriting the config again.
      try {
        const data = await callRpc<StatusResult>("status", { wait: false })
        const latest = (Array.isArray(data?.providers) ? data.providers : []).find((entry) => entry.id === providerID)
        if (latest && (latest.autoRefresh === true) === enabled) {
          return {
            ok: true,
            message: `Auto refresh ${enabled ? "enabled" : "disabled"} for '${providerID}'.`,
            providerID,
            enabled,
            persisted: true,
          }
        }
      } catch {
        // Status may also be transiently unavailable during the reload; try the idempotent save.
      }
      if (result?.ok === false) return result
      if (attempt < 2) await new Promise<void>((resolve) => setTimeout(() => resolve(), attempt === 0 ? 100 : 250))
    }
    throw last instanceof Error ? last : new Error("Auto refresh save failed.")
  }

  function drainAutoRefresh(providerID: string): void {
    if (autoRefreshSaving.has(providerID)) return
    autoRefreshSaving.add(providerID)
    task.spawn(async () => {
      try {
        while (autoRefreshDesired.has(providerID)) {
          const target = autoRefreshDesired.get(providerID)!
          let result: ActionResult & { readonly enabled?: boolean; readonly persisted?: boolean }
          try {
            result = await saveAutoRefreshPreference(providerID, target)
          } catch (cause) {
            if (autoRefreshDesired.get(providerID) !== target) continue
            autoRefreshDesired.delete(providerID)
            const restored = autoRefreshConfirmed.get(providerID) ?? false
            patchProvider(providerID, (entry) => ({ ...entry, autoRefresh: restored || undefined }))
            Toast.Error("Auto refresh not saved", errorText(cause))
            continue
          }
          if (autoRefreshDesired.get(providerID) !== target) continue
          autoRefreshDesired.delete(providerID)
          if (result?.ok) {
            const actual = result.enabled === undefined ? target : result.enabled
            autoRefreshConfirmed.set(providerID, actual)
            const current = providers.find((entry) => entry.id === providerID)
            if (current && (current.autoRefresh === true) !== actual) {
              patchProvider(providerID, (entry) => ({ ...entry, autoRefresh: actual || undefined }))
            }
            Toast.Success("Auto refresh updated", result.message ?? "")
          } else {
            const restored = autoRefreshConfirmed.get(providerID) ?? false
            patchProvider(providerID, (entry) => ({ ...entry, autoRefresh: restored || undefined }))
            Toast.Error("Auto refresh not saved", result?.message ?? "Request failed.")
          }
        }
      } finally {
        autoRefreshSaving.delete(providerID)
      }
    })
  }

  function toggleAutoRefresh(provider: ProviderStatus, enabled: boolean): void {
    const providerID = provider.id
    const current = providers.find((entry) => entry.id === providerID) ?? provider
    const previous = current.autoRefresh === true
    if (previous === enabled) return
    if (!autoRefreshDesired.has(providerID) && !autoRefreshSaving.has(providerID)) {
      autoRefreshConfirmed.set(providerID, previous)
    }
    // Flip the switch immediately and coalesce rapid toggles: the drain loop always saves the
    // latest requested state, and status reloads keep this optimistic value while it runs.
    autoRefreshDesired.set(providerID, enabled)
    patchProvider(providerID, (entry) => ({ ...entry, autoRefresh: enabled || undefined }))
    drainAutoRefresh(providerID)
  }

  function thinkingText(model: ModelDetail): string {
    const preference = model.preference
    if (!preference) return "unset"
    if (!preference.enabled) return "off"
    return preference.effort ?? "on"
  }

  function pickThinking(provider: ProviderStatus, model: ModelDetail, sessionId?: string): void {
    const key = `thinking:${provider.id}:${model.id}`
    if (isBusy(key)) return
    const sid = resolveSessionId(sessionId)
    if (!sid) {
      Toast.Info("Session thinking", "Open a chat first; thinking levels are saved per chat, not globally.")
      return
    }
    const support = model.thinking
    if (!support) {
      Toast.Info("Session thinking", `Model '${model.id}' has no thinking levels.`)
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
            label: `Session think: ${effort}`,
            description: `This chat uses reasoning effort ${effort}`,
          })
        }
        if (efforts.length === 0 && support.toggle) {
          options.push({ value: "on", label: "Session think: on", description: "This chat turns thinking on" })
        }
        if (support.toggle || allEfforts.includes("none")) {
          options.push({ value: "off", label: "Session think: off", description: "This chat turns thinking off" })
        }
        if (options.length === 0) return

        let stored = sessionThinkingFor(sid, provider.id, model.id)
        try {
          const info = await callRpc<SessionContextInfo>("getSessionContext", { sessionID: sid })
          stored = info.thinkingPreferences?.find((entry) => entry.providerID === provider.id && entry.modelID === model.id) ?? stored
        } catch {
          // Use the cached session preference when the lookup is unavailable.
        }
        let current: string | undefined
        if (stored) {
          if (!stored.enabled || stored.effort === "none") current = "off"
          else if (stored.effort) current = `on:${stored.effort}`
          else current = "on"
        }
        const pick = await Dialog.SelectAsync({
          title: `Session thinking - ${provider.id}/${model.id}`,
          body: "Choose the thinking level for this chat only. Other chats keep their own level.",
          options,
          ...(current && options.some((option) => option.value === current) ? { value: current } : {}),
        })
        if (!pick) return

        const input: Record<string, unknown> = { sessionID: sid, providerID: provider.id, modelID: model.id, enabled: pick !== "off" }
        if (pick.startsWith("on:")) input.effort = pick.slice(3)
        if (!begin(key)) return
        const res = await callSettingsRpc<
          ActionResult & { readonly enabled?: boolean; readonly effort?: string; readonly persisted?: boolean }
        >("setSessionThinking", input)
        if (res?.ok) {
          const preference = {
            providerID: provider.id,
            modelID: model.id,
            enabled: res.enabled === undefined ? pick !== "off" : res.enabled,
            ...(res.effort !== undefined ? { effort: res.effort } : pick.startsWith("on:") ? { effort: pick.slice(3) } : {}),
          }
          patchModel(provider.id, model.id, (entry) => ({
            ...entry,
            preference: { enabled: preference.enabled, ...(preference.effort ? { effort: preference.effort } : {}) },
          }))
          rememberSessionThinking(sid, preference)
          Toast.Success("Session thinking saved", res.message ?? "")
        } else {
          Toast.Error("Session thinking not saved", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Session thinking not saved", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  async function editLimitField(provider: ProviderStatus, model: ModelDetail, field: "input" | "output"): Promise<void> {
    const current = field === "input" ? model.inputLimit ?? model.context : model.output
    const label = field === "input" ? "Max input" : "Max output"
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

  function openModelSettings(provider: ProviderStatus, model: ModelDetail, sessionId?: string): void {
    task.spawn(async () => {
      try {
        const options: DialogSelectOption[] = [
          {
            value: "input",
            label: `Max input: ${model.inputLimit ?? model.context ?? "default"}`,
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
          body: "Model limits only. Thinking levels are chosen in OpenCode's model picker.",
          options,
        })
        if (!field) return
        if (field === "input" || field === "output") {
          await editLimitField(provider, model, field)
        }
      } catch (cause) {
        Toast.Error("Setting not saved", errorText(cause))
      }
    })
  }

  function addAccountFlow(provider: ProviderStatus): void {
    openAddAccount(provider)
  }

  /** Fallback when host text editors or custom dialogs are unavailable. */
  function addAccountPrompts(provider: ProviderStatus): void {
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

  function editAccountFlow(provider: ProviderStatus, account: ProviderAccount): void {
    openEditAccount(provider, account)
  }

  /** Fallback when host text editors or custom dialogs are unavailable. */
  function editAccountPrompts(provider: ProviderStatus, account: ProviderAccount): void {
    const key = `edit-account:${provider.id}:${account.id}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const labelRaw = await Dialog.PromptAsync({
          title: `Edit account — ${account.label}`,
          body: `Change the name of this account for '${provider.id}'.`,
          initial: account.label,
          placeholder: account.label,
          confirmLabel: "Next",
        })
        if (labelRaw === null) return
        const label = labelRaw.trim()
        if (!label) {
          Toast.Error("Account not updated", "Account name is required.")
          return
        }
        const apiKeyRaw = await Dialog.PromptAsync({
          title: `Edit account — new API key (${label})`,
          body: "Leave empty to keep the current key. Otherwise the key is replaced in OpenCode credentials.",
          placeholder: "Leave empty to keep current key",
          confirmLabel: "Save account",
          secret: true,
        })
        if (apiKeyRaw === null) return
        const apiKey = apiKeyRaw.trim()
        if (label === account.label && !apiKey) {
          Toast.Info("Account not changed", "Nothing to save.")
          return
        }
        if (!begin(key)) return
        const input: Record<string, unknown> = { providerID: provider.id, accountID: account.id, label }
        if (apiKey) input.apiKey = apiKey
        const res = await callRpc<ActionResult>("editAccount", input)
        if (res?.ok) Toast.Success("Account updated", res.message ?? `Account '${label}' updated.`)
        else Toast.Error("Account not updated", res?.message ?? "Request failed.")
        await loadStatus()
      } catch (cause) {
        Toast.Error("Account not updated", errorText(cause))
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
          removedProviderIDs.add(provider.id)
          removedModelIDs.delete(provider.id)
          autoRefreshDesired.delete(provider.id)
          autoRefreshConfirmed.delete(provider.id)
          selectProvider(null)
          // Remove it locally and update the shared cache immediately: the config save
          // hot-reloads the plugin, and a status roundtrip here could race that reload and
          // briefly show the deleted provider again (or restore it from the old snapshot).
          providers = providers.filter((entry) => entry.id !== provider.id)
          cacheProviders()
          touch()
        } else {
          Toast.Error("Provider not deleted", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Provider not deleted", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function removeModelFlow(provider: ProviderStatus, model: ModelDetail): void {
    const key = `remove-model:${provider.id}:${model.id}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const confirmed = await Dialog.ConfirmAsync({
          title: `Delete model — ${model.id}`,
          body: `Delete custom model '${model.id}' from provider '${provider.id}' in your global OpenCode config?`,
          confirmLabel: "Delete model",
          destructive: true,
        })
        if (!confirmed) return
        if (!begin(key)) return
        const res = await callRpc<ActionResult>("removeModel", { providerID: provider.id, modelID: model.id })
        if (res?.ok) {
          Toast.Success("Model deleted", res.message ?? `Model '${model.id}' deleted.`)
          markModelRemoved(provider.id, model.id)
          // Drop the row immediately and update the shared cache: a config-save reload can
          // briefly serve a stale status containing the removed model.
          providers = providers.map((entry) => {
            if (entry.id !== provider.id) return entry
            const modelDetails = entry.modelDetails?.filter((detail) => detail.id !== model.id)
            const modelIDs = entry.modelIDs.filter((id) => id !== model.id)
            return {
              ...entry,
              ...(modelDetails !== undefined ? { modelDetails } : {}),
              modelIDs,
              models: modelIDs.length,
            }
          })
          cacheProviders()
          touch()
        } else {
          Toast.Error("Model not deleted", res?.message ?? "Request failed.")
        }
      } catch (cause) {
        Toast.Error("Model not deleted", errorText(cause))
      } finally {
        end(key)
      }
    })
  }

  function resolveSessionId(explicit?: string): string | undefined {
    if (explicit) {
      activeSessionId = explicit
      return explicit
    }
    const route = App.Route()
    if (route && typeof route.sessionId === "string" && route.sessionId.length > 0) {
      activeSessionId = route.sessionId
      return route.sessionId
    }
    return activeSessionId
  }

  function sessionThinkingFor(sessionId: string | undefined, providerID: string, modelID: string): SessionThinkingPreference | undefined {
    if (!sessionId) return undefined
    return sessionContexts.get(sessionId)?.thinkingPreferences?.find((entry) => entry.providerID === providerID && entry.modelID === modelID)
  }

  function rememberSessionThinking(sessionId: string, preference: SessionThinkingPreference): void {
    const state = sessionContexts.get(sessionId)
    const rest = (state?.thinkingPreferences ?? []).filter(
      (entry) => !(entry.providerID === preference.providerID && entry.modelID === preference.modelID),
    )
    sessionContexts.set(sessionId, {
      ...(state ?? { loading: false }),
      loading: state?.loading === true,
      thinkingPreferences: [...rest, preference],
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
          ...(info.autoCompactQueue !== undefined ? { autoCompactQueue: info.autoCompactQueue } : {}),
          ...(info.subagentAutoCompactAt !== undefined ? { subagentAutoCompactAt: info.subagentAutoCompactAt } : {}),
          ...(info.subagentAutoCompactQueue !== undefined ? { subagentAutoCompactQueue: info.subagentAutoCompactQueue } : {}),
          ...(info.usedTokens !== undefined ? { usedTokens: info.usedTokens } : {}),
          ...(info.modelID !== undefined ? { modelID: info.modelID } : {}),
          ...(info.thinkingPreferences !== undefined ? { thinkingPreferences: info.thinkingPreferences } : {}),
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
          touch()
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

  function disposeAutoCompactDropdown(): void {
    const state = autoCompactDropdown
    if (!state) return
    for (const connection of state.connections) {
      try {
        connection.Disconnect()
      } catch {
        // The editor signal is already gone after a hot reload.
      }
    }
    autoCompactDropdown = undefined
  }

  function closeAutoCompactDialog(): void {
    disposeAutoCompactDropdown()
    try {
      Dialog.Close()
    } catch {
      // The dialog may already be closed.
    }
    touch()
  }

  function autoCompactDialogDismissed(): void {
    disposeAutoCompactDropdown()
    touch()
  }

  function openAutoCompactDialog(sessionId: string): void {
    if (autoCompactDropdown?.saving) return
    if (!autoCompactDialogReady || !autoCompactMainEditor || !autoCompactSubagentEditor) {
      changeSessionAutoCompact(sessionId)
      return
    }
    const state = sessionContexts.get(sessionId)
    disposeAutoCompactDropdown()
    try {
      autoCompactMainEditor.SetText(state?.autoCompactAt !== undefined ? String(state.autoCompactAt) : "")
      autoCompactSubagentEditor.SetText(
        state?.subagentAutoCompactAt !== undefined ? String(state.subagentAutoCompactAt) : "",
      )
    } catch (cause) {
      Toast.Error("Auto-compact", errorText(cause))
      return
    }
    const dialog: AutoCompactDropdownState = {
      sessionId,
      mainEditor: autoCompactMainEditor,
      subagentEditor: autoCompactSubagentEditor,
      connections: [],
      mainQueue: state?.autoCompactQueue === true,
      subagentQueue: state?.subagentAutoCompactQueue === true,
      subagentsOpen: false,
      saving: false,
      error: "",
    }
    autoCompactDropdown = dialog
    const submit = (): void => {
      task.spawn(async () => {
        await saveAutoCompactDropdown(dialog)
      })
    }
    dialog.connections.push(dialog.mainEditor.Submitted.Connect(submit))
    dialog.connections.push(dialog.subagentEditor.Submitted.Connect(submit))
    try {
      Dialog.Open(AUTO_COMPACT_DIALOG_ID, { sessionID: sessionId })
    } catch (cause) {
      disposeAutoCompactDropdown()
      Toast.Error("Auto-compact", errorText(cause))
      return
    }
    touch()
  }

  function applySessionAutoCompactResult(
    sessionId: string,
    res: ActionResult & {
      readonly autoCompactAt?: number
      readonly autoCompactQueue?: boolean
      readonly subagentAutoCompactAt?: number
      readonly subagentAutoCompactQueue?: boolean
    },
    subagent?: { readonly tokens: number; readonly queue: boolean },
  ): void {
    const state = sessionContexts.get(sessionId)
    const next: {
      loading: boolean
      context?: number
      defaultContext?: number
      autoCompactAt?: number
      autoCompactQueue?: boolean
      subagentAutoCompactAt?: number
      subagentAutoCompactQueue?: boolean
      usedTokens?: number
      modelID?: string
      thinkingPreferences?: readonly SessionThinkingPreference[]
    } = {
      loading: state?.loading === true,
      ...(state?.context !== undefined ? { context: state.context } : {}),
      ...(state?.defaultContext !== undefined ? { defaultContext: state.defaultContext } : {}),
      ...(state?.usedTokens !== undefined ? { usedTokens: state.usedTokens } : {}),
      ...(state?.modelID !== undefined ? { modelID: state.modelID } : {}),
      ...(state?.thinkingPreferences !== undefined ? { thinkingPreferences: state.thinkingPreferences } : {}),
      ...(subagent === undefined && state?.subagentAutoCompactAt !== undefined
        ? {
            subagentAutoCompactAt: state.subagentAutoCompactAt,
            subagentAutoCompactQueue: state.subagentAutoCompactQueue === true,
          }
        : {}),
    }
    if (res.autoCompactAt !== undefined) {
      next.autoCompactAt = res.autoCompactAt
      next.autoCompactQueue = res.autoCompactQueue === true
    }
    if (subagent !== undefined) {
      if (subagent.tokens > 0) {
        next.subagentAutoCompactAt = res.subagentAutoCompactAt ?? subagent.tokens
        next.subagentAutoCompactQueue = res.subagentAutoCompactQueue ?? subagent.queue
      }
    } else if (res.subagentAutoCompactAt !== undefined) {
      next.subagentAutoCompactAt = res.subagentAutoCompactAt
      next.subagentAutoCompactQueue = res.subagentAutoCompactQueue === true
    }
    sessionContexts.set(sessionId, next)
  }

  async function saveAutoCompactDropdown(state: AutoCompactDropdownState): Promise<void> {
    if (autoCompactDropdown !== state || state.saving) return
    const tokens = parseContextInput(state.mainEditor.Text())
    if (tokens === null) {
      state.error = "Threshold: enter a token count like 100000 or 100k, or leave empty to turn auto-compact off."
      touch()
      return
    }
    const subagentTokens = parseContextInput(state.subagentEditor.Text())
    if (subagentTokens === null) {
      state.error = "Subagents: enter a token count like 100000 or 100k, or leave empty to turn subagent auto-compact off."
      touch()
      return
    }
    const queue = tokens > 0 && state.mainQueue
    const subagentQueue = subagentTokens > 0 && state.subagentQueue
    state.saving = true
    state.error = ""
    touch()
    try {
      const res = await callRpc<
        ActionResult & {
          readonly autoCompactAt?: number
          readonly autoCompactQueue?: boolean
          readonly subagentAutoCompactAt?: number
          readonly subagentAutoCompactQueue?: boolean
        }
      >("setSessionAutoCompact", {
        sessionID: state.sessionId,
        tokens,
        ...(tokens > 0 ? { queue } : {}),
        subagentTokens,
        ...(subagentTokens > 0 ? { subagentQueue } : {}),
      })
      if (res?.ok) {
        applySessionAutoCompactResult(state.sessionId, res, { tokens: subagentTokens, queue: subagentQueue })
        Toast.Success("Auto-compact updated", res.message ?? "")
        disposeAutoCompactDropdown()
        try {
          Dialog.Close()
        } catch {
          // The dialog may already be closed.
        }
        touch()
      } else {
        state.saving = false
        state.error = res?.message ?? "Request failed."
        touch()
      }
    } catch (cause) {
      state.saving = false
      state.error = errorText(cause)
      touch()
    }
  }

  function autoCompactDropdownView(view: View, sessionId: string): UiNode | null {
    const state = autoCompactDropdown
    if (!state || state.sessionId !== sessionId) return null
    const saving = state.saving
    const submit = (): void => {
      task.spawn(async () => {
        await saveAutoCompactDropdown(state)
      })
    }
    return ui.col({ key: "auto-compact-dialog", w: "full" }, [
      ui.row({ key: "auto-compact-dialog-title", w: "full", pad: 16, align: "center" }, [
        ui.text("Auto-compact", {
          size: 13,
          weight: "medium",
          lineHeight: 16,
          tracking: -0.04,
          color: "text-chrome",
        }),
      ]),
      ui.box({ w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
      ui.col({ key: "auto-compact-dialog-body", w: "full", px: 16, pt: 16, pb: 8, gap: 16 }, [
        ui.col({ key: "auto-compact-current-section", w: "full", gap: 10 }, [
          ui.text("Current session", {
            size: 13,
            weight: "medium",
            lineHeight: 16,
            color: "text-chrome",
          }),
          editProviderField(
            "auto-compact-threshold",
            "Threshold (tokens)",
            "Accepts tokens or shorthand like 100k. Leave empty to turn auto-compact off.",
            state.mainEditor,
            { placeholder: "e.g. 100000 or 100k" },
          ),
          ui.col({ key: "auto-compact-queue-group", w: "full", gap: 6 }, [
            ui.row({ key: "auto-compact-queue-row", w: "full", align: "center", justify: "between", gap: 8 }, [
              ui.col({ key: "auto-compact-queue-text", gap: 2 }, [
                ui.text("Queue", { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" }),
                ui.text("Off compacts immediately (default). On waits for the current turn to finish.", {
                  size: 11,
                  color: "text-weak",
                  wrap: true,
                }),
              ]),
              ui.switch({
                key: "auto-compact-queue-switch",
                checked: state.mainQueue,
                disabled: saving,
                onChange: view.Handler((event) => {
                  state.mainQueue = event.checked === undefined ? !state.mainQueue : event.checked
                  touch()
                }),
              }),
            ]),
          ]),
        ]),
        ui.divider(),
        ui.col({ key: "auto-compact-subagents-section", w: "full", gap: 10 }, [
          ui.frame(
            {
              key: "auto-compact-subagents-toggle",
              direction: "row",
              w: "full",
              align: "center",
              justify: "between",
              gap: 8,
              py: 6,
              onPress: view.Handler(() => {
                state.subagentsOpen = !state.subagentsOpen
                touch()
              }),
            },
            [
              ui.text("Subagents", { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" }),
              ui.icon(state.subagentsOpen ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
            ],
          ),
          ...(state.subagentsOpen
            ? [
                editProviderField(
                  "auto-compact-subagent-threshold",
                  "Threshold (tokens)",
                  "Applies only to subagents of this session. Leave empty to turn subagent auto-compact off.",
                  state.subagentEditor,
                  { placeholder: "e.g. 100000 or 100k" },
                ),
                ui.col({ key: "auto-compact-subagent-queue-group", w: "full", gap: 6 }, [
                  ui.row(
                    { key: "auto-compact-subagent-queue-row", w: "full", align: "center", justify: "between", gap: 8 },
                    [
                      ui.col({ key: "auto-compact-subagent-queue-text", gap: 2 }, [
                        ui.text("Queue", { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" }),
                        ui.text("Off compacts immediately (default). On waits for the active turn to finish.", {
                          size: 11,
                          color: "text-weak",
                          wrap: true,
                        }),
                      ]),
                      ui.switch({
                        key: "auto-compact-subagent-queue-switch",
                        checked: state.subagentQueue,
                        disabled: saving,
                        onChange: view.Handler((event) => {
                          state.subagentQueue = event.checked === undefined ? !state.subagentQueue : event.checked
                          touch()
                        }),
                      }),
                    ],
                  ),
                ]),
              ]
            : []),
        ]),
        ...(state.error
          ? [
              ui.text(state.error, {
                key: "auto-compact-dialog-error",
                size: 11,
                lineHeight: 16,
                wrap: true,
                color: "status-danger",
                role: "status",
              }),
            ]
          : []),
      ]),
      ui.row({ key: "auto-compact-dialog-footer", w: "full", pad: 16, gap: 8 }, [
        ui.spacer(),
        ui.button({
          key: "auto-compact-cancel",
          text: "Cancel",
          variant: "neutral",
          onPress: () => closeAutoCompactDialog(),
        }),
        ui.button({
          key: "auto-compact-save",
          text: saving ? "Saving..." : "Save",
          variant: "contrast",
          disabled: saving,
          onPress: submit,
        }),
      ]),
    ])
  }

  /** Fallback when host text editors are unavailable. */
  function changeSessionAutoCompact(sessionId: string, fixedValue?: string): void {
    const key = `session-auto-compact:${sessionId}`
    if (isBusy(key)) return
    task.spawn(async () => {
      try {
        const state = sessionContexts.get(sessionId)
        let raw = fixedValue
        if (raw === undefined) {
          const answer = await Dialog.PromptAsync({
            title: "Current session auto-compact threshold",
            body: "Enter tokens or shorthand like 100k. Leave empty to turn auto-compact off.",
            ...(state?.autoCompactAt !== undefined ? { initial: String(state.autoCompactAt) } : {}),
            placeholder: "e.g. 100000 or 100k",
            confirmLabel: "Next",
          })
          if (answer === null) return
          raw = answer
        }
        const tokens = parseContextInput(raw ?? "")
        if (tokens === null) {
          Toast.Error("Setting not saved", "Enter a token count like 100000 or 100k, or leave empty to turn auto-compact off.")
          return
        }
        let queue = false
        if (tokens > 0) {
          const pick = await Dialog.SelectAsync({
            title: "Current session auto-compact — Queue",
            body: "Choose how auto-compact runs when the threshold is reached.",
            options: [
              { value: "direct", label: "Send without queue", description: "Compact immediately (default)" },
              { value: "queue", label: "Queue", description: "Wait for the current turn to finish" },
            ],
            value: state?.autoCompactQueue === true ? "queue" : "direct",
          })
          if (pick !== "direct" && pick !== "queue") return
          queue = pick === "queue"
        }
        const subagentAnswer = await Dialog.PromptAsync({
          title: "Subagents auto-compact — Threshold",
          body: "Enter tokens or shorthand like 100k. Leave empty to turn subagent auto-compact off.",
          ...(state?.subagentAutoCompactAt !== undefined ? { initial: String(state.subagentAutoCompactAt) } : {}),
          placeholder: "e.g. 100000 or 100k",
          confirmLabel: "Save",
        })
        if (subagentAnswer === null) return
        const subagentTokens = parseContextInput(subagentAnswer)
        if (subagentTokens === null) {
          Toast.Error("Setting not saved", "Enter a token count like 100000 or 100k, or leave empty to turn subagent auto-compact off.")
          return
        }
        let subagentQueue = false
        if (subagentTokens > 0) {
          const pick = await Dialog.SelectAsync({
            title: "Subagents auto-compact — Queue",
            body: "Choose how subagent auto-compact runs when the threshold is reached.",
            options: [
              { value: "direct", label: "Send without queue", description: "Compact subagents immediately (default)" },
              { value: "queue", label: "Queue", description: "Wait for the active turn to finish" },
            ],
            value: state?.subagentAutoCompactQueue === true ? "queue" : "direct",
          })
          if (pick !== "direct" && pick !== "queue") return
          subagentQueue = pick === "queue"
        }
        if (!begin(key)) return
        const res = await callRpc<
          ActionResult & {
            readonly autoCompactAt?: number
            readonly autoCompactQueue?: boolean
            readonly subagentAutoCompactAt?: number
            readonly subagentAutoCompactQueue?: boolean
          }
        >("setSessionAutoCompact", {
          sessionID: sessionId,
          tokens,
          ...(tokens > 0 ? { queue } : {}),
          subagentTokens,
          ...(subagentTokens > 0 ? { subagentQueue } : {}),
        })
        if (res?.ok) {
          applySessionAutoCompactResult(sessionId, res, { tokens: subagentTokens, queue: subagentQueue })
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
    const editing = isBusy(`edit-account:${provider.id}:${account.id}`) || isEditingAccount(provider.id, account.id)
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
        ...(!isEnv && account.method === "key"
          ? [
              ui.iconButton({
                key: `edit-account-${provider.id}-${account.id}`,
                icon: "edit",
                label: `Edit account ${account.label}`,
                help: editing ? "Saving..." : "Edit account",
                variant: "ghost",
                size: "small",
                disabled: editing,
                onPress: view.Handler(() => editAccountFlow(provider, account)),
              }),
            ]
          : []),
        ...(!isEnv
          ? [
              ui.iconButton({
                key: `delete-account-${provider.id}-${account.id}`,
                icon: "trash",
                label: `Delete account ${account.label}`,
                help: removing ? "Deleting..." : "Delete account",
                variant: "ghost",
                size: "small",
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
      const deleting = isBusy(`remove-provider:${provider.id}`)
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
            ...(provider.name && provider.name !== provider.id
              ? [ui.text(provider.name, { size: 11, color: "text-base", truncate: true })]
              : []),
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
          ui.iconButton({
            key: `edit-${provider.id}`,
            icon: "edit",
            label: `Edit provider ${provider.id}`,
            help: isEditingProvider(provider.id) ? "Saving..." : "Edit provider",
            variant: "ghost",
            size: "small",
            disabled: isEditingProvider(provider.id),
            onPress: view.Handler(() => openEditProvider(provider)),
          }),
          ui.iconButton({
            key: `delete-${provider.id}`,
            icon: "trash",
            label: `Delete provider ${provider.id}`,
            help: deleting ? "Deleting provider..." : "Delete provider",
            variant: "ghost",
            size: "small",
            disabled: deleting,
            onPress: view.Handler(() => removeProviderFlow(provider)),
          }),
          ui.iconButton({
            key: `open-${provider.id}`,
            icon: "settings-gear",
            label: `Open provider ${provider.id}`,
            help: "Open provider",
            variant: "ghost",
            size: "small",
            onPress: open,
          }),
        ],
      )
    })
  }

  function modelRow(view: View, provider: ProviderStatus, model: ModelDetail, sessionId?: string): UiNode {
    const meta: string[] = []
    const effectiveInput = model.inputLimit ?? model.context
    if (effectiveInput !== undefined) meta.push(`max input ${effectiveInput}`)
    if (model.output !== undefined) meta.push(`max output ${model.output}`)
    if (model.input && model.input.length > 0) meta.push(`modalities ${model.input.join(", ")}`)
    meta.push(model.tools ? "tools" : "no tools")
    if (model.reasoning) meta.push("reasoning")
    const type = model.type ?? "chat"
    const badges: UiNode[] = []
    const custom = model.source === "custom"
    if (custom) badges.push(ui.badge({ text: "custom", variant: "neutral" }))
    if (type !== "chat") badges.push(ui.badge({ text: type, variant: "neutral" }))
    if (model.thinking) badges.push(ui.badge({ text: "thinking", variant: "accent" }))
    const deletingModel = isBusy(`remove-model:${provider.id}:${model.id}`)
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
        ui.iconButton({
          key: `model-settings-${provider.id}-${model.id}`,
          icon: "settings-gear",
          label: `Model settings ${model.id}`,
          help: "Model settings",
          variant: "ghost",
          size: "small",
          disabled: isBusy(`limit:${provider.id}:${model.id}`),
          onPress: view.Handler(() => openModelSettings(provider, model, sessionId)),
        }),
        ...(custom
          ? [
              ui.iconButton({
                key: `delete-model-${provider.id}-${model.id}`,
                icon: "trash",
                label: `Delete model ${model.id}`,
                help: deletingModel ? "Deleting model..." : "Delete custom model",
                variant: "ghost",
                size: "small",
                disabled: deletingModel,
                onPress: view.Handler(() => removeModelFlow(provider, model)),
              }),
            ]
          : []),
      ],
    )
  }

  function detailView(view: View, provider: ProviderStatus, sessionId?: string): UiNode {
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
    const addingAccount =
      isBusy(`add-account:${provider.id}`) ||
      (addAccountDialog?.providerID === provider.id && addAccountDialog.saving === true)
    const refreshLabel = refreshing ? "Refreshing..." : "Refresh models"
    const accounts = Array.isArray(provider.accounts) ? provider.accounts : []
    const deleting = isBusy(`remove-provider:${provider.id}`)
    return ui.col({ w: "full", gap: 10 }, [
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.button({ text: "Back", size: "small", variant: "ghost", icon: "arrow-left", onPress: back }),
        ui.text(provider.id, { size: 17, weight: "semibold", color: "text-strong" }),
        ...badges,
      ]),
      ...(provider.name && provider.name !== provider.id
        ? [ui.text(provider.name, { size: 13, color: "text-base", wrap: true })]
        : []),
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
        ui.iconButton({
          key: `edit-provider-${provider.id}`,
          icon: "edit",
          label: "Edit provider",
          help: isEditingProvider(provider.id) ? "Saving..." : "Edit provider",
          variant: "ghost",
          size: "small",
          disabled: isEditingProvider(provider.id),
          onPress: view.Handler(() => openEditProvider(provider)),
        }),
        ui.iconButton({
          key: `delete-provider-${provider.id}`,
          icon: "trash",
          label: "Delete provider",
          help: deleting ? "Deleting..." : "Delete provider",
          variant: "ghost",
          size: "small",
          disabled: deleting,
          onPress: view.Handler(() => removeProviderFlow(provider)),
        }),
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
          onPress: view.Handler(() => addModelsFlow(provider, sessionId)),
        }),
        ui.row({ align: "center", gap: 6 }, [
          ui.text("Auto refresh (5h)", { size: 12, color: "text-base" }),
          ui.switch({
            checked: provider.autoRefresh === true,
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
        : [ui.col({ w: "full", gap: 6 }, models.map((model) => modelRow(view, provider, model, sessionId)))]),
    ])
  }

  function currentSessionId(): string | undefined {
    try {
      const route = App.Route()
      if (route && typeof route.sessionId === "string" && route.sessionId.length > 0) {
        activeSessionId = route.sessionId
        return route.sessionId
      }
    } catch {
      // Fall through to the last remembered session.
    }
    return activeSessionId
  }

  // Settings pages are not session routes, but the host keeps the previous sessionId out of
  // RouteInfo there; remember the last active chat so Settings+ can still control its auto-compact.
  try {
    const initialRoute = App.Route()
    if (initialRoute && typeof initialRoute.sessionId === "string" && initialRoute.sessionId.length > 0) {
      activeSessionId = initialRoute.sessionId
    }
  } catch {
    // Route is optional on older hosts.
  }
  try {
    if (App.RouteChanged && typeof App.RouteChanged.Connect === "function") {
      App.RouteChanged.Connect((route: { readonly sessionId?: string } | undefined) => {
        if (route && typeof route.sessionId === "string" && route.sessionId.length > 0) activeSessionId = route.sessionId
      })
    }
  } catch {
    // RouteChanged is optional on older hosts.
  }

  function settingsPlusPage(view: View): UiNode {
    const saving = isBusy("request-timeout")
    return ui.col({ key: "settings-plus-page", w: "full", gap: 16 }, [
      ui.settingsList({ key: "settings-plus-list" }, [
        ui.settingsRow(
          {
            key: "request-timeout-row",
            id: "request-timeout",
            title: "Provider request timeout",
            description: `Whole-request timeout for managed providers: ${requestTimeoutSeconds}s (OpenCode settings.timeout). Providers with their own settings.timeout keep it.`,
          },
          ui.button({
            text: saving ? "Saving..." : `Change (${requestTimeoutSeconds}s)`,
            size: "small",
            variant: "outline",
            disabled: saving,
            onPress: view.Handler(() => changeRequestTimeout()),
          }),
        ),
      ]),
    ])
  }

  function buildPanel(view: View, explicitSessionId: string | undefined, inSettings: boolean): UiNode {
    const sessionId = resolveSessionId(explicitSessionId)
    if (sessionId) ensureSessionContext(sessionId)
    const header = ui.row({ w: "full", align: "center", justify: "end", gap: 6, wrap: true }, [
      ui.button({
        text: "Add provider",
        size: "small",
        variant: "primary",
        icon: "plus",
        disabled: isBusy("add-provider") || addProviderDialog?.saving === true,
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

    const current = selected ? providers.find((provider) => provider.id === selected) : undefined
    if (loading) {
      body.push(ui.text("Loading providers...", { size: 12, color: "text-weak" }))
    } else if (current) {
      body.push(detailView(view, current, sessionId))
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

    if (inSettings) {
      // Settings pages scroll themselves: no fixed-height/scroll root here, or the whole
      // page collapses to zero height and only the host's title remains visible.
      return ui.col({ key: "providers-plus-settings", w: "full", gap: 12 }, [header, ui.divider(), ...body])
    }
    // `grow: 1` + `minH: 0` lets this column take the side panel's bounded height so
    // `scrollY` actually scrolls the provider/model list instead of expanding.
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 10, pad: 14, fill: "bg-base", scrollY: true }, [
      header,
      ui.divider(),
      ...body,
    ])
  }

  function safeNode(fallbackLabel: string, build: () => UiNode | null): UiNode | null {
    try {
      return build()
    } catch (cause) {
      console.error(`${fallbackLabel}:`, cause)
      const message = cause instanceof Error ? cause.message : String(cause)
      try {
        return ui.settingsList({ key: `error-${fallbackLabel}`, title: fallbackLabel }, [
          ui.settingsRow({ id: `error-row-${fallbackLabel}`, title: "This panel failed to render", description: message }, ui.text("Error", { size: 11, color: "status-danger" })),
        ])
      } catch {
        try {
          return ui.text(`${fallbackLabel}: ${message}`, { size: 12, color: "status-danger", wrap: true })
        } catch {
          return null
        }
      }
    }
  }

  const render = (view: View, sessionId: string | undefined, inSettings: boolean) =>
    safeNode("Providers+", () => {
      let sid: string | undefined
      try {
        sid = resolveSessionId(sessionId)
      } catch {
        sid = sessionId
      }
      return view.Memo(
        inSettings ? "providers-plus-settings" : "providers-plus",
        `${changed.Version()}:${inSettings ? 1 : 0}:${loading}:${selected ?? ""}:${[...busyKeys].sort().join(",")}:${error}:${sid ?? ""}:${providers
          .map((provider) => `${provider.id}:${provider.name ?? ""}:${provider.baseURL}:${provider.models}:${provider.autoRefresh === true}:${provider.pending === true}:${provider.lastError ?? ""}:${(provider.accounts ?? []).map((account) => `${account.id}:${account.label}:${account.active ? 1 : 0}`).join(",")}`)
          .join("|")}`,
        () => buildPanel(view, sid, inSettings),
      )
    })

  const renderSettings = (view: View) =>
    safeNode("Settings+", () =>
      view.Memo(
        "settings-plus",
        `${changed.Version()}:${requestTimeoutSeconds}:${[...busyKeys].sort().join(",")}`,
        () => settingsPlusPage(view),
      ),
    )

  const register = (label: string, add: () => void): void => {
    try {
      add()
    } catch (cause) {
      console.error(`opencode_fc_additionals GUI: ${label} failed:`, cause)
    }
  }

  register("panel", () =>
    ctx.AddPanel({
      id: "providers",
      title: "Providers+",
      description: "Manage dynamic providers and models",
      icon: "providers",
      order: 20,
      mobile: { title: "Providers+", order: 20, kind: "tab", icon: "providers" },
      render: (view, props) => render(view, typeof props?.sessionId === "string" ? props.sessionId : undefined, false),
    }),
  )

  register("settings page providers", () =>
    ctx.AddSettingsPage({
      id: "providers",
      title: "Providers+",
      description: "opencode_fc_additionals: dynamic providers, models and refreshes",
      icon: "providers",
      render: (view) => render(view, undefined, true),
    }),
  )

  register("settings page settings-plus", () =>
    ctx.AddSettingsPage({
      id: "settings-plus",
      title: "Settings+",
      description: "opencode_fc_additionals settings",
      entries: [
        { id: "request-timeout", title: "Provider request timeout", description: "Whole-request timeout for managed providers", keywords: "timeout request provider" },
      ],
      render: (view) => renderSettings(view),
    }),
  )

  // Auto-compact lives in OpenCode's own composer area: the `composer.before` slot renders
  // directly above the writing box (left aligned), available since GUI contract 1.22.
  try {
    if (typeof ctx.AddSlot === "function") {
      ctx.AddSlot({
        id: "session-auto-compact",
        at: "composer.before",
        order: 20,
        render: (view: View, props: { sessionId?: string; draft?: boolean }) => {
          if (props?.draft === true) return null
          const sid = typeof props?.sessionId === "string" && props.sessionId.length > 0 ? props.sessionId : undefined
          if (!sid) return null
          activeSessionId = sid
          ensureSessionContext(sid)
          const state = sessionContexts.get(sid)
          return safeNode("Auto-compact", () =>
            view.Memo(
              "composer-before-auto-compact",
              `${changed.Version()}:${sid}:${state?.loading === true ? 1 : 0}:${state?.autoCompactAt ?? ""}`,
              () => {
                const threshold = state?.autoCompactAt
                return (
                  // OpenCode's own small neutral button; the transparent row plus spacer keeps it
                  // content-sized on the left instead of stretching across the composer width.
                  ui.col({ key: `auto-compact-wrap-${sid}`, w: "full", gap: 8 }, [
                    ui.row({ key: `auto-compact-row-${sid}`, w: "full", align: "center", gap: 6 }, [
                      ui.button({
                        key: `auto-compact-${sid}`,
                        text: `Auto-compact · ${threshold !== undefined ? formatTokenCount(threshold) : "Off"}`,
                        size: "small",
                        variant: "neutral",
                        help: "Change this chat's auto-compact settings",
                        onPress: view.Handler(() => openAutoCompactDialog(sid)),
                      }),
                      ui.spacer(),
                    ]),
                  ])
                )
              },
            ),
          )
        },
      })
    }
  } catch {
    // Composer slots are optional on older hosts; TUI /session-context still works.
  }

  register("dialog edit-provider", () => {
    if (typeof ctx.AddDialog !== "function" || !editIdEditor || !editNameEditor || !editUrlEditor) return
    ctx.AddDialog({
      id: EDIT_DIALOG_ID,
      title: "Edit provider",
      size: "normal",
      render: (view: View) =>
        safeNode("Edit provider", () =>
          view.Memo(
            "edit-provider-dialog",
            `${changed.Version()}|${editIdEditor?.Version() ?? 0}|${editNameEditor?.Version() ?? 0}|${editUrlEditor?.Version() ?? 0}|${editDialog?.saving === true ? 1 : 0}|${editDialog?.error ?? ""}`,
            () => editProviderDialog(view),
          ),
        ),
      onDismiss: () => editDialogDismissed(),
    })
    editDialogReady = true
  })

  register("dialog edit-account", () => {
    if (typeof ctx.AddDialog !== "function" || !accountLabelEditor || !accountKeyEditor || !accountMaskEditor) return
    ctx.AddDialog({
      id: EDIT_ACCOUNT_DIALOG_ID,
      title: "Edit account",
      size: "normal",
      render: (view: View) =>
        safeNode("Edit account", () =>
          view.Memo(
            "edit-account-dialog",
            `${changed.Version()}|${accountLabelEditor?.Version() ?? 0}|${accountKeyEditor?.Version() ?? 0}|${accountMaskEditor?.Version() ?? 0}|${accountDialog?.saving === true ? 1 : 0}|${accountDialog?.error ?? ""}|${accountDialog?.keyShown === true ? 1 : 0}|${accountDialog?.loadingKey === true ? 1 : 0}`,
            () => editAccountDialog(view),
          ),
        ),
      onDismiss: () => accountDialogDismissed(),
    })
    accountDialogReady = true
  })

  register("dialog add-account", () => {
    if (
      typeof ctx.AddDialog !== "function" ||
      !addAccountLabelEditor ||
      !addAccountKeyEditor ||
      !addAccountMaskEditor
    ) {
      return
    }
    ctx.AddDialog({
      id: ADD_ACCOUNT_DIALOG_ID,
      title: "Add account",
      size: "normal",
      render: (view: View) =>
        safeNode("Add account", () =>
          view.Memo(
            "add-account-dialog",
            `${changed.Version()}|${addAccountLabelEditor?.Version() ?? 0}|${addAccountKeyEditor?.Version() ?? 0}|${addAccountMaskEditor?.Version() ?? 0}|${addAccountDialog?.saving === true ? 1 : 0}|${addAccountDialog?.error ?? ""}|${addAccountDialog?.keyShown === true ? 1 : 0}`,
            () => addAccountDialogView(view),
          ),
        ),
      onDismiss: () => addAccountDialogDismissed(),
    })
    addAccountDialogReady = true
  })

  register("dialog add-provider", () => {
    if (
      typeof ctx.AddDialog !== "function" ||
      !addProviderIdEditor ||
      !addProviderNameEditor ||
      !addProviderUrlEditor ||
      !addProviderKeyEditor ||
      !addProviderMaskEditor
    ) {
      return
    }
    ctx.AddDialog({
      id: ADD_PROVIDER_DIALOG_ID,
      title: "Add provider",
      size: "normal",
      render: (view: View) =>
        safeNode("Add provider", () =>
          view.Memo(
            "add-provider-dialog",
            `${changed.Version()}|${addProviderIdEditor?.Version() ?? 0}|${addProviderNameEditor?.Version() ?? 0}|${addProviderUrlEditor?.Version() ?? 0}|${addProviderKeyEditor?.Version() ?? 0}|${addProviderMaskEditor?.Version() ?? 0}|${addProviderDialog?.saving === true ? 1 : 0}|${addProviderDialog?.error ?? ""}|${addProviderDialog?.keyShown === true ? 1 : 0}|${addProviderDialog?.apiStyle ?? ""}`,
            () => addProviderDialogView(view),
          ),
        ),
      onDismiss: () => addProviderDialogDismissed(),
    })
    addProviderDialogReady = true
  })

  register("dialog session-auto-compact", () => {
    if (typeof ctx.AddDialog !== "function" || !autoCompactMainEditor || !autoCompactSubagentEditor) return
    ctx.AddDialog({
      id: AUTO_COMPACT_DIALOG_ID,
      title: "Auto-compact",
      size: "normal",
      render: (view: View) =>
        safeNode("Auto-compact", () =>
          view.Memo(
            "session-auto-compact-dialog",
            `${changed.Version()}|${autoCompactMainEditor?.Version() ?? 0}|${autoCompactSubagentEditor?.Version() ?? 0}|${autoCompactDropdown?.sessionId ?? ""}|${autoCompactDropdown?.subagentsOpen === true ? 1 : 0}|${autoCompactDropdown?.mainQueue === true ? 1 : 0}|${autoCompactDropdown?.subagentQueue === true ? 1 : 0}|${autoCompactDropdown?.saving === true ? 1 : 0}|${autoCompactDropdown?.error ?? ""}`,
            () => (autoCompactDropdown ? autoCompactDropdownView(view, autoCompactDropdown.sessionId) : null),
          ),
        ),
      onDismiss: () => autoCompactDialogDismissed(),
    })
    autoCompactDialogReady = true
  })

  register("command open", () =>
    ctx.AddCommand({
      id: "open",
      title: "Providers+: providers & models",
      description:
        "opencode_fc_additionals: manage providers and models, add model IDs, refresh",
      keywords: "opencode_fc_additionals providers models refresh",
      group: "opencode_fc_additionals",
      slash: { name: "providers" },
      run: () => openProviders(),
    }),
  )

  register("command open-settings", () =>
    ctx.AddCommand({
      id: "open-settings",
      title: "Settings+ - opencode_fc_additionals settings",
      description: "opencode_fc_additionals: provider request timeout and shared settings",
      keywords: "opencode_fc_additionals settings timeout",
      group: "opencode_fc_additionals",
      slash: { name: "settings-plus" },
      run: () => Layout.OpenSettings("settings-plus"),
    }),
  )

  register("titlebar", () =>
    ctx.AddTitlebarItem({
      id: "open-providers",
      alwaysInTitlebar: true,
      show: () => ({ icon: "providers", label: "Providers+", busy: busyKeys.size > 0 }),
      run: () => openProviders(),
    }),
  )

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
