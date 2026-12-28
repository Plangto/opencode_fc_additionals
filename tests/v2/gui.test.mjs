import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const ts = require("../../packages/v2/node_modules/typescript")
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const source = fs.readFileSync(path.join(root, "packages/v2/gui/init.ts"), "utf8")
  .replace(/^import plugin from .*$/m, "const plugin = globalThis.__GUI_PLUGIN__;")
  .replace(/^import ui from .*$/m, "const ui = globalThis.__GUI_UI__;")
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: "gui/init.ts",
}).outputText

function node(kind, props = {}, children = []) {
  return { kind, props, children }
}

function makeUi() {
  return new Proxy(
    {},
    {
      get(_target, name) {
        return (...args) => {
          if (name === "divider") return node("divider")
          if (name === "spacer") return node("spacer")
          if (name === "text") return node("text", { text: args[0], ...(args[1] ?? {}) })
          if (name === "badge") return node("badge", args[0] ?? {})
          if (name === "icon") return node("icon", { name: args[0], ...(args[1] ?? {}) })
          if (name === "button") return node("button", args[0] ?? {})
          if (name === "switch") return node("switch", args[0] ?? {})
          if (name === "iconButton") return node("iconButton", args[0] ?? {})
          if (name === "field") return node("field", args[0] ?? {})
          if (name === "dialogHeader") return node("dialogHeader", args[0] ?? {})
          if (name === "settingsList") return node("settingsList", args[0] ?? {}, Array.isArray(args[1]) ? args[1] : [])
          if (name === "settingsRow") return node("settingsRow", args[0] ?? {}, args[1] ? [args[1]] : [])
          if (name === "box") return node("box", args[0] ?? {}, Array.isArray(args[1]) ? args[1] : [])
          if (name === "col" || name === "row" || name === "frame") {
            return node(String(name), args[0] ?? {}, Array.isArray(args[1]) ? args[1] : [])
          }
          throw new Error(`unknown ui.${String(name)}`)
        }
      },
    },
  )
}

function walk(value, predicate, out = []) {
  if (!value || typeof value !== "object") return out
  if (predicate(value)) out.push(value)
  for (const child of value.children ?? []) walk(child, predicate, out)
  return out
}

async function createGui({ selected = "", providers = [], props = {}, statusExtra = {}, rpcResults = {}, prompt = null, confirm = false, select = null, routeSessionId = "" } = {}) {
  const memories = new Map([
    ["providers.selected", selected],
    ["providers.cache", { list: providers }],
  ])
  const calls = []
  const toasts = []
  const handlers = {}
  const services = {}
  const settingsPages = {}
  const slots = []
  const commands = []
  const dialogs = []
  const editors = []
  let currentDialog = null
  let panelRender
  let defineWindow
  let currentStatus = providers
  let pendingAuto
  let resolveAuto
  let autoQueue = []
  let autoFailures = 0

  const ctx = {
    GetService(name) {
      if (name === "Store") {
        return {
          Memory(memoryName, initial) {
            if (!memories.has(memoryName)) memories.set(memoryName, initial)
            return {
              Get: () => memories.get(memoryName),
              Set: (value) => memories.set(memoryName, value),
              Version: () => 0,
              Changed: { Connect: () => ({ Disconnect() {} }) },
            }
          },
        }
      }
      return services[name]
    },
    CreateSignal() {
      let version = 0
      return {
        Fire() {
          version++
        },
        Version() {
          return version
        },
        Connect: () => ({ Disconnect() {} }),
      }
    },
    CreateEditor(initial = "") {
      let text = initial
      const listeners = { Changed: [], Submitted: [] }
      const signal = (list) => ({
        Connect(callback) {
          list.push(callback)
          return {
            Connected: true,
            Disconnect() {
              const index = list.indexOf(callback)
              if (index >= 0) list.splice(index, 1)
            },
          }
        },
      })
      const editor = {
        Text: () => text,
        SetText(value) {
          text = value
          for (const callback of [...listeners.Changed]) callback(text)
        },
        Version: () => 0,
        Focus() {},
        Changed: signal(listeners.Changed),
        Submitted: signal(listeners.Submitted),
        submit() {
          for (const callback of [...listeners.Submitted]) callback(text)
        },
      }
      editors.push(editor)
      return editor
    },
    AddDialog(definition) {
      dialogs.push(definition)
      return { Withdraw() {} }
    },
    AddPanel(definition) {
      panelRender = definition.render
      return { Withdraw() {} }
    },
    AddSettingsPage(definition) {
      settingsPages[definition.id] = definition
      return { Withdraw() {} }
    },
    AddSlot(definition) {
      slots.push(definition)
      return { Withdraw() {} }
    },
    AddCommand(definition) {
      commands.push(definition)
      return { Withdraw() {} }
    },
    AddTitlebarItem: () => ({ Withdraw() {} }),
  }

  services.Server = {
    async RpcAsync(_id, method, input) {
      calls.push({ method, input })
      if (method === "status") return { ok: true, json: { output: { providers: currentStatus, ...statusExtra } } }
      if (method === "setAutoRefresh") {
        if (autoFailures > 0) {
          autoFailures--
          return { ok: false, status: 503, error: "plugin reloading", text: "" }
        }
        const result = autoQueue.length > 0 ? await autoQueue[0].promise : await pendingAuto
        return { ok: true, json: { output: result } }
      }
      if (method in rpcResults) {
        const value = rpcResults[method]
        return { ok: true, json: { output: Array.isArray(value) ? value.shift() : value } }
      }
      throw new Error(`unexpected RPC ${method}`)
    },
    OnEvent(name) {
      return {
        Connect(callback) {
          handlers[name] = callback
          return { Disconnect() {} }
        },
      }
    },
    Connected: {
      Connect(callback) {
        handlers.connected = callback
        return { Disconnect() {} }
      },
    },
  }
  services.Layout = {
    OpenPanel() {},
    OpenSettings() {},
    PanelState: () => "visible",
  }
  services.Dialog = {
    PromptAsync: async () => (typeof prompt === "function" ? prompt() : prompt),
    SelectAsync: async (request) => {
      if (Array.isArray(select)) return select.shift() ?? null
      return typeof select === "function" ? select(request?.options) : select
    },
    ConfirmAsync: async () => confirm,
    Open(id, data) {
      const spec = dialogs.find((entry) => entry.id === id)
      currentDialog = spec ? { id, data, spec } : null
    },
    Close() {
      currentDialog = null
    },
    IsOpen: (id) => currentDialog?.id === id,
  }
  services.Toast = {
    Success: (title, description) => toasts.push({ type: "success", title, description }),
    Error: (title, description) => toasts.push({ type: "error", title, description }),
    Info: (title, description) => toasts.push({ type: "info", title, description }),
  }
  services.App = { Route: () => ({ kind: "session", ...(routeSessionId ? { sessionId: routeSessionId } : {}) }) }

  globalThis.__GUI_UI__ = makeUi()
  globalThis.__GUI_PLUGIN__ = {
    defineWindow(callback) {
      defineWindow = callback
      return callback
    },
  }
  const task = {
    spawn(fn) {
      const promise = typeof fn === "function" ? fn() : fn
      Promise.resolve(promise).catch(() => undefined)
      return promise
    },
  }
  const mod = { exports: {} }
  new Function("require", "module", "exports", "task", compiled)(() => ({}), mod, mod.exports, task)
  defineWindow(ctx)
  await new Promise((resolve) => setTimeout(resolve, 15))

  const view = { Memo: (_key, _version, build) => build(), Handler: (callback) => callback }
  const tree = () => panelRender(view, props)
  const settingsTree = (id = "settings-plus") => settingsPages[id].render(view, {})
  const contextSlot = () => slots.find((entry) => entry.at === "session.panel.end")
  const contextTree = (sessionId = "ses_1", props = { sessionId }) => {
    const slot = contextSlot()
    if (!slot) return null
    const result = slot.render(view, props)
    return result
  }
  const switches = () => walk(tree(), (entry) => entry.kind === "switch")
  const hasLabel = (label) =>
    walk(tree(), (entry) => (entry.kind === "text" || entry.kind === "button") && String(entry.props.text ?? "") === label).length > 0
  const hasSettingsLabel = (label, id = "settings-plus") =>
    walk(settingsTree(id), (entry) => (entry.kind === "text" || entry.kind === "button") && String(entry.props.text ?? "") === label).length > 0

  return {
    calls,
    toasts,
    handlers,
    switches,
    hasLabel,
    hasSettingsLabel,
    settingsTree,
    settingsPages,
    slots,
    contextSlot,
    contextTree,
    commands,
    dialogs,
    editors,
    openedDialog: () => currentDialog,
    dialogTree() {
      return currentDialog ? currentDialog.spec.render(view, { data: currentDialog.data }) : null
    },
    walk,
    view,
    tree,
    buttons: () => walk(tree(), (entry) => entry.kind === "button"),
    texts: () => walk(tree(), (entry) => entry.kind === "text").map((entry) => String(entry.props.text ?? "")),
    selected: () => memories.get("providers.selected"),
    setStatus(next) {
      currentStatus = next
    },
    prepareAutoRefresh() {
      pendingAuto = new Promise((resolve) => {
        resolveAuto = resolve
      })
    },
    resolveAutoRefresh(result) {
      resolveAuto(result)
    },
    prepareAutoRefreshQueue(count = 1) {
      autoQueue = Array.from({ length: count }, () => {
        let resolve
        const promise = new Promise((done) => {
          resolve = done
        })
        return { promise, resolve }
      })
    },
    resolveNextAutoRefresh(result) {
      autoQueue.shift()?.resolve(result)
    },
    failNextAutoRefresh(count = 1) {
      autoFailures = count
    },
  }
}

