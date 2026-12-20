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
          if (name === "text") return node("text", { text: args[0], ...(args[1] ?? {}) })
          if (name === "badge") return node("badge", args[0] ?? {})
          if (name === "button") return node("button", args[0] ?? {})
          if (name === "switch") return node("switch", args[0] ?? {})
          if (name === "iconButton") return node("iconButton", args[0] ?? {})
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

async function createGui({ selected = "", providers = [], props = {}, statusExtra = {}, rpcResults = {}, prompt = null } = {}) {
  const memories = new Map([
    ["providers.selected", selected],
    ["providers.cache", { list: providers }],
  ])
  const calls = []
  const toasts = []
  const handlers = {}
  const services = {}
  let panelRender
  let defineWindow
  let currentStatus = providers
  let pendingAuto
  let resolveAuto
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
    AddPanel(definition) {
      panelRender = definition.render
      return { Withdraw() {} }
    },
    AddSettingsPage: () => ({ Withdraw() {} }),
    AddCommand: () => ({ Withdraw() {} }),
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
        const result = await pendingAuto
        return { ok: true, json: { output: result } }
      }
      if (method in rpcResults) return { ok: true, json: { output: rpcResults[method] } }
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
  services.Layout = { OpenPanel() {}, OpenSettings() {} }
  services.Dialog = {
    PromptAsync: async () => (typeof prompt === "function" ? prompt() : prompt),
    SelectAsync: async () => null,
    ConfirmAsync: async () => false,
  }
  services.Toast = {
    Success: (title, description) => toasts.push({ type: "success", title, description }),
    Error: (title, description) => toasts.push({ type: "error", title, description }),
    Info: (title, description) => toasts.push({ type: "info", title, description }),
  }
  services.App = { Route: () => ({ kind: "session" }) }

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
  const switches = () => walk(tree(), (entry) => entry.kind === "switch")
  const hasLabel = (label) =>
    walk(tree(), (entry) => (entry.kind === "text" || entry.kind === "button") && String(entry.props.text ?? "") === label).length > 0

  return {
    calls,
    toasts,
    handlers,
    switches,
    hasLabel,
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
  assert.equal(gui.switches()[0].props.disabled, true)
  assert.equal(gui.calls.filter((call) => call.method === "status").length, statusCalls, "no status reload")

  gui.resolveAutoRefresh({ ok: true, message: "Auto refresh enabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: true, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.switches().length, 1, "detail view stays open")
  assert.equal(gui.switches()[0].props.checked, true)
  assert.equal(gui.switches()[0].props.disabled, false)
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
  assert.equal(gui.switches()[0].props.disabled, true, "still busy until the retry resolves")
  gui.resolveAutoRefresh({ ok: true, message: "Auto refresh enabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: true, persisted: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(gui.switches()[0].props.checked, true)
  assert.equal(gui.switches()[0].props.disabled, false)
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

test("GUI shows the provider request timeout from status and saves a new value", async () => {
  const gui = await createGui({
    statusExtra: { requestTimeoutSeconds: 180 },
    prompt: "60",
    rpcResults: {
      setRequestTimeout: { ok: true, message: "Provider request timeout set to 60s.", requestTimeoutSeconds: 60, persisted: true },
    },
  })
  assert.equal(gui.hasLabel("Provider request timeout"), true)
  assert.equal(gui.hasLabel("Change (180s)"), true)
  gui.buttons().find((entry) => entry.props.text === "Change (180s)").props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  const call = gui.calls.find((entry) => entry.method === "setRequestTimeout")
  assert.deepEqual(call.input, { seconds: 60 })
  assert.equal(gui.hasLabel("Change (60s)"), true)
  assert.equal(gui.toasts.at(-1).type, "success")
})

test("GUI session context card shows used and auto-compact tokens and can change the threshold", async () => {
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "Model A" }] }
  const gui = await createGui({
    selected: "proxy",
    providers: [provider],
    props: { sessionId: "ses_1" },
    prompt: "50000",
    rpcResults: {
      getSessionContext: {
        sessionID: "ses_1",
        providerID: "proxy",
        modelID: "a",
        defaultContext: 128000,
        autoCompactAt: 100000,
        usedTokens: 25000,
      },
      setSessionAutoCompact: {
        ok: true,
        message: "Session auto-compact set at 50k tokens.",
        sessionID: "ses_1",
        autoCompactAt: 50000,
      },
    },
  })
  assert.equal(gui.hasLabel("Session context"), true)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(gui.texts().some((text) => text.includes("Used: 25k tokens")), true)
  assert.equal(gui.hasLabel("Auto-compact: queues at 100k tokens (does not interrupt the AI)."), true)
  assert.equal(gui.hasLabel("Off"), true)
  gui.buttons().find((entry) => entry.props.text === "Change auto-compact").props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 15))
  const call = gui.calls.find((entry) => entry.method === "setSessionAutoCompact")
  assert.deepEqual(call.input, { sessionID: "ses_1", tokens: 50000 })
  assert.equal(gui.hasLabel("Auto-compact: queues at 50k tokens (does not interrupt the AI)."), true)
  assert.equal(gui.toasts.at(-1).type, "success")
})
