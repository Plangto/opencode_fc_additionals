import type { RGBA } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal } from "solid-js"
import { errorMessage, rpcApi, type Context, type ProvidersApi } from "./client.js"
import { runAddModel, runAddProvider } from "./flows.js"
import type { ProviderStatus } from "./rpc.js"

/**
 * Providers+: a clickable dialog listing the configured dynamic providers, with a detail
 * view per provider (model IDs, add-model, reload, 5-hour auto refresh toggle) and an
 * always-present add-provider action. Uses @opentui/solid intrinsics only, so it runs on
 * the host's OpenTUI runtime (no host-internal components).
 *
 * Reactivity note: the view is built with explicit `jsx()` calls whose dynamic parts are
 * getter props (`get children() { ... }`). A plain JSX transform would evaluate props once,
 * freezing the dialog; getters keep every read inside the host's render effects, exactly
 * like OpenCode's own compiled TUI plugins.
 */

type Row =
  | { readonly kind: "add-provider" }
  | { readonly kind: "provider"; readonly id: string }
  | { readonly kind: "action"; readonly id: "add-model" | "auto" | "reload" | "back" }

export interface ProvidersModelOptions {
  /** Reopens the dialog fresh after a wizard flow replaced it. */
  readonly onReopen?: (select?: string) => void
  readonly select?: string
  readonly api?: ProvidersApi
}

export interface ProvidersModel {
  readonly providers: () => readonly ProviderStatus[]
  readonly view: () => "list" | "detail"
  readonly selected: () => string | undefined
  readonly cursor: () => number
  readonly rows: () => readonly Row[]
  readonly busy: () => string | undefined
  readonly loaded: () => boolean
  readonly selectedProvider: () => ProviderStatus | undefined
  readonly reload: (select?: string) => Promise<void>
  readonly move: (delta: number) => void
  readonly activate: (index: number) => void
  readonly open: (id: string) => void
  readonly back: () => void
  readonly close: () => void
  readonly toggleAutoRefresh: () => Promise<void>
  readonly reloadProvider: () => Promise<void>
  readonly addProvider: () => Promise<void>
  readonly addModels: () => Promise<void>
  readonly bindKeys: () => void
}