test("GUI auto refresh switch flips immediately without reloading status", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  gui.prepareAutoRefresh()
  assert.equal(gui.switches().length, 1)
  assert.equal(gui.switches()[0].props.checked, false)
  const statusCalls = gui.calls.filter((call) => call.method === "status").length

  gui.switches()[0].props.onChange({ checked: true })
  assert.equal(gui.switches()[0].props.checked, true, "switch flips on the same tick")
  assert.equal(gui.switches()[0].props.disabled, undefined, "switch stays interactive while saving")
  assert.equal(gui.calls.filter((call) => call.method === "status").length, statusCalls, "no status reload")

  gui.resolveAutoRefresh({ ok: true, message: "Auto refresh enabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: true, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.switches().length, 1, "detail view stays open")
  assert.equal(gui.switches()[0].props.checked, true)
  assert.equal(gui.hasLabel("Auto refresh (5h)"), true)
  assert.equal(gui.toasts.at(-1).type, "success")
  assert.equal(gui.hasLabel("Back"), true)
  assert.equal(gui.hasLabel("Open"), false)
  assert.equal(gui.selected(), "proxy")
})

test("GUI retries an auto refresh save interrupted by a config hot reload", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  gui.failNextAutoRefresh(1)
  gui.prepareAutoRefresh()
  gui.switches()[0].props.onChange({ checked: true })
  assert.equal(gui.switches()[0].props.checked, true, "switch stays optimistic while retrying")
  await new Promise((resolve) => setTimeout(resolve, 360))
  assert.equal(gui.calls.filter((call) => call.method === "setAutoRefresh").length, 2, "save was retried once")
  assert.equal(gui.switches()[0].props.checked, true)
  assert.equal(gui.switches()[0].props.disabled, undefined, "still interactive until the retry resolves")
  assert.equal(gui.hasLabel("Auto refresh (5h)"), true)
  assert.equal(gui.hasLabel("Auto refresh (5h) saving..."), false, "the label does not change while saving")
  gui.resolveAutoRefresh({ ok: true, message: "Auto refresh enabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: true, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.switches()[0].props.checked, true)
  assert.equal(gui.hasLabel("Auto refresh (5h)"), true)
  assert.equal(gui.toasts.at(-1).type, "success")
})

test("GUI keeps the opened provider when status briefly drops it during a config hot reload", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  assert.equal(gui.switches().length, 1)

  gui.setStatus([])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.selected(), "proxy", "selection is not cleared by a transient empty status")
  assert.equal(gui.switches().length, 1, "remain on the provider detail view")
  assert.equal(gui.hasLabel("Back"), true)
  assert.equal(gui.hasLabel("Open"), false)

  gui.setStatus([{ ...provider, autoRefresh: true }])
  await new Promise((resolve) => setTimeout(resolve, 380))
  assert.equal(gui.switches().length, 1)
  assert.equal(gui.switches()[0].props.checked, true, "picks up the reloaded status once it settles")
  assert.equal(gui.selected(), "proxy")
  assert.equal(gui.hasLabel("Back"), true)
})

test("GUI auto refresh confirms an interrupted save from status without rewriting config", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  // The save wrote config and reloaded the plugin, but its RPC response was interrupted.
  gui.setStatus([{ ...provider, autoRefresh: true }])
  gui.failNextAutoRefresh(1)
  gui.switches()[0].props.onChange({ checked: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.calls.filter((call) => call.method === "setAutoRefresh").length, 1, "no second config write")
  assert.equal(gui.switches()[0].props.checked, true)
  assert.equal(gui.toasts.at(-1).type, "success")
})

