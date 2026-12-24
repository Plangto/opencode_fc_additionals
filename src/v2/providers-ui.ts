import type { RGBA } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal } from "solid-js"
import { errorMessage, rpcApi, type Context, type ProvidersApi } from "./client.js"
import { runAccounts, runAddModel, runAddProvider, runEditProvider, runModelSettings, runRemoveModel, runRemoveProvider } from "./flows.js"
import type { ModelDetail, ProviderStatus } from "./rpc.js"

/**
 * opencode_fc_additionals / Providers+: a clickable dialog listing the configured
 * providers with an always-present add-provider action and refresh-all, a detail view per
 * provider with every model's full ID/metadata/thinking support, per-provider actions, and
 * a thinking/effort picker that saves the default thinking level per provider/model.
 * OpenCode stores per-chat thinking choices on the session variant, so this only sets
 * the model's default for new chats. Uses @opentui/solid
 * intrinsics only, so it runs on the host's OpenTUI runtime (no host-internal components).
 *
 * Reactivity note: the view is built with explicit `jsx()` calls whose dynamic parts are
 * getter props (`get children() { ... }`). A plain JSX transform would evaluate props once,
 * freezing the dialog; getters keep every read inside the host's render effects, exactly
 * like OpenCode's own compiled TUI plugins.
 */

type ActionID = "edit" | "add-model" | "remove-model" | "auto" | "reload" | "accounts" | "delete" | "back"

export type Row =
  | { readonly kind: "add-provider" }
  | { readonly kind: "refresh-all" }
  | { readonly kind: "provider"; readonly id: string }
  | { readonly kind: "action"; readonly id: ActionID }
  | { readonly kind: "model"; readonly id: string }
  | { readonly kind: "thinking"; readonly id: "on" | "off"; readonly effort?: string }
  | { readonly kind: "thinking-back" }

export type ProvidersView = "list" | "detail" | "thinking"

export interface ProvidersModelOptions {
  /** Reopens the dialog fresh after a wizard flow replaced it. */
  readonly onReopen?: (select?: string) => void
  readonly select?: string
  readonly api?: ProvidersApi
  /** Current chat session; thinking choices are saved per session for this ID. */
  readonly sessionId?: string
}

export interface ProvidersModel {
  readonly providers: () => readonly ProviderStatus[]
  readonly view: () => ProvidersView
  readonly selected: () => string | undefined
  readonly selectedModel: () => string | undefined
  readonly cursor: () => number
  readonly rows: () => readonly Row[]
  /** First active action key, or undefined when idle (kept for existing callers). */
  readonly busy: () => string | undefined
  /** Whether one specific action/button key is currently running. */
  readonly isBusy: (key: string) => boolean
  readonly loaded: () => boolean
  readonly selectedProvider: () => ProviderStatus | undefined
  readonly selectedModelDetail: () => ModelDetail | undefined
  readonly reload: (select?: string) => Promise<void>
  readonly move: (delta: number) => void
  readonly activate: (index: number) => void
  readonly open: (id: string) => void
  readonly back: () => void
  readonly close: () => void
  readonly toggleAutoRefresh: () => Promise<void>
  readonly reloadProvider: () => Promise<void>
  readonly refreshAll: () => Promise<void>
  readonly addProvider: () => Promise<void>
  readonly editProvider: () => Promise<void>
  readonly addModels: () => Promise<void>
  readonly manageAccounts: () => Promise<void>
  readonly removeModel: () => Promise<void>
  readonly removeProvider: () => Promise<void>
  readonly modelSettings: (modelID: string) => Promise<void>
  readonly openThinking: (modelID: string) => void
  readonly setThinking: (enabled: boolean, effort?: string) => Promise<void>
  readonly bindKeys: () => void
}

function modelsOf(provider: ProviderStatus | undefined): readonly ModelDetail[] {
  if (provider === undefined) return []
  if (provider.modelDetails !== undefined && provider.modelDetails.length > 0) return provider.modelDetails
  return provider.modelIDs.map((id) => ({ id, name: id }))
}

function withPreference(provider: ProviderStatus, modelID: string, preference: ModelDetail["preference"]): ProviderStatus {
  const details = modelsOf(provider).map((detail) => (detail.id === modelID ? { ...detail, preference } : detail))
  return { ...provider, modelDetails: details }
}