export function createProvidersModel(ctx: Context, options: ProvidersModelOptions = {}): ProvidersModel {
  const api = options.api ?? rpcApi(ctx)
  const [providers, setProviders] = createSignal<readonly ProviderStatus[]>([])
  const [view, setView] = createSignal<"list" | "detail">(options.select ? "detail" : "list")
  const [selected, setSelected] = createSignal<string | undefined>(options.select)
  const [cursor, setCursor] = createSignal(0)
  const [busy, setBusy] = createSignal<string | undefined>()
  const [loaded, setLoaded] = createSignal(false)

  const toast = ctx.ui.toast.show.bind(ctx.ui.toast)
  const toastError = (title: string, error: unknown) => toast({ title, message: errorMessage(error), variant: "error" })

  const selectedProvider = () => providers().find((provider) => provider.id === selected())

  // Plain getters (not createMemo): they are read inside the view's render effects, where
  // signals are tracked, and stay correct when no reactive owner exists.
  const rows = (): readonly Row[] => {
    if (view() === "list") {
      return [{ kind: "add-provider" }, ...providers().map((provider) => ({ kind: "provider" as const, id: provider.id }))]
    }
    return [
      { kind: "action", id: "add-model" },
      { kind: "action", id: "auto" },
      { kind: "action", id: "reload" },
      { kind: "action", id: "back" },
    ]
  }

  async function reload(select?: string): Promise<void> {
    try {
      const list = await api.status()
      setProviders(list)
      setLoaded(true)
      if (select !== undefined) {
        setSelected(select)
        setView("detail")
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
    setCursor(0)
  }

  function back(): void {
    setView("list")
    setSelected(undefined)
    setCursor(0)
  }

  function close(): void {
    try {
      ctx.ui.dialog.clear()
    } catch {
      // The dialog may already be gone.
    }
  }

  function activate(index: number): void {
    const row = rows()[index]
    if (row === undefined) return
    if (row.kind === "add-provider") {
      void addProvider()
      return
    }
    if (row.kind === "provider") {
      open(row.id)
      return
    }
    if (busy() !== undefined) return
    if (row.id === "add-model") void addModels()
    else if (row.id === "auto") void toggleAutoRefresh()
    else if (row.id === "reload") void reloadProvider()
    else back()
  }

  async function addProvider(): Promise<void> {
    close()
    await runAddProvider(ctx)
    options.onReopen?.()
  }

  async function addModels(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    close()
    await runAddModel(ctx, id)
    options.onReopen?.(id)
  }

  async function toggleAutoRefresh(): Promise<void> {
    const provider = selectedProvider()
    if (provider === undefined) return
    const enabled = provider.autoRefresh !== true
    setBusy("auto")
    try {
      const result = await api.setAutoRefresh({ providerID: provider.id, enabled })
      if (!result.ok) {
        toast({ title: "Auto refresh failed", message: result.message, variant: "error", duration: 8000 })
        return
      }
      setProviders((list) => list.map((entry) => (entry.id === provider.id ? { ...entry, autoRefresh: enabled || undefined } : entry)))
      toast({ message: result.message, variant: result.persisted ? "success" : "warning", duration: result.persisted ? 4000 : 8000 })
    } catch (error) {
      toastError("Auto refresh failed", error)
    } finally {
      setBusy(undefined)
    }
  }

  async function reloadProvider(): Promise<void> {
    const id = selected()
    if (id === undefined) return
    setBusy("reload")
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
      setBusy(undefined)
    }
  }

  /** Modal keyboard bindings for the open dialog; mouse handlers work regardless. */
  function bindKeys(): void {
    try {
      ctx.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up", title: "Up", group: "Providers+", run: () => move(-1) },
          { bind: "k", run: () => move(-1) },
          { bind: "down", title: "Down", group: "Providers+", run: () => move(1) },
          { bind: "j", run: () => move(1) },
          { bind: "return", title: "Open", group: "Providers+", run: () => activate(cursor()) },
          { bind: "a", title: "Add provider", group: "Providers+", run: () => void addProvider() },
          { bind: "m", title: "Add model IDs", group: "Providers+", enabled: () => view() === "detail", run: () => void addModels() },
          { bind: "t", title: "Toggle 5h auto refresh", group: "Providers+", enabled: () => view() === "detail", run: () => void toggleAutoRefresh() },
          { bind: "r", title: "Reload provider models", group: "Providers+", enabled: () => view() === "detail", run: () => void reloadProvider() },
          { bind: "left", title: "Back", group: "Providers+", enabled: () => view() === "detail", run: () => back() },
          { bind: "escape", title: "Close", group: "Providers+", run: () => close() },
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
    cursor,
    rows,
    busy,
    loaded,
    selectedProvider,
    reload,
    move,
    activate,
    open,
    back,
    close,
    toggleAutoRefresh,
    reloadProvider,
    addProvider,
    addModels,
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
}

function providerBadgeFg(ctx: Context, provider: ProviderStatus): string {
  if (provider.lastError !== undefined) return col(ctx.theme.text.feedback.error.base)
  if (provider.pending) return col(ctx.theme.text.feedback.warning.base)
  if (provider.autoRefresh) return col(ctx.theme.text.feedback.success.base)
  return col(ctx.theme.text.muted)
}

function badgeText(provider: ProviderStatus): string {
  const bits: string[] = [`${provider.models} model${provider.models === 1 ? "" : "s"}`]
  if (provider.autoRefresh) bits.push("auto 5h")
  if (provider.pending) bits.push("pending")
  if (provider.lastError !== undefined) bits.push("error")
  return bits.join(" · ")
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
      const fg = opts.selected ? col(c.hue.interactive[300]) : hovered() ? col(c.hue.interactive[200]) : col(c.text.base)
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

function listRowView(ctx: Context, model: ProvidersModel, row: Row): RowView {
  if (row.kind === "add-provider") {
    return { label: "+ Add provider…", detail: "OpenAI-compatible or Anthropic Messages" }
  }
  if (row.kind === "provider") {
    const provider = model.providers().find((entry) => entry.id === row.id)
    return {
      label: row.id,
      detail: provider?.baseURL ?? "",
      badge: provider ? badgeText(provider) : undefined,
      badgeFg: provider ? providerBadgeFg(ctx, provider) : undefined,
    }
  }
  return { label: actionLabel(model, row.id) }
}

function actionLabel(model: ProvidersModel, id: "add-model" | "auto" | "reload" | "back"): string {
  if (id === "add-model") return "+ Add model IDs…"
  if (id === "auto") {
    const on = model.selectedProvider()?.autoRefresh === true
    return `Auto refresh (5h): ${on ? "ON" : "OFF"}${model.busy() === "auto" ? " …" : ""}`
  }
  if (id === "reload") return `Reload models${model.busy() === "reload" ? " …" : ""}`
  return "← Back"
}

const MAX_MODEL_LINES = 20

function detailStatusLine(model: ProvidersModel): string {
  const entry = model.selectedProvider()
  if (entry === undefined) return ""
  const bits: string[] = []
  if (entry.models > 0) bits.push(`${entry.models} model(s)`)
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
            textEl({ fg: col(c.text.muted), grow: true, children: entry?.baseURL ?? "" }),
          ],
        }),
        jsx("box", {
          flexDirection: "column",
          flexShrink: 0,
          get children() {
            const rows: JSX.Element[] = model.rows().map((row, index) =>
              rowEl(ctx, { view: { label: actionLabel(model, row.kind === "action" ? row.id : "back") }, selected: model.cursor() === index, onSelect: () => model.activate(index) }),
            )
            const status = detailStatusLine(model)
            if (status.length > 0) rows.push(textEl({ fg: col(c.text.muted), children: status }))
            const lastError = entry?.lastError
            if (lastError !== undefined) rows.push(textEl({ fg: col(c.text.feedback.error.base), children: lastError }))
            const modelIDs = entry?.modelIDs ?? []
            if (modelIDs.length > 0) {
              rows.push(textEl({ fg: col(c.text.muted), children: "model IDs:" }))
              for (const id of modelIDs.slice(0, MAX_MODEL_LINES)) rows.push(textEl({ children: `  ${id}` }))
              if (modelIDs.length > MAX_MODEL_LINES) {
                rows.push(textEl({ fg: col(c.text.muted), children: `  … ${modelIDs.length - MAX_MODEL_LINES} more (${modelIDs.length} total)` }))
              }
            }
            return rows
          },
        }),
      ]
      return children
    },
  })
}