test("GUI queues rapid auto refresh toggles and saves only the latest state", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  gui.prepareAutoRefreshQueue(2)
  gui.switches()[0].props.onChange({ checked: true })
  gui.switches()[0].props.onChange({ checked: false })
  assert.equal(gui.switches()[0].props.checked, false)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(gui.calls.filter((call) => call.method === "setAutoRefresh").length, 1, "second toggle waits for the in-flight save")
  gui.resolveNextAutoRefresh({ ok: true, message: "enabled", providerID: "proxy", enabled: true, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const saves = gui.calls.filter((call) => call.method === "setAutoRefresh")
  assert.equal(saves.length, 2)
  assert.deepEqual(saves[1].input, { providerID: "proxy", enabled: false })
  assert.equal(gui.switches()[0].props.checked, false, "latest requested state stays visible while queued")
  gui.resolveNextAutoRefresh({ ok: true, message: "disabled", providerID: "proxy", enabled: false, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.switches()[0].props.checked, false)
  assert.equal(gui.hasLabel("Auto refresh (5h)"), true)
})

test("GUI keeps a stale status reload from resurrecting an auto refresh save", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  gui.prepareAutoRefresh()
  gui.switches()[0].props.onChange({ checked: true })
  // config.updated fires during the hot reload and returns the pre-save status.
  gui.setStatus([provider])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.switches()[0].props.checked, true, "optimistic state survives the reload status")
  gui.resolveAutoRefresh({ ok: true, message: "enabled", providerID: "proxy", enabled: true, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.switches()[0].props.checked, true)
})

test("GUI removes a deleted provider immediately and hides it from stale status reloads", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const other = { id: "other", baseURL: "https://other.example/v1", models: 1, modelIDs: ["b"], modelDetails: [{ id: "b", name: "Model B" }] }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider, other],
    confirm: true,
    rpcResults: {
      removeProvider: { ok: true, providerID: "proxy", message: "Provider 'proxy' removed." },
    },
  })
  const statusCalls = gui.calls.filter((call) => call.method === "status").length
  gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete provider").at(0).props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.selected(), "")
  assert.equal(gui.hasLabel("proxy"), false, "deleted provider leaves the list immediately")
  assert.equal(gui.hasLabel("other"), true)
  assert.equal(gui.calls.filter((call) => call.method === "status").length, statusCalls, "no racing status refresh after delete")

  // A stale config.updated status still containing the deleted provider must not bring it back.
  gui.setStatus([provider, other])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.hasLabel("proxy"), false)

  // Once status confirms it is gone, a later re-add with the same ID is shown again.
  gui.setStatus([other])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  gui.setStatus([provider, other])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.hasLabel("proxy"), true)
})

test("GUI provider list rows have a trash delete button that confirms and removes the provider", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const other = { id: "other", baseURL: "https://other.example/v1", models: 1, modelIDs: ["b"], modelDetails: [{ id: "b", name: "Model B" }] }
  const gui = await createGui({
    providers: [provider, other],
    confirm: true,
    rpcResults: {
      removeProvider: { ok: true, providerID: "proxy", message: "Provider 'proxy' removed." },
    },
  })
  const deleteProxy = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete provider proxy").at(0)
  assert.ok(deleteProxy, "list row has a delete icon button")
  assert.equal(deleteProxy.props.icon, "trash")
  assert.equal(deleteProxy.props.variant, "ghost")
  assert.equal(deleteProxy.props.disabled, false)
  assert.ok(gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete provider other").at(0))
  const editProxy = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Edit provider proxy").at(0)
  assert.ok(editProxy, "list row has an edit icon button")
  assert.equal(editProxy.props.icon, "edit")
  assert.equal(editProxy.props.variant, "ghost")
  assert.equal(editProxy.props.disabled, false)
  const openProxy = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Open provider proxy").at(0)
  assert.ok(openProxy, "list row has a chevron open-provider icon button")
  assert.equal(openProxy.props.icon, "chevron-right")
  assert.equal(openProxy.props.variant, "ghost")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Open"), false, "no text Open button remains")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Edit"), false, "no text Edit button remains")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Delete"), false, "no text Delete button remains")
  deleteProxy.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(gui.calls.filter((call) => call.method === "removeProvider").map((call) => call.input), [{ providerID: "proxy" }])
  assert.equal(gui.hasLabel("proxy"), false, "deleted provider leaves the list immediately")
  assert.equal(gui.hasLabel("other"), true)
  assert.equal(gui.toasts.at(-1).type, "success")
  assert.equal(gui.toasts.at(-1).title, "Provider deleted")
  assert.match(gui.toasts.at(-1).description, /proxy/)
})

test("GUI provider detail shows Edit and Delete icon buttons above the model list", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 2,
    modelIDs: ["custom-1", "fixture-a"],
    modelDetails: [
      { id: "custom-1", name: "Custom One", source: "custom", context: 128000, output: 8192 },
      { id: "fixture-a", name: "Fixture A", source: "discovered", context: 64000 },
    ],
    accounts: [{ id: "cred_1", label: "Personal", method: "key", active: true }],
  }
  const gui = await createGui({ selected: "proxy", providers: [provider] })
  const nodes = gui.walk(gui.tree(), () => true)
  const editIndex = nodes.findIndex((entry) => entry.kind === "iconButton" && entry.props.label === "Edit provider")
  const deleteIndex = nodes.findIndex((entry) => entry.kind === "iconButton" && entry.props.label === "Delete provider")
  const modelIndex = nodes.findIndex((entry) => entry.kind === "text" && entry.props.text === "custom-1")
  assert.ok(editIndex >= 0, "detail view has an Edit provider icon button")
  assert.ok(deleteIndex >= 0, "detail view has a Delete provider icon button")
  assert.ok(modelIndex >= 0, "model row is rendered")
  assert.equal(editIndex < modelIndex, true, "Edit provider sits above the model list")
  assert.equal(deleteIndex < modelIndex, true, "Delete provider sits above the model list")
  const edit = nodes[editIndex]
  const remove = nodes[deleteIndex]
  assert.equal(edit.props.icon, "edit")
  assert.equal(edit.props.variant, "ghost")
  assert.equal(remove.props.icon, "trash")
  assert.equal(remove.props.variant, "ghost")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Delete provider"), false, "no text Delete provider button remains")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Edit provider"), false, "no text Edit provider button remains")

  const editAccount = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Edit account Personal").at(0)
  const deleteAccount = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete account Personal").at(0)
  assert.ok(editAccount, "account row has an Edit icon button")
  assert.ok(deleteAccount, "account row has a Delete icon button")
  assert.equal(editAccount.props.icon, "edit")
  assert.equal(deleteAccount.props.icon, "trash")
  assert.equal(editAccount.props.variant, "ghost")
  assert.equal(deleteAccount.props.variant, "ghost")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Edit" || entry.props.text === "Delete"), false, "account actions are icon-only")
})