export function createProvidersModel(ctx: Context, options: ProvidersModelOptions = {}): ProvidersModel {
  const api = options.api ?? rpcApi(ctx)
  const [providers, setProviders] = createSignal<readonly ProviderStatus[]>([])
  const [view, setView] = createSignal<ProvidersView>(options.select ? "detail" : "list")
  const [selected, setSelected] = createSignal<string | undefined>(options.select)
  const [selectedModel, setSelectedModel] = createSignal<string | undefined>()
  const [cursor, setCursor] = createSignal(0)
  const [busyKeys, setBusyKeys] = createSignal<ReadonlySet<string>>(new Set())
  const [loaded, setLoaded] = createSignal(false)
  const isBusy = (key: string): boolean => busyKeys().has(key)
  const busy = (): string | undefined => {
    const first = busyKeys().values().next()
    return first.done ? undefined : first.value
  }
  function begin(key: string): boolean {
    if (busyKeys().has(key)) return false
    setBusyKeys((current) => new Set(current).add(key))
    return true
  }
  function end(key: string): void {
    setBusyKeys((current) => {
      if (!current.has(key)) return current
      const next = new Set(current)
      next.delete(key)
      return next
    })
  }

  const toast = ctx.ui.toast.show.bind(ctx.ui.toast)
  const toastError = (title: string, error: unknown) => toast({ title, message: errorMessage(error), variant: "error" })

  const selectedProvider = () => providers().find((provider) => provider.id === selected())
  const selectedModelDetail = () => modelsOf(selectedProvider()).find((detail) => detail.id === selectedModel())

  function thinkingChoices(detail: ModelDetail | undefined): Row[] {
    const support = detail?.thinking
    if (support === undefined) return []
    const result: Row[] = []
    const canDisable = support.toggle || support.efforts.includes("none") || support.efforts.length === 0
    if (canDisable) result.push({ kind: "thinking", id: "off" })
    const levels = support.efforts.filter((effort) => effort !== "none")
    for (const effort of levels) result.push({ kind: "thinking", id: "on", effort })
    if (levels.length === 0 && support.toggle) result.push({ kind: "thinking", id: "on" })
    return result
  }

  // Plain getters (not createMemo): they are read inside the view's render effects, where
  // signals are tracked, and stay correct when no reactive owner exists.
  const rows = (): readonly Row[] => {
    if (view() === "list") {
      return [
        { kind: "add-provider" },
        { kind: "refresh-all" },
        ...providers().map((provider) => ({ kind: "provider" as const, id: provider.id })),
      ]
    }
    if (view() === "detail") {
      return [
        { kind: "action", id: "edit" },
        { kind: "action", id: "add-model" },
        { kind: "action", id: "remove-model" },
        { kind: "action", id: "auto" },
        { kind: "action", id: "reload" },
        { kind: "action", id: "accounts" },
        { kind: "action", id: "delete" },
        { kind: "action", id: "back" },
        ...modelsOf(selectedProvider()).map((detail) => ({ kind: "model" as const, id: detail.id })),
      ]
    }
    return [...thinkingChoices(selectedModelDetail()), { kind: "thinking-back" }]
  }

  function currentThinkingIndex(): number {
    const detail = selectedModelDetail()
    const preference = detail?.preference
    const list = rows()
    if (preference === undefined) return 0
    const match = list.findIndex((row) => {
      if (row.kind !== "thinking") return false
      if (!preference.enabled) return row.id === "off" || (row.id === "on" && row.effort === "none")
      return row.id === "on" && row.effort === preference.effort
    })
    if (match >= 0) return match
    if (!preference.enabled || preference.effort === "none") {
      const off = list.findIndex((row) => row.kind === "thinking" && row.id === "off")
      if (off >= 0) return off
    }
    return 0
  }

  async function reload(select?: string): Promise<void> {
    try {
      let list = await api.status()
      if (options.sessionId) {
        try {
          const info = await api.getSessionContext({ sessionID: options.sessionId })
          const prefs = info.thinkingPreferences ?? []
          list = list.map((provider) => ({
            ...provider,
            ...(provider.modelDetails
              ? {
                  modelDetails: provider.modelDetails.map((detail) => {
                    const pref = prefs.find((entry) => entry.providerID === provider.id && entry.modelID === detail.id)
                    const { preference: _previous, ...rest } = detail
                    return pref
                      ? { ...rest, preference: { enabled: pref.enabled, ...(pref.effort !== undefined ? { effort: pref.effort } : {}) } }
                      : rest
                  }),
                }
              : {}),
          }))
        } catch {
          // Without the session lookup, keep the provider snapshot as-is.
        }
      } else {
        // Thinking is per session, never a global default shown as if it applied to this chat.
        list = list.map((provider) => ({
          ...provider,
          ...(provider.modelDetails
            ? {
                modelDetails: provider.modelDetails.map((detail) => {
                  const { preference: _previous, ...rest } = detail
                  return rest
                }),
              }
            : {}),
        }))
      }
      setProviders(list)
      setLoaded(true)
      if (select !== undefined) {
        setSelected(select)
        setView("detail")
        setSelectedModel(undefined)
        setCursor(0)
      }
    } catch (error) {
      setLoaded(true)
      toastError("Providers+ failed", error)
    }
  }

  function move(delta: number): void {
    const count = rows().length
    if (count === 0) return
    setCursor((current) => Math.max(0, Math.min(count - 1, current + delta)))
  }

  function open(id: string): void {
    setSelected(id)
    setView("detail")
    setSelectedModel(undefined)
    setCursor(0)
  }

  function back(): void {
    if (view() === "thinking") {
      const modelID = selectedModel()
      setView("detail")
      setSelectedModel(undefined)
      const index = rows().findIndex((row) => row.kind === "model" && row.id === modelID)
      setCursor(index >= 0 ? index : 0)
      return
    }
    if (view() === "detail") {
      setView("list")
      setSelected(undefined)
      setSelectedModel(undefined)
      setCursor(0)
      return
    }
    setView("list")
  }

  function close(): void {
    try {
      ctx.ui.dialog.clear()
    } catch {
      // The dialog may already be gone.
    }
  }

  function openThinking(modelID: string): void {
    const detail = modelsOf(selectedProvider()).find((entry) => entry.id === modelID)
    if (detail === undefined) return
    toast({
      title: "Thinking in model picker",
      message: `Pick the thinking level for '${selected() ?? ""}/${modelID}' in OpenCode's own model picker; it is saved per chat.`,
      variant: "info",
      duration: 5000,
    })
  }

  function activate(index: number): void {
    const row = rows()[index]
    if (row === undefined) return
    if (row.kind === "provider") {
      open(row.id)
      return
    }
    if (row.kind === "model") {
      const key = `limit:${selected() ?? ""}:${row.id}`
      if (!isBusy(key)) void modelSettings(row.id)
      return
    }
    if (row.kind === "thinking-back") {
      back()
      return
    }
    if (row.kind === "add-provider") {
      if (!isBusy("add-provider")) void addProvider()
      return
    }
    if (row.kind === "refresh-all") {
      if (!isBusy("refresh-all")) void refreshAll()
      return
    }
    if (row.kind === "thinking") {
      const key = `thinking:${selected() ?? ""}:${selectedModel() ?? ""}`
      if (isBusy(key)) return
      void setThinking(row.id === "on", row.effort)
      return
    }
    if (row.kind !== "action") return
    if (row.id === "back") {
      back()
      return
    }
    const providerID = selected() ?? ""
    if (row.id === "edit") {
      if (!isBusy(`edit:${providerID}`)) void editProvider()
    } else if (row.id === "add-model") {
      if (!isBusy(`add-model:${providerID}`)) void addModels()
    } else if (row.id === "remove-model") {
      if (!isBusy(`remove-model:${providerID}`)) void removeModel()
    } else if (row.id === "auto") {
      if (!isBusy(`auto:${providerID}`)) void toggleAutoRefresh()
    } else if (row.id === "reload") {
      if (!isBusy(`reload:${providerID}`)) void reloadProvider()
    } else if (row.id === "accounts") {
      if (!isBusy(`accounts:${providerID}`)) void manageAccounts()
    } else if (row.id === "delete") {
      if (!isBusy(`delete:${providerID}`)) void removeProvider()
    }
  }

  async function addProvider(): Promise<void> {
    close()
    await runAddProvider(ctx)
    options.onReopen?.()
  }

  async function editProvider(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    const key = `edit:${id}`
    if (!begin(key)) return
    close()
    let next: string | undefined
    try {
      next = await runEditProvider(ctx, id)
    } finally {
      end(key)
    }
    options.onReopen?.(next ?? id)
  }

  async function addModels(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    close()
    await runAddModel(ctx, id)
    options.onReopen?.(id)
  }

  async function manageAccounts(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    const key = `accounts:${id}`
    if (!begin(key)) return
    close()
    try {
      await runAccounts(ctx, id)
    } finally {
      end(key)
    }
    options.onReopen?.(id)
  }

  async function removeModel(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    const key = `remove-model:${id}`
    if (!begin(key)) return
    close()
    try {
      await runRemoveModel(ctx, id)
    } finally {
      end(key)
    }
    options.onReopen?.(id)
  }

  async function removeProvider(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    const key = `delete:${id}`
    if (!begin(key)) return
    close()
    let removed = false
    try {
      removed = await runRemoveProvider(ctx, id)
    } finally {
      end(key)
    }
    options.onReopen?.(removed ? undefined : id)
  }

  async function modelSettings(modelID: string): Promise<void> {
    const provider = selectedProvider()
    if (provider === undefined) return
    const id = provider.id
    const key = `limit:${id}:${modelID}`
    if (!begin(key)) return
    const detail = modelsOf(provider).find((entry) => entry.id === modelID)
    close()
    try {
      await runModelSettings(ctx, id, modelID, detail)
    } finally {
      end(key)
    }
    options.onReopen?.(id)
  }

  async function toggleAutoRefresh(): Promise<void> {
    const provider = selectedProvider()
    if (provider === undefined) return
    const key = `auto:${provider.id}`
    if (!begin(key)) return
    const enabled = provider.autoRefresh !== true
    const apply = (value: boolean) =>
      setProviders((list) => list.map((entry) => (entry.id === provider.id ? { ...entry, autoRefresh: value || undefined } : entry)))
    // Flip the state immediately so the row responds on the same frame; the RPC only confirms it.
    apply(enabled)
    try {
      const result = await api.setAutoRefresh({ providerID: provider.id, enabled })
      if (!result.ok) {
        apply(provider.autoRefresh === true)
        toast({ title: "Auto refresh failed", message: result.message, variant: "error", duration: 8000 })
        return
      }
      if (result.enabled !== enabled) apply(result.enabled)
      toast({ message: result.message, variant: result.persisted ? "success" : "warning", duration: result.persisted ? 4000 : 8000 })
    } catch (error) {
      apply(provider.autoRefresh === true)
      toastError("Auto refresh failed", error)
    } finally {
      end(key)
    }
  }

  async function reloadProvider(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    const key = `reload:${id}`
    if (!begin(key)) return
    try {
      const result = await api.refresh({ providerID: id })
      if (result.cancelled) {
        toast({ message: result.errors.join("\n"), variant: "warning" })
        return
      }
      if (result.providers.length > 0) setProviders(result.providers)
      const lines = [
        result.failures === 0
          ? `Reloaded ${result.totalModels} model(s) from '${id}'.`
          : `Reloaded ${result.totalModels} model(s) from '${id}' with ${result.failures} failure(s).`,
        ...result.warnings,
        ...result.errors,
      ]
      toast({ message: lines.join("\n"), variant: result.failures > 0 ? "warning" : "success", duration: 6000 })
    } catch (error) {
      toastError("Reload failed", error)
    } finally {
      end(key)
    }
  }

  async function refreshAll(): Promise<void> {
    const key = "refresh-all"
    if (!begin(key)) return
    try {
      const result = await api.refresh({})
      if (result.cancelled) {
        toast({ message: result.errors.join("\n"), variant: "warning" })
        return
      }
      if (result.providers.length > 0) setProviders(result.providers)
      if (result.providerCount === 0 && result.errors.length === 0) {
        toast({ message: "No dynamic providers configured. Add one from Providers+.", variant: "warning" })
        return
      }
      const lines = [
        result.failures === 0
          ? `Reloaded ${result.totalModels} model(s) from ${result.updatedProviderIds.length} provider(s).`
          : `Reloaded ${result.totalModels} model(s) with ${result.failures} failure(s).`,
        ...result.warnings,
        ...result.errors,
      ]
      toast({ message: lines.join("\n"), variant: result.failures > 0 ? "warning" : "success", duration: 6000 })
    } catch (error) {
      toastError("Refresh failed", error)
    } finally {
      end(key)
    }
  }

  async function setThinking(enabled: boolean, effort?: string): Promise<void> {
    const provider = selectedProvider()
    const detail = selectedModelDetail()
    if (provider === undefined || detail === undefined) return
    const sessionID = options.sessionId
    if (!sessionID) {
      toast({ title: "Session thinking", message: "Open a chat first; thinking levels are saved per chat.", variant: "warning", duration: 6000 })
      return
    }
    const key = `thinking:${provider.id}:${detail.id}`
    if (!begin(key)) return
    try {
      const result = await api.setSessionThinking({
        sessionID,
        providerID: provider.id,
        modelID: detail.id,
        enabled,
        ...(effort !== undefined ? { effort } : {}),
      })
      if (!result.ok) {
        toast({ title: "Thinking failed", message: result.message, variant: "error", duration: 8000 })
        return
      }
      const preference = { enabled: result.enabled, ...(result.effort !== undefined ? { effort: result.effort } : {}) }
      setProviders((list) => list.map((entry) => (entry.id === provider.id ? withPreference(entry, detail.id, preference) : entry)))
      toast({
        message: result.message,
        variant: result.persisted ? "success" : "warning",
        duration: result.persisted ? 4000 : 8000,
      })
      const modelID = detail.id
      setView("detail")
      setSelectedModel(undefined)
      const index = rows().findIndex((row) => row.kind === "model" && row.id === modelID)
      setCursor(index >= 0 ? index : 0)
    } catch (error) {
      toastError("Thinking failed", error)
    } finally {
      end(key)
    }
  }

  /** Modal keyboard bindings for the open dialog; mouse handlers work regardless. */
  function bindKeys(): void {
    try {
      ctx.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up", title: "Up", group: "opencode_fc_additionals", run: () => move(-1) },
          { bind: "k", run: () => move(-1) },
          { bind: "down", title: "Down", group: "opencode_fc_additionals", run: () => move(1) },
          { bind: "j", run: () => move(1) },
          { bind: "return", title: "Select", group: "opencode_fc_additionals", run: () => activate(cursor()) },
          { bind: "a", title: "Add provider", group: "opencode_fc_additionals", enabled: () => view() !== "thinking", run: () => void addProvider() },
          { bind: "e", title: "Edit provider", group: "opencode_fc_additionals", enabled: () => view() === "detail", run: () => void editProvider() },
          { bind: "m", title: "Add model IDs", group: "opencode_fc_additionals", enabled: () => view() === "detail", run: () => void addModels() },
          { bind: "x", title: "Delete custom model", group: "opencode_fc_additionals", enabled: () => view() === "detail", run: () => void removeModel() },
          { bind: "t", title: "Toggle 5h auto refresh", group: "opencode_fc_additionals", enabled: () => view() === "detail", run: () => void toggleAutoRefresh() },
          { bind: "u", title: "Accounts", group: "opencode_fc_additionals", enabled: () => view() === "detail", run: () => void manageAccounts() },
          { bind: "d", title: "Delete provider", group: "opencode_fc_additionals", enabled: () => view() === "detail", run: () => void removeProvider() },
          {
            bind: "r",
            title: "Refresh",
            group: "opencode_fc_additionals",
            enabled: () => view() !== "thinking",
            run: () => {
              if (view() === "list") void refreshAll()
              else void reloadProvider()
            },
          },
          { bind: "left", title: "Back", group: "opencode_fc_additionals", enabled: () => view() !== "list", run: () => back() },
          { bind: "escape", title: "Close", group: "opencode_fc_additionals", run: () => close() },
        ],
      }))
    } catch {
      // Keymap layers need an active render; clicks still work without them.
    }
  }

  // Kick off the initial load; the view's getters re-render when it lands.
  void reload(options.select)

  return {
    providers,
    view,
    selected,
    selectedModel,
    cursor,
    rows,
    busy,
    isBusy,
    loaded,
    selectedProvider,
    selectedModelDetail,
    reload,
    move,
    activate,
    open,
    back,
    close,
    toggleAutoRefresh,
    reloadProvider,
    refreshAll,
    addProvider,
    editProvider,
    addModels,
    manageAccounts,
    removeModel,
    removeProvider,
    modelSettings,
    openThinking,
    setThinking,
    bindKeys,
  }
}