function providersApp(ctx: Context, select?: string): JSX.Element {
  const c = ctx.theme
  const model = createProvidersModel(ctx, { select, onReopen: (next) => openProviders(ctx, { select: next }) })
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
        textEl({ fg: col(c.hue.interactive[300]), children: "Providers+" }),
        textEl({ fg: col(c.text.muted), grow: true, children: ctx.location?.directory ?? "" }),
      ]
      const children: JSX.Element[] = [jsx("box", { flexDirection: "row", gap: 1, flexShrink: 0, children: header })]
      if (!model.loaded()) {
        children.push(textEl({ fg: col(c.text.muted), children: "Loading providers…" }))
      } else if (model.view() === "list") {
        children.push(listEl(ctx, model))
      } else {
        children.push(detailEl(ctx, model))
      }
      children.push(
        textEl({
          fg: col(c.text.muted),
          children: "enter open · a add provider · m add models · t auto refresh · r reload · ← back · esc close",
        }),
      )
      return children
    },
  })
}

/** Opens the Providers+ dialog (fresh status is fetched on open and after wizard flows). */
export function openProviders(ctx: Context, options: { select?: string } = {}): void {
  try {
    ctx.ui.dialog.show(() => providersApp(ctx, options.select))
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
    children: textEl({ fg: col(ctx.theme.hue.interactive[200]), children: "providers+" }),
  })
}