test("GUI account delete icon button confirms and removes the stored account", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["a"],
    modelDetails: [{ id: "a", name: "Model A" }],
    accounts: [{ id: "cred_1", label: "Personal", method: "key", active: true }],
  }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    confirm: true,
    rpcResults: {
      removeAccount: { ok: true, message: "Account 'Personal' removed." },
    },
  })
  const button = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete account Personal").at(0)
  assert.equal(button.props.icon, "trash")
  assert.equal(button.props.variant, "ghost")
  assert.equal(button.props.disabled, false)
  button.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(gui.calls.filter((call) => call.method === "removeAccount").map((call) => call.input), [
    { providerID: "proxy", accountID: "cred_1" },
  ])
  assert.equal(gui.toasts.at(-1).type, "success")
  assert.equal(gui.toasts.at(-1).title, "Account removed")
  assert.match(gui.toasts.at(-1).description, /Personal/)
})

test("GUI model rows have a trash delete button for every model and delete through removeModel", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 3,
    modelIDs: ["custom-1", "fixture-a", "legacy"],
    modelDetails: [
      { id: "custom-1", name: "Custom One", source: "custom", context: 128000, output: 8192 },
      { id: "fixture-a", name: "Fixture A", source: "discovered", context: 64000 },
      { id: "legacy", name: "Legacy" },
    ],
  }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    confirm: true,
    rpcResults: {
      removeModel: [
        { ok: true, message: "Model 'custom-1' removed from provider 'proxy' in opencode.jsonc." },
        { ok: true, message: "Model 'fixture-a' hidden from provider 'proxy'. A future refresh can rediscover it." },
      ],
      refresh: {
        providerCount: 1,
        totalModels: 3,
        failures: 0,
        updatedProviderIds: ["proxy"],
        warnings: [],
        errors: [],
        providers: [provider],
      },
    },
  })
  const deleteButtons = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && String(entry.props.label ?? "").startsWith("Delete model "))
  assert.deepEqual(deleteButtons.map((entry) => entry.props.label), ["Delete model custom-1", "Delete model fixture-a", "Delete model legacy"])
  for (const button of deleteButtons) {
    assert.equal(button.props.icon, "trash")
    assert.equal(button.props.variant, "ghost")
  }
  const statusCalls = gui.calls.filter((call) => call.method === "status").length

  deleteButtons[0].props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(gui.calls.filter((call) => call.method === "removeModel").map((call) => call.input), [
    { providerID: "proxy", modelID: "custom-1" },
  ])
  assert.equal(gui.toasts.at(-1).type, "success")
  assert.equal(gui.toasts.at(-1).title, "Model deleted")
  assert.match(gui.toasts.at(-1).description, /custom-1/)
  assert.equal(gui.hasLabel("custom-1"), false, "deleted model row disappears immediately")
  assert.equal(gui.hasLabel("fixture-a"), true)
  assert.equal(gui.selected(), "proxy")
  assert.equal(gui.calls.filter((call) => call.method === "status").length, statusCalls, "no racing status refresh after delete")

  // A stale status reload still containing the deleted model must not resurrect the row.
  gui.setStatus([provider])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.hasLabel("custom-1"), false)
  assert.equal(gui.hasLabel("fixture-a"), true)

  // Once a status confirms the model is gone, a later re-add with the same ID is shown again.
  const confirmedGone = { ...provider, models: 2, modelIDs: ["fixture-a", "legacy"], modelDetails: provider.modelDetails.filter((entry) => entry.id !== "custom-1") }
  gui.setStatus([confirmedGone])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.hasLabel("custom-1"), false)
  gui.setStatus([provider])
  gui.handlers["config.updated"]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.hasLabel("custom-1"), true)

  // Discovered models also disappear immediately, and an explicit refresh restores them.
  const discoveredButton = gui
    .walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete model fixture-a")
    .at(0)
  assert.ok(discoveredButton, "discovered model row has a trash delete button")
  discoveredButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(gui.calls.filter((call) => call.method === "removeModel").map((call) => call.input), [
    { providerID: "proxy", modelID: "custom-1" },
    { providerID: "proxy", modelID: "fixture-a" },
  ])
  assert.equal(gui.hasLabel("fixture-a"), false, "deleted discovered model disappears immediately")
  assert.equal(gui.hasLabel("custom-1"), true)
  const refreshButton = gui
    .walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Refresh proxy")
    .at(0)
  assert.ok(refreshButton, "detail view has a refresh button")
  refreshButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(gui.calls.filter((call) => call.method === "refresh").map((call) => call.input), [{ providerID: "proxy" }])
  assert.equal(gui.hasLabel("fixture-a"), true, "explicit refresh restores a rediscovered model")
})

test("GUI model delete failure reports the server error and keeps the row", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["custom-1"],
    modelDetails: [{ id: "custom-1", source: "custom" }],
  }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    confirm: true,
    rpcResults: {
      removeModel: { ok: false, code: "invalid", message: "Model 'custom-1' is not a custom model defined in the global OpenCode config." },
    },
  })
  const button = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete model custom-1").at(0)
  button.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.calls.filter((call) => call.method === "removeModel").length, 1)
  assert.equal(gui.toasts.at(-1).type, "error")
  assert.equal(gui.toasts.at(-1).title, "Model not deleted")
  assert.match(gui.toasts.at(-1).description, /not a custom model/)
  assert.equal(gui.hasLabel("custom-1"), true, "failed delete leaves the row visible")
  assert.equal(gui.selected(), "proxy")
})