// ── view ──

/**
 * Theme colors resolve to RGBA; OpenTUI's fg/bg setters accept RGBA at runtime, while its
 * JSX prop types only declare `string`. One cast at the boundary keeps both happy.
 */
function col(color: string | RGBA): string {
  return color as string
}

function textEl(props: { fg?: string; children?: unknown; grow?: boolean }): JSX.Element {
  return jsx("text", {
    wrapMode: "none",
    ...(props.grow ? { flexGrow: 1 } : {}),
    ...(props.fg !== undefined ? { fg: props.fg } : {}),
    children: props.children,
  })
}

interface RowView {
  readonly label: string
  readonly detail?: string
  readonly badge?: string
  readonly badgeFg?: string
  readonly labelFg?: string
}

function providerBadgeFg(ctx: Context, provider: ProviderStatus): string {
  if (provider.lastError !== undefined) return col(ctx.theme.text.feedback.error.base)
  if (provider.pending) return col(ctx.theme.text.feedback.warning.base)
  if (provider.autoRefresh) return col(ctx.theme.text.feedback.success.base)
  return col(ctx.theme.text.muted)
}

function providerModels(provider: ProviderStatus): number {
  return provider.modelDetails !== undefined ? provider.modelDetails.length : provider.models
}

function badgeText(provider: ProviderStatus): string {
  const count = providerModels(provider)
  const bits: string[] = [`${count} model${count === 1 ? "" : "s"}`]
  if (provider.autoRefresh) bits.push("auto 5h")
  if (provider.pending) bits.push("pending")
  if (provider.lastError !== undefined) bits.push("error")
  return bits.join(" · ")
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`
  return String(value)
}

function thinkingSummary(detail: ModelDetail): { readonly text: string; readonly fg: (ctx: Context) => string } | undefined {
  const support = detail.thinking
  if (support === undefined) return undefined
  const levels = support.efforts.length > 0 ? support.efforts.join("/") : "on/off"
  const prefix = support.toggle || support.efforts.includes("none") ? "off · " : ""
  if (detail.preference !== undefined) {
    const current = detail.preference.enabled ? (detail.preference.effort ?? "on") : "off"
    return {
      text: `default think: ${current}  [${prefix}${levels}]`,
      fg: (ctx) => col(detail.preference?.enabled ? ctx.theme.text.feedback.success.base : ctx.theme.text.muted),
    }
  }
  return { text: `default think: unset  [${prefix}${levels}]`, fg: (ctx) => col(ctx.theme.text.feedback.warning.base) }
}

export function metadataLine(detail: ModelDetail): string {
  const bits: string[] = []
  if (detail.type !== undefined && detail.type.length > 0) bits.push(detail.type)
  if (detail.name.length > 0 && detail.name !== detail.id) bits.push(detail.name)
  const inputTokens = detail.inputLimit ?? detail.context
  if (inputTokens !== undefined) bits.push(`${formatTokens(inputTokens)} in`)
  if (detail.output !== undefined) bits.push(`${formatTokens(detail.output)} out`)
  if (detail.input !== undefined && detail.input.length > 0) bits.push(detail.input.join("+"))
  if (detail.tools === true) bits.push("tools")
  else if (detail.tools === false) bits.push("no tools")
  if (detail.thinking !== undefined) bits.push("thinking")
  else if (detail.reasoning === true) bits.push("reasoning")
  return bits.join(" · ")
}

/** Non-chat models get a type badge; chat is the default and only shown in the metadata line. */
export function modelTypeBadge(detail: ModelDetail): string | undefined {
  return detail.type !== undefined && detail.type !== "chat" ? detail.type : undefined
}

/** One clickable row: hover highlight, cursor arrow, optional detail and badge columns. */
function rowEl(
  ctx: Context,
  opts: { view: RowView; selected: boolean; onSelect: () => void },
): JSX.Element {
  const c = ctx.theme
  const [hovered, setHovered] = createSignal(false)
  return jsx("box", {
    flexDirection: "row",
    gap: 1,
    flexShrink: 0,
    onMouseOver: () => setHovered(true),
    onMouseOut: () => setHovered(false),
    onMouseUp: () => opts.onSelect(),
    get children() {
      const fg =
        opts.view.labelFg !== undefined
          ? opts.view.labelFg
          : opts.selected
            ? col(c.hue.interactive[300])
            : hovered()
              ? col(c.hue.interactive[200])
              : col(c.text.base)
      const children: JSX.Element[] = [
        jsx("text", {
          wrapMode: "none",
          fg,
          children: `${opts.selected ? "› " : "  "}${opts.view.label}`,
        }),
      ]
      if (opts.view.detail !== undefined && opts.view.detail.length > 0) {
        children.push(textEl({ fg: col(c.text.muted), grow: true, children: opts.view.detail }))
      }
      if (opts.view.badge !== undefined && opts.view.badge.length > 0) {
        children.push(textEl({ fg: opts.view.badgeFg ?? col(c.text.muted), children: opts.view.badge }))
      }
      return children
    },
  })
}

function actionLabel(model: ProvidersModel, id: ActionID): string {
  const providerID = model.selected() ?? ""
  if (id === "edit") return `Edit provider (ID, name, base URL)…${model.isBusy(`edit:${providerID}`) ? " …" : ""}`
  if (id === "add-model") return `+ Add model IDs…${model.isBusy(`add-model:${providerID}`) ? " …" : ""}`
  if (id === "remove-model") return `Delete custom model…${model.isBusy(`remove-model:${providerID}`) ? " …" : ""}`
  if (id === "auto") {
    const on = model.selectedProvider()?.autoRefresh === true
    return `Auto refresh (5h): ${on ? "ON" : "OFF"}${model.isBusy(`auto:${providerID}`) ? " …" : ""}`
  }
  if (id === "reload") return `Reload models${model.isBusy(`reload:${providerID}`) ? " …" : ""}`
  if (id === "accounts") {
    const count = model.selectedProvider()?.accounts?.length ?? 0
    return `Accounts (${count})…${model.isBusy(`accounts:${providerID}`) ? " …" : ""}`
  }
  if (id === "delete") return `Delete provider…${model.isBusy(`delete:${providerID}`) ? " …" : ""}`
  return "← Back"
}

function listRowView(ctx: Context, model: ProvidersModel, row: Row): RowView {
  if (row.kind === "add-provider") {
    return { label: `+ Add provider…${model.isBusy("add-provider") ? " …" : ""}`, detail: "OpenAI-compatible or Anthropic Messages" }
  }
  if (row.kind === "refresh-all") {
    return {
      label: `Refresh all providers${model.isBusy("refresh-all") ? " …" : ""}`,
      detail: "Re-discover models from every configured provider",
    }
  }
  if (row.kind === "provider") {
    const provider = model.providers().find((entry) => entry.id === row.id)
    return {
      label: row.id,
      detail:
        provider?.name && provider.name !== row.id
          ? `${provider.name} · ${provider.baseURL}`
          : (provider?.baseURL ?? ""),
      badge: provider ? badgeText(provider) : undefined,
      badgeFg: provider ? providerBadgeFg(ctx, provider) : undefined,
    }
  }
  return { label: "" }
}

function detailRowView(ctx: Context, model: ProvidersModel, row: Row): RowView {
  const provider = model.selectedProvider()
  if (row.kind === "model") {
    const detail = modelsOf(provider).find((entry) => entry.id === row.id)
    if (detail === undefined) return { label: row.id }
    const typeBadge = modelTypeBadge(detail)
    const badgeBits = typeBadge !== undefined ? [typeBadge] : []
    const badgeFg = typeBadge !== undefined ? col(ctx.theme.text.feedback.warning.base) : undefined
    return {
      label: `${provider?.id ?? ""}/${detail.id}`,
      detail: metadataLine(detail),
      labelFg: col(ctx.theme.hue.interactive[200]),
      ...(badgeBits.length > 0 ? { badge: badgeBits.join(" · "), ...(badgeFg !== undefined ? { badgeFg } : {}) } : {}),
    }
  }
  return { label: actionLabel(model, row.kind === "action" ? row.id : "back") }
}

function thinkingRowView(ctx: Context, model: ProvidersModel, row: Row): RowView {
  const detail = model.selectedModelDetail()
  const preference = detail?.preference
  if (row.kind === "thinking-back") return { label: "← Back" }
  if (row.kind === "thinking") {
    const current =
      preference !== undefined &&
      (row.id === "off"
        ? !preference.enabled || preference.effort === "none"
        : preference.enabled && row.effort === preference.effort)
    const label =
      row.id === "off"
        ? "Session thinking: off"
        : row.effort !== undefined
          ? `Session thinking: ${row.effort}`
          : "Session thinking: on"
    const detailText =
      row.id === "off"
        ? "This chat disables reasoning for this model"
        : row.effort !== undefined
          ? `This chat uses reasoning effort ${row.effort}`
          : "This chat enables model reasoning"
    return {
      label,
      detail: detailText,
      ...(current ? { badge: "current", badgeFg: col(ctx.theme.text.feedback.success.base) } : {}),
    }
  }
  return { label: "" }
}

function detailStatusLine(model: ProvidersModel): string {
  const entry = model.selectedProvider()
  if (entry === undefined) return ""
  const bits: string[] = []
  const count = providerModels(entry)
  if (count > 0) bits.push(`${count} model(s)`)
  if (entry.pending) bits.push("waiting for config reload")
  if (entry.refreshedAt !== undefined) {
    const time = new Date(entry.refreshedAt)
    if (!Number.isNaN(time.getTime())) bits.push(`refreshed ${time.toLocaleTimeString()}`)
  }
  return bits.join(" · ")
}

function listEl(ctx: Context, model: ProvidersModel): JSX.Element {
  return jsx("box", {
    flexDirection: "column",
    flexShrink: 0,
    get children() {
      return model.rows().map((row, index) =>
        rowEl(ctx, { view: listRowView(ctx, model, row), selected: model.cursor() === index, onSelect: () => model.activate(index) }),
      )
    },
  })
}

function detailEl(ctx: Context, model: ProvidersModel): JSX.Element {
  const c = ctx.theme
  return jsx("box", {
    flexDirection: "column",
    gap: 1,
    flexShrink: 0,
    get children() {
      const entry = model.selectedProvider()
      const children: JSX.Element[] = [
        jsx("box", {
          flexDirection: "row",
          gap: 1,
          flexShrink: 0,
          children: [
            textEl({ fg: col(c.hue.interactive[300]), children: model.selected() ?? "" }),
            ...(entry?.name && entry.name !== entry.id
              ? [textEl({ fg: col(c.text.muted), children: entry.name })]
              : []),
            textEl({ fg: col(c.text.muted), grow: true, children: entry?.baseURL ?? "" }),
          ],
        }),
        jsx("box", {
          flexDirection: "column",
          flexShrink: 0,
          get children() {
            const result: JSX.Element[] = []
            const list = model.rows()
            let previousKind = ""
            for (let index = 0; index < list.length; index++) {
              const row = list[index]
              if (row.kind === "model" && previousKind !== "model") {
                const count = modelsOf(entry).length
                result.push(textEl({ fg: col(c.text.muted), children: `Models — all IDs & metadata (${count})` }))
              }
              previousKind = row.kind
              result.push(
                rowEl(ctx, {
                  view: detailRowView(ctx, model, row),
                  selected: model.cursor() === index,
                  onSelect: () => model.activate(index),
                }),
              )
            }
            const status = detailStatusLine(model)
            if (status.length > 0) result.push(textEl({ fg: col(c.text.muted), children: status }))
            const lastError = entry?.lastError
            if (lastError !== undefined) result.push(textEl({ fg: col(c.text.feedback.error.base), children: lastError }))
            if (modelsOf(entry).length === 0) {
              result.push(textEl({ fg: col(c.text.muted), children: "No models listed for this provider yet." }))
            }
            return result
          },
        }),
      ]
      return children
    },
  })
}

function thinkingEl(ctx: Context, model: ProvidersModel): JSX.Element {
  const c = ctx.theme
  return jsx("box", {
    flexDirection: "column",
    gap: 1,
    flexShrink: 0,
    get children() {
      const providerID = model.selected() ?? ""
      const detail = model.selectedModelDetail()
      const support = detail?.thinking
      const headerBits: string[] = []
      if (support !== undefined) {
        if (support.efforts.length > 0) headerBits.push(`efforts: ${support.efforts.join("/")}`)
        if (support.toggle) headerBits.push("on/off toggle")
      }
      const children: JSX.Element[] = [
        textEl({ fg: col(c.hue.interactive[300]), children: `Session thinking · ${providerID}/${detail?.id ?? ""}` }),
        textEl({ fg: col(c.text.muted), children: headerBits.join(" · ") }),
      ]
      if (detail?.preference === undefined) {
        children.push(
          textEl({
            fg: col(c.text.feedback.warning.base),
            children:
              "No thinking level saved for this chat/model. Choose one for this chat; other chats keep their own level.",
          }),
        )
      }
      children.push(
        jsx("box", {
          flexDirection: "column",
          flexShrink: 0,
          get children() {
            return model.rows().map((row, index) =>
              rowEl(ctx, {
                view: thinkingRowView(ctx, model, row),
                selected: model.cursor() === index,
                onSelect: () => model.activate(index),
              }),
            )
          },
        }),
      )
      return children
    },
  })
}

function footerHint(view: ProvidersView): string {
  if (view === "thinking") return "enter save for this chat · ← back · esc close"
  if (view === "detail") return "enter model settings · u accounts · e edit provider · m add model IDs · x delete custom model · t auto refresh (5h) · r reload provider · d delete provider · ← back · esc close"
  return "enter open · a add provider · r refresh all · esc close"
}

function providersApp(ctx: Context, select?: string, sessionId?: string): JSX.Element {
  const c = ctx.theme
  const model = createProvidersModel(ctx, {
    select,
    ...(sessionId !== undefined ? { sessionId } : {}),
    onReopen: (next) => openProviders(ctx, { select: next }),
  })
  model.bindKeys()
  return jsx("box", {
    flexDirection: "column",
    gap: 1,
    paddingLeft: 2,
    paddingRight: 2,
    paddingTop: 1,
    paddingBottom: 1,
    get children() {
      const header = [
        textEl({ fg: col(c.text.muted), children: "opencode_fc_additionals" }),
        textEl({ fg: col(c.text.muted), grow: true, children: ctx.location?.directory ?? "" }),
      ]
      const children: JSX.Element[] = [
        jsx("box", { flexDirection: "row", gap: 1, flexShrink: 0, children: header }),
        textEl({ fg: col(c.hue.interactive[300]), children: "Providers+" }),
      ]
      if (!model.loaded()) {
        children.push(textEl({ fg: col(c.text.muted), children: "Loading providers…" }))
      } else if (model.view() === "list") {
        children.push(listEl(ctx, model))
      } else if (model.view() === "detail") {
        children.push(detailEl(ctx, model))
      } else {
        children.push(thinkingEl(ctx, model))
      }
      children.push(textEl({ fg: col(c.text.muted), children: footerHint(model.view()) }))
      return children
    },
  })
}

/** Opens the Providers+ dialog (fresh status is fetched on open and after wizard flows). */
export function openProviders(ctx: Context, options: { select?: string } = {}): void {
  try {
    const route = ctx.ui.router?.current?.()
    const sessionId = route?.type === "session" ? route.sessionID : undefined
    ctx.ui.dialog.show(() => providersApp(ctx, options.select, sessionId))
    ctx.ui.dialog.set({ size: "large", centered: true })
  } catch (error) {
    ctx.ui.toast.show({ title: "Providers+", message: errorMessage(error), variant: "error" })
  }
}

/** Small clickable status-bar entry that opens Providers+ (appended to host status slots). */
export function renderProvidersButton(ctx: Context): JSX.Element {
  return jsx("box", {
    flexShrink: 0,
    onMouseUp: () => openProviders(ctx),
    children: textEl({ fg: col(ctx.theme.hue.interactive[200]), children: "Providers+" }),
  })
}