test("GUI delete buttons do nothing when the confirmation is cancelled", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["custom-1"],
    modelDetails: [{ id: "custom-1", source: "custom" }],
  }
  const list = await createGui({ providers: [provider], confirm: false })
  list.walk(list.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete provider proxy").at(0).props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(list.calls.filter((call) => call.method === "removeProvider").length, 0)
  assert.equal(list.hasLabel("proxy"), true)

  const detail = await createGui({ selected: "proxy", providers: [provider], confirm: false })
  detail.walk(detail.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete model custom-1").at(0).props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(detail.calls.filter((call) => call.method === "removeModel").length, 0)
  assert.equal(detail.hasLabel("custom-1"), true)
  detail.walk(detail.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Delete provider").at(0).props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(detail.calls.filter((call) => call.method === "removeProvider").length, 0)
  assert.equal(detail.selected(), "proxy")
})

test("GUI opencode_fc_additionals settings page holds the provider request timeout and Providers+ no longer shows session/timeout rows", async () => {
  const gui = await createGui({
    statusExtra: { requestTimeoutSeconds: 180 },
    prompt: "60",
    rpcResults: {
      setRequestTimeout: { ok: true, message: "Provider request timeout set to 60s.", requestTimeoutSeconds: 60, persisted: true },
    },
  })
  assert.equal(gui.hasLabel("Provider request timeout"), false, "timeout is not buried in Providers+")
  assert.equal(gui.hasLabel("Session context"), false, "session context is not in Providers+")
  assert.ok(gui.settingsPages["settings-plus"], "settings page is registered")
  assert.equal(gui.settingsPages["settings-plus"].title, "Settings+")
  assert.equal(gui.settingsPages["settings-plus"].description, "opencode_fc_additionals settings")
  assert.equal(Array.isArray(gui.settingsPages["settings-plus"].entries), true)
  assert.deepEqual(gui.settingsPages["settings-plus"].entries.map((entry) => entry.id), ["request-timeout"])
  assert.equal(gui.hasSettingsLabel("Refresh models on add"), false, "global refresh-on-add setting was removed")
  const command = gui.commands.find((entry) => entry.slash?.name === "settings-plus")
  assert.ok(command)
  assert.equal(command.title, "Settings+ - opencode_fc_additionals settings")
  assert.equal("aliases" in command.slash, false, "GUI slash commands do not accept aliases")
  const timeoutRow = gui
    .walk(gui.settingsTree(), (entry) => entry.kind === "settingsRow" && entry.props.title === "Provider request timeout")
    .at(0)
  assert.ok(timeoutRow, "timeout uses a native settings row")
  assert.equal(timeoutRow.props.description.includes("180s"), true)
  assert.equal(gui.hasSettingsLabel("Change (180s)"), true)
  assert.equal(gui.hasSettingsLabel("Auto-compact"), false, "session controls are not on the global settings page")
  assert.equal(gui.hasSettingsLabel("Providers+"), false, "Settings+ page has no extra Providers+ group title")
  assert.equal(gui.hasSettingsLabel("Settings+"), false, "host already shows the Settings+ title")
  assert.equal(gui.hasLabel("opencode_fc_additionals"), false, "Providers+ has no duplicate small gray header")
  assert.equal(gui.hasLabel("Providers+"), false, "Providers+ has no duplicate Providers+ heading")
  assert.equal(gui.hasLabel("Add provider"), true)
  assert.equal(gui.hasLabel("Refresh all"), true)
  const changeButton = gui
    .walk(gui.settingsTree(), (entry) => entry.kind === "button" && entry.props.text === "Change (180s)")
    .at(0)
  changeButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  const call = gui.calls.find((entry) => entry.method === "setRequestTimeout")
  assert.deepEqual(call.input, { seconds: 60 })
  assert.equal(gui.hasSettingsLabel("Change (60s)"), true)
  assert.equal(gui.toasts.at(-1).type, "success")
})

test("GUI auto-compact sits above the composer as one button and opens a modal with a subagents dropdown", async () => {
  const gui = await createGui({
    rpcResults: {
      getSessionContext: {
        sessionID: "ses_1",
        providerID: "proxy",
        modelID: "a",
        defaultContext: 128000,
        autoCompactAt: 100000,
        autoCompactQueue: false,
        subagentAutoCompactAt: 50000,
        subagentAutoCompactQueue: false,
        usedTokens: 25000,
      },
      setSessionAutoCompact: {
        ok: true,
        message: "Session auto-compact set at 50k tokens (queued). Subagents auto-compact set at 60k tokens (queued).",
        sessionID: "ses_1",
        autoCompactAt: 50000,
        autoCompactQueue: true,
        subagentAutoCompactAt: 60000,
        subagentAutoCompactQueue: true,
      },
    },
  })
  assert.equal(gui.slots.some((entry) => entry.at === "session.header" || entry.at === "session.panel.end" || entry.at === "composer"), false, "header and tab strip are untouched")
  const slot = gui.slots.find((entry) => entry.at === "composer.before")
  assert.ok(slot, "composer.before slot is registered")
  assert.equal(slot.id, "session-auto-compact")
  assert.equal(slot.render(gui.view, { draft: true }), null, "no auto-compact on the new-session draft route")
  slot.render(gui.view, { sessionId: "ses_1", active: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  let tree = slot.render(gui.view, { sessionId: "ses_1", active: true })
  const buttonList = gui.walk(tree, (entry) => entry.kind === "button")
  assert.equal(buttonList.length, 1, "one composer button only")
  assert.equal(buttonList[0].props.text, "Auto-compact · 100k", "shows the main session threshold or Off")
  assert.equal(buttonList[0].props.variant, "neutral", "uses OpenCode's own button style")
  assert.equal(gui.walk(tree, (entry) => entry.props?.fill !== undefined).length, 0, "no custom full-width background while closed")
  assert.equal(gui.walk(tree, (entry) => entry.kind === "spacer").length, 1, "spacer keeps the button content-sized")
  assert.equal(gui.walk(tree, (entry) => entry.kind === "field").length, 0, "composer has no inline fields")

  buttonList[0].props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.openedDialog()?.id, "session-auto-compact", "a full modal opens")
  tree = gui.dialogTree()
  const field = (key) => gui.walk(tree, (entry) => entry.kind === "field" && entry.props.key === key)[0]
  const switchAt = (key) => gui.walk(tree, (entry) => entry.kind === "switch" && entry.props.key === key)[0]
  assert.equal(field("edit-auto-compact-threshold")?.props.editor.Text(), "100000", "current session threshold is prefilled")
  assert.equal(field("edit-auto-compact-subagent-threshold"), undefined, "subagents dropdown starts closed")
  assert.equal(switchAt("auto-compact-queue-switch").props.checked, false, "current session queue is off by default")
  let notes = gui.walk(tree, (entry) => entry.kind === "text").map((entry) => entry.props.text)
  assert.ok(notes.includes("Auto-compact"))
  assert.ok(notes.includes("Current session"))
  assert.ok(notes.includes("Threshold (tokens)"))
  const subagentToggle = () =>
    gui.walk(tree, (entry) => entry.kind === "frame" && entry.props.key === "auto-compact-subagents-toggle")[0]
  assert.ok(subagentToggle(), "subagents section has a clickable header row")
  assert.equal(subagentToggle().props.fill, undefined, "the header row has no button background")
  assert.equal(subagentToggle().children[0].props.text, "Subagents", "text first in the row")
  const subagentIcon = () =>
    gui.walk(tree, (entry) => entry.kind === "icon" && entry.props.name === "chevron-right")[0]
  assert.ok(subagentIcon(), "right chevron icon at the end of the row")
  assert.equal(subagentToggle().children.at(-1).kind, "icon", "the icon is the last child")
  assert.equal(subagentToggle().children.at(-1).props.size, 14, "compact chevron size")
  assert.equal(subagentToggle().children.at(-1).props.color, "icon-weak", "uses a theme icon color")

  subagentToggle().props.onPress()
  tree = gui.dialogTree()
  const mainField = field("edit-auto-compact-threshold")
  const subagentField = field("edit-auto-compact-subagent-threshold")
  assert.ok(mainField && subagentField, "opening the subagents dropdown shows its field")
  assert.equal(subagentField.props.editor.Text(), "50000", "subagent threshold is prefilled")
  notes = gui.walk(tree, (entry) => entry.kind === "text").map((entry) => entry.props.text)
  assert.equal(notes.filter((text) => text === "Threshold (tokens)").length, 2, "both sections use the plain Threshold label")
  assert.equal(notes.includes("Subagents threshold (tokens)"), false, "no repeated Subagents word in the field label")
  assert.equal(
    gui.walk(tree, (entry) => entry.kind === "icon" && entry.props.name === "chevron-down").length,
    1,
    "the chevron flips down when the dropdown is open",
  )
  const mainQueue = switchAt("auto-compact-queue-switch")
  const subagentQueue = switchAt("auto-compact-subagent-queue-switch")
  assert.equal(mainQueue.props.checked, false)
  assert.equal(subagentQueue.props.checked, false)
  mainField.props.editor.SetText("50000")
  subagentField.props.editor.SetText("60000")
  mainQueue.props.onChange({ checked: true })
  subagentQueue.props.onChange({ checked: true })
  tree = gui.dialogTree()
  gui
    .walk(tree, (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const call = gui.calls.find((entry) => entry.method === "setSessionAutoCompact")
  assert.deepEqual(call.input, {
    sessionID: "ses_1",
    tokens: 50000,
    queue: true,
    subagentTokens: 60000,
    subagentQueue: true,
  })
  assert.equal(gui.openedDialog(), null, "modal closes after save")
  const updated = slot.render(gui.view, { sessionId: "ses_1", active: true })
  assert.equal(gui.walk(updated, (entry) => entry.kind === "field").length, 0)
  const updatedButtons = gui.walk(updated, (entry) => entry.kind === "button")
  assert.equal(updatedButtons.length, 1, "still one composer button")
  assert.equal(updatedButtons[0].props.text, "Auto-compact · 50k")
  assert.equal(gui.toasts.at(-1).type, "success")
  const settingsRows = gui.walk(gui.settingsTree(), (entry) => entry.kind === "settingsRow" && entry.props.id === "session-auto-compact")
  assert.equal(settingsRows.length, 0, "Auto-compact is not in Settings+")
})

test("GUI auto-compact modal sends without queue by default and an empty threshold clears the status", async () => {
  const gui = await createGui({
    rpcResults: {
      getSessionContext: {
        sessionID: "ses_1",
        providerID: "proxy",
        modelID: "a",
        autoCompactAt: 100000,
        autoCompactQueue: false,
      },
      setSessionAutoCompact: [
        {
          ok: true,
          message: "Session auto-compact set at 120k tokens.",
          sessionID: "ses_1",
          autoCompactAt: 120000,
          autoCompactQueue: false,
        },
        {
          ok: true,
          message: "Session auto-compact turned off. Subagents auto-compact turned off.",
          sessionID: "ses_1",
        },
        {
          ok: true,
          message: "Session auto-compact turned off. Subagents auto-compact set at 60k tokens.",
          sessionID: "ses_1",
          subagentAutoCompactAt: 60000,
          subagentAutoCompactQueue: false,
        },
      ],
    },
  })
  const slot = gui.slots.find((entry) => entry.at === "composer.before")
  assert.ok(slot)
  slot.render(gui.view, { sessionId: "ses_1", active: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const open = () => {
    const tree = slot.render(gui.view, { sessionId: "ses_1", active: true })
    gui.walk(tree, (entry) => entry.kind === "button")[0].props.onPress()
  }
  open()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.openedDialog()?.id, "session-auto-compact")
  let tree = gui.dialogTree()
  const mainEditor = () => gui.walk(tree, (entry) => entry.kind === "field" && entry.props.key === "edit-auto-compact-threshold")[0].props.editor
  assert.equal(gui.walk(tree, (entry) => entry.kind === "field").length, 1, "subagents are collapsed by default")
  assert.equal(gui.walk(tree, (entry) => entry.kind === "switch")[0].props.checked, false)
  mainEditor().SetText("120k")
  tree = gui.dialogTree()
  gui
    .walk(tree, (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  let calls = gui.calls.filter((entry) => entry.method === "setSessionAutoCompact")
  assert.deepEqual(calls.at(-1).input, { sessionID: "ses_1", tokens: 120000, queue: false, subagentTokens: 0 })
  assert.equal(gui.openedDialog(), null)
  tree = slot.render(gui.view, { sessionId: "ses_1", active: true })
  let buttons = gui.walk(tree, (entry) => entry.kind === "button")
  assert.equal(buttons.length, 1)
  assert.equal(buttons[0].props.text, "Auto-compact · 120k")

  gui.calls.length = 0
  open()
  await new Promise((resolve) => setTimeout(resolve, 15))
  tree = gui.dialogTree()
  assert.equal(mainEditor().Text(), "120000", "the saved threshold is prefilled on reopen")
  mainEditor().SetText("")
  tree = gui.dialogTree()
  gui
    .walk(tree, (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  calls = gui.calls.filter((entry) => entry.method === "setSessionAutoCompact")
  assert.deepEqual(calls.at(-1).input, { sessionID: "ses_1", tokens: 0, subagentTokens: 0 })
  tree = slot.render(gui.view, { sessionId: "ses_1", active: true })
  assert.equal(gui.walk(tree, (entry) => entry.kind === "button")[0].props.text, "Auto-compact · Off")
  assert.equal(gui.toasts.at(-1).type, "success")

  // Subagents auto-compact can be on while the main session auto-compact is off.
  gui.calls.length = 0
  open()
  await new Promise((resolve) => setTimeout(resolve, 15))
  tree = gui.dialogTree()
  gui
    .walk(tree, (entry) => entry.kind === "frame" && entry.props.key === "auto-compact-subagents-toggle")
    .at(0)
    .props.onPress()
  tree = gui.dialogTree()
  mainEditor().SetText("")
  gui
    .walk(tree, (entry) => entry.kind === "field" && entry.props.key === "edit-auto-compact-subagent-threshold")
    .at(0)
    .props.editor.SetText("60k")
  tree = gui.dialogTree()
  gui
    .walk(tree, (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  calls = gui.calls.filter((entry) => entry.method === "setSessionAutoCompact")
  assert.deepEqual(calls.at(-1).input, { sessionID: "ses_1", tokens: 0, subagentTokens: 60000, subagentQueue: false })
  tree = slot.render(gui.view, { sessionId: "ses_1", active: true })
  assert.equal(gui.walk(tree, (entry) => entry.kind === "button")[0].props.text, "Auto-compact · Off")
  assert.equal(gui.toasts.at(-1).type, "success")
})

test("GUI Providers+ has no thinking picker; model Settings shows real max input/output values without max context", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["a"],
    modelDetails: [{ id: "a", name: "Model A", context: 128000, output: 4096, thinking: { toggle: true, efforts: ["low", "high"] } }],
  }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    props: { sessionId: "ses_think" },
    select: ["input", "64000"],
    prompt: "64000",
    rpcResults: {
      getSessionContext: { sessionID: "ses_think", providerID: "proxy", modelID: "a" },
      setModelLimit: { ok: true, message: "Max input saved.", limit: { input: 64000 }, persisted: true },
    },
  })
  const hasBadge = (text) => gui.walk(gui.tree(), (entry) => entry.kind === "badge" && entry.props.text === text).length > 0
  assert.equal(hasBadge("chat think: unset"), false)
  assert.equal(hasBadge("thinking"), true)
  assert.equal(hasBadge("thinking in model picker"), false)
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Limits"), false)
  const settingsButton = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Model settings a").at(0)
  assert.ok(settingsButton, "model row has a gear settings icon button")
  assert.equal(settingsButton.props.icon, "settings-gear")
  assert.equal(settingsButton.props.variant, "ghost")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Settings"), false, "no text Settings button remains")
  settingsButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(gui.calls.some((entry) => entry.method === "setSessionThinking"), false)
  assert.equal(gui.calls.some((entry) => entry.method === "setModelThinking"), false)
  const call = gui.calls.find((entry) => entry.method === "setModelLimit")
  assert.deepEqual(call.input, { providerID: "proxy", modelID: "a", input: 64000 })
  assert.equal(gui.toasts.at(-1).type, "success")
})

test("GUI Edit provider opens a modal that shows the provider and saves ID, name and base URL", async () => {
  const provider = {
    id: "proxy",
    name: "My Proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["a"],
    modelDetails: [{ id: "a", name: "Model A" }],
  }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    rpcResults: {
      updateProvider: { ok: true, providerID: "proxy2", message: "Provider 'proxy' renamed to 'proxy2'." },
    },
  })
  const editButton = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Edit provider").at(0)
  assert.ok(editButton, "detail view has an Edit provider icon button")
  assert.equal(editButton.props.icon, "edit")
  assert.equal(editButton.props.variant, "ghost")
  editButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  const open = gui.openedDialog()
  assert.ok(open, "pressing Edit opens the modal")
  assert.equal(open.id, "edit-provider")
  assert.deepEqual(open.data, { providerID: "proxy" })
  const tree = gui.dialogTree()
  const texts = gui.walk(tree, (entry) => entry.kind === "text").map((entry) => String(entry.props.text ?? ""))
  assert.equal(texts.some((text) => text === "Edit provider — proxy"), true, "modal has its own header")
  assert.equal(texts.some((text) => text.includes("proxy (My Proxy)")), true, "modal says which provider is edited")
  for (const label of ["Provider ID", "Display name", "Base URL"]) {
    assert.equal(texts.includes(label), true, `modal shows the ${label} label`)
  }
  const fields = gui.walk(tree, (entry) => entry.kind === "field")
  assert.equal(fields.length, 3, "modal shows ID, name and base URL fields at once")
  assert.deepEqual(
    fields.map((entry) => entry.props.editor.Text()),
    ["proxy", "My Proxy", "https://api.example.com/v1"],
  )

  fields[0].props.editor.SetText("proxy2")
  fields[1].props.editor.SetText("Renamed Proxy")
  fields[2].props.editor.SetText("https://api2.example.com/v1")
  gui
    .walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const call = gui.calls.find((entry) => entry.method === "updateProvider")
  assert.deepEqual(call.input, {
    providerID: "proxy",
    newProviderID: "proxy2",
    name: "Renamed Proxy",
    baseURL: "https://api2.example.com/v1",
  })
  assert.equal(gui.openedDialog(), null, "modal closes after a successful save")
  assert.equal(gui.toasts.at(-1).type, "success")
  assert.equal(gui.selected(), "proxy2")
})

test("GUI Edit provider modal shows errors, sends only changed fields, and cancels", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["a"],
    modelDetails: [{ id: "a", name: "Model A" }],
  }
  let rpcResults = {
    updateProvider: { ok: false, message: "Provider 'other' already exists in opencode.json" },
  }
  const gui = await createGui({ providers: [provider], rpcResults })
  const editButton = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Edit provider proxy").at(0)
  assert.ok(editButton, "provider list row has an Edit icon button")
  assert.equal(editButton.props.icon, "edit")
  editButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.openedDialog()?.id, "edit-provider")

  const fields = gui.walk(gui.dialogTree(), (entry) => entry.kind === "field")
  fields[0].props.editor.SetText("other")
  gui
    .walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const call = gui.calls.find((entry) => entry.method === "updateProvider")
  assert.deepEqual(call.input, { providerID: "proxy", newProviderID: "other" }, "unchanged fields are not sent")
  assert.ok(gui.openedDialog(), "modal stays open on an error")
  assert.equal(
    gui.walk(gui.dialogTree(), (entry) => entry.kind === "text").some((entry) =>
      String(entry.props.text ?? "").includes("already exists"),
    ),
    true,
    "server error shows inside the modal",
  )

  gui
    .walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Cancel")
    .at(0)
    .props.onPress()
  assert.equal(gui.openedDialog(), null, "Cancel closes the modal")
})

test("GUI Edit account modal loads the key hidden as dots and an eye button reveals or hides it", async () => {
  const secret = "sk-test-account-one"
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["a"],
    modelDetails: [{ id: "a", name: "Model A" }],
    accounts: [{ id: "cred_1", label: "Personal", method: "key", active: true }],
  }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    rpcResults: {
      getAccountKey: { ok: true, providerID: "proxy", accountID: "cred_1", apiKey: secret, message: "API key loaded." },
      editAccount: { ok: true, message: "Account updated." },
    },
  })
  const editButton = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Edit account Personal").at(0)
  assert.ok(editButton, "account row has an Edit icon button")
  assert.equal(editButton.props.icon, "edit")
  assert.equal(editButton.props.variant, "ghost")
  editButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.openedDialog()?.id, "edit-account")
  const fields = () => gui.walk(gui.dialogTree(), (entry) => entry.kind === "field")
  const eye = () =>
    gui.walk(gui.dialogTree(), (entry) => entry.kind === "iconButton" && String(entry.props.key ?? "").includes("eye"))[0]
  assert.equal(fields().length, 2, "name and API key fields are shown")
  assert.match(fields()[1].props.editor.Text(), /^•+$/, "the current key is shown as dots by default")
  assert.equal(fields()[1].props.editor.Text().includes(secret), false, "the hidden field holds no key text")
  assert.equal(fields()[1].props.readOnly, true, "the hidden dots field takes no typing")
  const hiddenFieldKey = fields()[1].props.key
  assert.equal(eye().props.icon, "outline-eye-slash", "the hidden state shows a slashed eye")
  assert.equal(eye().props.label, "Show API key")
  assert.equal(eye().props.color, "icon-strong", "the eye is white in the hidden state")
  assert.equal(eye().props.pin?.right !== undefined, true, "the eye button sits inside the field on the right")
  const editTexts = gui.walk(gui.dialogTree(), (entry) => entry.kind === "text").map((entry) => String(entry.props.text ?? ""))
  assert.equal(editTexts.some((text) => text.includes("hidden as dots")), false, "the note under the API key is removed")
  assert.equal(editTexts.some((text) => text.includes("eye button")), false, "no eye hint note under the field")
  eye().props.onPress()
  assert.equal(fields()[1].props.editor.Text(), secret, "the eye reveals the current key in the editable field")
  assert.equal(fields()[1].props.readOnly, false, "the visible key field takes typing")
  assert.notEqual(fields()[1].props.key, hiddenFieldKey, "the keyed field is replaced when the view changes")
  assert.equal(eye().props.icon, "outline-eye", "the visible state shows an open eye")
  assert.equal(eye().props.label, "Hide API key")
  assert.equal(eye().props.color, "icon-strong", "the eye is white in the visible state")
  eye().props.onPress()
  assert.match(fields()[1].props.editor.Text(), /^•+$/, "the eye hides the key as dots again")
  assert.equal(fields()[1].props.readOnly, true, "the hidden field is read-only again")
  assert.equal(eye().props.icon, "outline-eye-slash")

  fields()[0].props.editor.SetText("Personal 2")
  gui
    .walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Save")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const call = gui.calls.find((entry) => entry.method === "editAccount")
  assert.deepEqual(call.input, { providerID: "proxy", accountID: "cred_1", label: "Personal 2" })
  assert.equal(gui.openedDialog(), null, "modal closes after save")

  gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Edit account Personal").at(0).props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(fields()[1].props.readOnly, true, "the key is hidden again when the modal reopens")
  assert.match(fields()[1].props.editor.Text(), /^•+$/, "the reopened field shows dots")
})

test("GUI Add account and Add provider modals include a white eye button for the API key", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 0, modelIDs: [], accounts: [] }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    rpcResults: {
      addAccount: { ok: true, message: "Account added." },
      addProvider: { ok: true, message: "Provider added." },
    },
  })
  const addAccountButton = gui.buttons().find((entry) => entry.props.text === "Add account")
  assert.ok(addAccountButton, "account section has an Add account button")
  addAccountButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.openedDialog()?.id, "add-account")
  const accountFields = () => gui.walk(gui.dialogTree(), (entry) => entry.kind === "field")
  const accountEye = () =>
    gui.walk(gui.dialogTree(), (entry) => entry.kind === "iconButton" && String(entry.props.key ?? "").includes("eye"))[0]
  assert.equal(accountFields().length, 2)
  assert.equal(accountFields()[1].props.readOnly, false, "the new account key starts visible and editable")
  assert.equal(accountEye().props.icon, "outline-eye")
  assert.equal(accountEye().props.color, "icon-strong")
  accountFields()[0].props.editor.SetText("New Account")
  accountFields()[1].props.editor.SetText("sk-test-new-account")
  accountEye().props.onPress()
  assert.match(accountFields()[1].props.editor.Text(), /^•+$/, "the eye hides the new account key as dots")
  assert.equal(accountFields()[1].props.readOnly, true)
  assert.equal(accountEye().props.icon, "outline-eye-slash")
  assert.equal(accountEye().props.color, "icon-strong")
  gui
    .walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Add account")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const addAccountCall = gui.calls.find((entry) => entry.method === "addAccount")
  assert.deepEqual(addAccountCall.input, {
    providerID: "proxy",
    label: "New Account",
    apiKey: "sk-test-new-account",
  })
  assert.equal(gui.openedDialog(), null)

  const addProviderButton = gui.buttons().find((entry) => entry.props.text === "Add provider")
  assert.ok(addProviderButton, "header has an Add provider button")
  addProviderButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.openedDialog()?.id, "add-provider")
  const providerFields = () => gui.walk(gui.dialogTree(), (entry) => entry.kind === "field")
  const providerEye = () =>
    gui.walk(gui.dialogTree(), (entry) => entry.kind === "iconButton" && String(entry.props.key ?? "").includes("eye"))[0]
  assert.equal(providerFields().length, 4, "provider modal has ID, name, URL and API key fields")
  assert.equal(providerEye().props.icon, "outline-eye")
  assert.equal(providerEye().props.color, "icon-strong")
  providerFields()[0].props.editor.SetText("new-proxy")
  providerFields()[1].props.editor.SetText("New Proxy")
  providerFields()[2].props.editor.SetText("https://api.new.example/v1")
  providerFields()[3].props.editor.SetText("sk-test-new-provider")
  providerEye().props.onPress()
  assert.match(providerFields()[3].props.editor.Text(), /^•+$/, "the eye hides the new provider key as dots")
  assert.equal(providerFields()[3].props.readOnly, true)
  assert.equal(providerEye().props.color, "icon-strong")
  assert.equal(
    gui.walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Anthropic Messages").length,
    0,
    "API style is inferred by the server; no manual selector is shown",
  )
  gui
    .walk(gui.dialogTree(), (entry) => entry.kind === "button" && entry.props.text === "Add provider")
    .at(0)
    .props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const addProviderCall = gui.calls.find((entry) => entry.method === "addProvider")
  assert.deepEqual(addProviderCall.input, {
    providerID: "new-proxy",
    baseURL: "https://api.new.example/v1",
    name: "New Proxy",
    apiKey: "sk-test-new-provider",
  })
  assert.equal(gui.openedDialog(), null)
})

test("GUI plugin manifest version matches the package version", () => {
  const manifest = fs.readFileSync(path.join(root, "packages/v2/gui/plugin.toml"), "utf8")
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "packages/v2/package.json"), "utf8"))
  const version = /^version = "([^"]+)"$/m.exec(manifest)?.[1]
  assert.equal(version, pkg.version, "gui/plugin.toml version must match packages/v2/package.json")
  assert.match(manifest, /^contract = "1\.22"$/m)
})

test("GUI model Settings dialog shows effective max input (not default) and no max context option", async () => {
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 1,
    modelIDs: ["a"],
    modelDetails: [{ id: "a", name: "Model A", context: 128000, output: 4096 }],
  }
  let shown = null
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    select: (options) => {
      shown = options
      return null
    },
  })
  const settingsButton = gui.walk(gui.tree(), (entry) => entry.kind === "iconButton" && entry.props.label === "Model settings a").at(0)
  assert.ok(settingsButton, "model row has a gear settings icon button")
  assert.equal(settingsButton.props.icon, "settings-gear")
  assert.equal(gui.buttons().some((entry) => entry.props.text === "Settings"), false, "no text Settings button remains")
  settingsButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 25))
  const labels = (shown ?? []).map((entry) => entry.label)
  assert.equal(labels.some((label) => label === "Max input: 128000"), true, "effective input value is shown")
  assert.equal(labels.some((label) => /default/.test(label)), false, "no default label for max input")
  assert.equal(labels.some((label) => /max context/i.test(label)), false, "max context option removed")
  assert.equal(labels.some((label) => label === "Max output: 4096"), true)
})
