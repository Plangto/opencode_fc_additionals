import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import tui, { id as tuiID } from "../../packages/v2/dist/v2/tui.js"
import { rpcApi } from "../../packages/v2/dist/v2/client.js"
import { createProvidersModel } from "../../packages/v2/dist/v2/providers-ui.js"
import { runAddModel } from "../../packages/v2/dist/v2/flows.js"
import { RPC_ID } from "../../packages/v2/dist/v2/rpc.js"
import { assertNoSecret, until } from "./helpers.mjs"

function createContext({ prompts = [], confirms = [], selects = [], responses = {}, location = { directory: "/remote/project" }, noLocation = false } = {}) {
  const layers = []
  const toasts = []
  const calls = []
  const claims = []
  const shows = []
  const dialogSets = []
  let clears = 0
  const released = []
  let rendering = false
  const ctx = {
    options: {},
    location: noLocation ? undefined : location,
    keymap: {
      // Mirrors 2.0.21: layers must be created while a component renders.
      layer: (factory) => {
        if (!rendering) throw new Error("Keymap.Provider is missing")
        layers.push(factory())
      },
    },
    ui: {
      slot: (claim) => {
        claims.push(claim)
        // Only the app claim renders nothing; button claims return JSX that needs the
        // host renderer, so the mock records them without executing their render.
        if (claim.append === "app") {
          rendering = true
          try {
            const element = claim.render({})
            if (element !== null) throw new Error("app claim must render nothing")
          } finally {
            rendering = false
          }
        }
        return () => released.push(claim)
      },
      toast: { show: (options) => toasts.push(options) },
      dialog: {
        prompt: async (options) => {
          calls.push({ type: "prompt", title: options.title, description: options.description, placeholder: options.placeholder })
          return prompts.shift()
        },
        confirm: async (options) => {
          calls.push({ type: "confirm", title: options.title })
          return confirms.shift()
        },
        select: async (options) => {
          calls.push({ type: "select", title: options.title, optionCount: options.options.length })
          // Empty queue: pick the first option (mirrors the wizard's default).
          return selects.length > 0 ? selects.shift() : options.options[0]?.value
        },
        show: (render, onClose) => {
          calls.push({ type: "show" })
          shows.push({ render, onClose })
        },
        set: (options) => dialogSets.push(options),
        clear: () => {
          clears++
        },
      },
    },
    client: {
      rpc: (definition) => {
        assert.equal(definition.id, RPC_ID)
        const method = (name) => async (input, options) => {
          calls.push({ type: "rpc", name, input, options })
          const queue = responses[name]
          const next = Array.isArray(queue) ? queue.shift() : queue
          if (next instanceof Error) throw next
          if (typeof next === "object" && next?.throw) throw next.throw
          return next
        }
        return {
          status: method("status"),
          refresh: method("refresh"),
          addProvider: method("addProvider"),
          addModel: method("addModel"),
          setAutoRefresh: method("setAutoRefresh"),
        }
      },
    },
  }
  return { ctx, layers, toasts, calls, claims, shows, dialogSets, get clears() { return clears }, released }
}

function command(layers, slash) {
  assert.equal(layers.length, 1)
  const found = layers[0].commands.find((c) => c.slash?.name === slash)
  assert.ok(found, `command /${slash}`)
  return found
}

test("default export is a V2 TUI definition { id, setup } registering one keymap layer plus clickable Providers+ entries", async () => {
  assert.equal(tui.id, tuiID)
  assert.equal(typeof tui.setup, "function")
  const { ctx, layers, claims, released } = createContext()
  const cleanup = await tui.setup(ctx)
  assert.equal(claims.length, 3)
  assert.deepEqual(claims.map((c) => c.append), ["app", "prompt.footer.status", "home.footer.status"])
  assert.equal(typeof claims[0].render, "function")
  for (const claim of claims.slice(1)) assert.equal(typeof claim.render, "function")
  assert.equal(layers.length, 1)
  assert.equal(layers[0].mode, "global")
  const commands = layers[0].commands
  assert.deepEqual(commands.map((c) => c.id), [
    "dynamic-providers.providers",
    "dynamic-providers.add",
    "dynamic-providers.add-model",
    "dynamic-providers.reload",
  ])
  assert.deepEqual(commands.map((c) => c.slash), [
    { name: "providers" },
    { name: "add-provider" },
    { name: "add-model", aliases: ["add-models"] },
    { name: "reload-models", aliases: ["refresh-models"] },
  ])
  for (const c of commands) {
    assert.equal(c.palette, true)
    assert.equal(typeof c.run, "function")
  }
  await cleanup()
  assert.equal(released.length, 3, "all slot claims released on cleanup")
})

test("/providers opens the Providers+ dialog", async () => {
  const { ctx, layers, shows, dialogSets } = createContext()
  await tui.setup(ctx)
  await command(layers, "providers").run()
  assert.equal(shows.length, 1)
  assert.equal(typeof shows[0].render, "function", "dialog show receives a render function")
  assert.deepEqual(dialogSets, [{ size: "large", centered: true }])
  // The dialog fetches status when the host renders it; the model below is tested directly.
})

test("calling keymap.layer outside a render fails like the real host (regression for setup-time registration)", () => {
  const { ctx } = createContext()
  assert.throws(() => ctx.keymap.layer(() => ({ commands: [] })), /Keymap.Provider is missing/)
})

test("each setup generation registers exactly one layer (no duplicate commands)", async () => {
  for (let i = 0; i < 3; i++) {
    const { ctx, layers } = createContext()
    await tui.setup(ctx)
    assert.equal(layers.length, 1)
  }
})

test("/add-provider wizard routes discovery+persist to the server with explicit location", async () => {
  const { ctx, layers, toasts, calls } = createContext({
    prompts: [" my-proxy ", "https://api.example.com/v1", "sk-test-wizard"],
    responses: { addProvider: { ok: true, message: "Provider 'my-proxy' added with 3 model(s).", modelCount: 3, configPath: "/remote/project/opencode.jsonc", credentialStored: true, warnings: [] } },
  })
  await tui.setup(ctx)
  await command(layers, "add-provider").run()
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.equal(rpcCalls.length, 1)
  assert.deepEqual(rpcCalls[0].input, { providerID: "my-proxy", baseURL: "https://api.example.com/v1", apiKey: "sk-test-wizard" })
  assert.deepEqual(rpcCalls[0].options, { location: { directory: "/remote/project" } })
  assert.equal(toasts.at(-1).variant, "success")
  assertNoSecret(toasts, "toasts")
})

test("/add-provider duplicate asks to confirm overwrite; confirm retries with overwrite", async () => {
  const { ctx, layers, calls, toasts } = createContext({
    prompts: ["dup", "http://127.0.0.1:1/v1", ""],
    confirms: [true],
    responses: {
      addProvider: [
        { ok: false, code: "duplicate", message: "exists" },
        { ok: true, message: "Provider 'dup' updated with 1 model(s).", modelCount: 1, configPath: "/remote/project/opencode.jsonc", credentialStored: false, warnings: [] },
      ],
    },
  })
  await tui.setup(ctx)
  await command(layers, "add-provider").run()
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.equal(rpcCalls.length, 2)
  assert.equal("apiKey" in rpcCalls[0].input, false, "empty key is not sent")
  assert.equal(rpcCalls[1].input.overwrite, true)
  // Update outcome only: the success toast, never a cancellation.
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /^Provider 'dup' updated with 1 model\(s\)\./)
  assert.equal(toasts.some((t) => /cancel/i.test(`${t.title ?? ""} ${t.message}`)), false)
})

test("/add-provider duplicate cancel performs no further calls", async () => {
  const { ctx, layers, calls, toasts } = createContext({
    prompts: ["dup", "http://127.0.0.1:1/v1", ""],
    confirms: [false],
    responses: { addProvider: [{ ok: false, code: "duplicate", message: "exists" }] },
  })
  await tui.setup(ctx)
  await command(layers, "add-provider").run()
  assert.equal(calls.filter((c) => c.type === "rpc").length, 1)
  assert.match(toasts.at(-1).message, /cancelled/)
})

test("/add-provider cancel at any prompt or invalid input makes no RPC call", async () => {
  for (const prompts of [[undefined], ["ok", undefined], ["ok", "https://x.test/v1", undefined], ["bad id!"], ["ok", "not-a-url"]]) {
    const { ctx, layers, calls } = createContext({ prompts: [...prompts] })
    await tui.setup(ctx)
    await command(layers, "add-provider").run()
    assert.equal(calls.filter((c) => c.type === "rpc").length, 0, JSON.stringify(prompts))
  }
})

test("/add-provider surfaces server failures and RPC errors as error toasts", async () => {
  const failing = createContext({
    prompts: ["p", "https://x.test/v1", ""],
    responses: { addProvider: { ok: false, code: "discovery_failed", message: "Failed to discover models: HTTP 401" } },
  })
  await tui.setup(failing.ctx)
  await command(failing.layers, "add-provider").run()
  assert.equal(failing.toasts.at(-1).variant, "error")
  assert.match(failing.toasts.at(-1).message, /HTTP 401/)

  const unavailable = createContext({
    prompts: ["p", "https://x.test/v1", ""],
    responses: { addProvider: { throw: { type: "rpc.unavailable", message: "RPC is unavailable" } } },
  })
  await tui.setup(unavailable.ctx)
  await command(unavailable.layers, "add-provider").run()
  assert.match(unavailable.toasts.at(-1).message, /RPC is unavailable/)
})

test("/reload-models calls refresh over RPC and reports counts", async () => {
  const { ctx, layers, calls, toasts } = createContext({
    noLocation: true,
    responses: { refresh: { providerCount: 1, totalModels: 4, failures: 0, updatedProviderIds: ["p"], warnings: [], errors: [], providers: [] } },
  })
  await tui.setup(ctx)
  await command(layers, "reload-models").run()
  const rpcCall = calls.find((c) => c.type === "rpc")
  assert.equal(rpcCall.name, "refresh")
  assert.equal(rpcCall.options, undefined)
  assert.match(toasts.at(-1).message, /Reloaded 4 model\(s\) from 1 provider/)
  assert.equal(toasts.at(-1).variant, "success")
})

test("the emitted TUI modules have no filesystem, server or network imports", async () => {
  const specifiersOf = async (file) => {
    const source = await fs.readFile(new URL(`../../packages/v2/dist/v2/${file}`, import.meta.url), "utf8")
    const specifiers = [...source.matchAll(/^(?:import|export) .*?from "([^"]+)"/gm)].map((m) => m[1])
    return [...new Set(specifiers)].sort()
  }
  // tui.js and its JSX view may only import sibling modules and the host-provided OpenTUI
  // runtime aliases; rpc.js stays dependency-free.
  assert.deepEqual(await specifiersOf("tui.js"), ["./client.js", "./flows.js", "./providers-ui.js"])
  assert.deepEqual(await specifiersOf("providers-ui.js"), ["./client.js", "./flows.js", "@opentui/solid/jsx-runtime", "solid-js"])
  assert.deepEqual(await specifiersOf("flows.js"), ["./client.js"])
  assert.deepEqual(await specifiersOf("client.js"), ["./rpc.js"])
  const rpcSource = await fs.readFile(new URL("../../packages/v2/dist/v2/rpc.js", import.meta.url), "utf8")
  assert.equal(/^import /m.test(rpcSource), false)
  for (const file of ["tui.js", "providers-ui.js", "flows.js", "client.js"]) {
    const source = await fs.readFile(new URL(`../../packages/v2/dist/v2/${file}`, import.meta.url), "utf8")
    assert.equal(/node:|fetch\(/.test(source), false, `${file} stays free of fs/network access`)
  }
})

test("the API key prompt warns, before typing, that input is not masked (2.0.21 prompt has no mask option)", async () => {
  const { ctx, layers, calls } = createContext({ prompts: ["p", "https://x.test/v1", undefined] })
  await tui.setup(ctx)
  await command(layers, "add-provider").run()
  const keyPrompt = calls.filter((c) => c.type === "prompt")[2]
  assert.match(keyPrompt.title, /NOT masked/)
  assert.match(keyPrompt.description, /plain text on screen/)
  assert.doesNotMatch(keyPrompt.placeholder, /sk-/)
  assert.doesNotMatch(`${keyPrompt.title} ${keyPrompt.description}`, /\/connect (masks|is masked|hides)/, "no promise about other UIs masking")
})

test("/add-provider shows approval-required and malformed server results as errors", async () => {
  const approval = createContext({
    prompts: ["p", "https://x.test/v1", ""],
    responses: { addProvider: { ok: false, code: "approval_required", message: "enter the API key again to authorize it" } },
  })
  await tui.setup(approval.ctx)
  await command(approval.layers, "add-provider").run()
  assert.equal(approval.toasts.at(-1).variant, "error")
  assert.match(approval.toasts.at(-1).message, /enter the API key again/)

  const malformed = createContext({ prompts: ["p", "https://x.test/v1", ""], responses: { addProvider: { ok: true } } })
  await tui.setup(malformed.ctx)
  await command(malformed.layers, "add-provider").run()
  assert.equal(malformed.toasts.at(-1).variant, "error")
  assert.match(malformed.toasts.at(-1).message, /unexpected response/)
})

test("/add-model lists providers from status, calls addModel with explicit location and succeeds", async () => {
  const { ctx, layers, calls, toasts } = createContext({
    selects: ["proxy"],
    prompts: ["manual-1, manual-2"],
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 2, modelIDs: ["a", "b"] }] },
      addModel: {
        ok: true,
        message: "Added 2 model(s) to 'proxy' in /remote/project/opencode.jsonc.",
        added: ["manual-1", "manual-2"],
        skipped: [],
        configPath: "/remote/project/opencode.jsonc",
        discoveryKept: true,
      },
    },
  })
  await tui.setup(ctx)
  await command(layers, "add-model").run()
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.deepEqual(rpcCalls.map((c) => c.name), ["status", "addModel"])
  assert.deepEqual(rpcCalls[0].input, {})
  assert.deepEqual(rpcCalls[0].options, { location: { directory: "/remote/project" } })
  assert.deepEqual(rpcCalls[1].input, { providerID: "proxy", modelIDs: ["manual-1", "manual-2"] })
  assert.deepEqual(rpcCalls[1].options, { location: { directory: "/remote/project" } })
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /Added 2 model\(s\)/)
})

test("/add-model with a known provider skips the picker (Providers+ detail flow)", async () => {
  const { ctx, calls } = createContext({
    prompts: ["manual-1, manual-2"],
    responses: {
      addModel: {
        ok: true,
        message: "Added 2 model(s) to 'proxy'.",
        added: ["manual-1", "manual-2"],
        skipped: [],
        configPath: "/remote/project/opencode.jsonc",
        discoveryKept: true,
      },
    },
  })
  const ok = await runAddModel(ctx, "proxy")
  assert.equal(ok, true)
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => c.name), ["addModel"], "no provider picker roundtrip")
  assert.deepEqual(calls.find((c) => c.type === "rpc").input, { providerID: "proxy", modelIDs: ["manual-1", "manual-2"] })
})

test("/add-model surfaces a failure result without success-only fields as the server message", async () => {
  const { ctx, layers, calls, toasts } = createContext({
    selects: ["proxy"],
    prompts: ["bad#id"],
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 0, modelIDs: [] }] },
      addModel: { ok: false, code: "invalid", message: "No model was added. Skipped: bad#id." },
    },
  })
  await tui.setup(ctx)
  await command(layers, "add-model").run()
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => c.name), ["status", "addModel"])
  assert.equal(toasts.at(-1).variant, "error")
  assert.match(toasts.at(-1).message, /No model was added/)
  assert.doesNotMatch(toasts.at(-1).message, /unexpected response/)
})

test("/add-model warns when no configured provider has a base URL and rejects a malformed status response", async () => {
  const empty = createContext({ responses: { status: { providers: [] } } })
  await tui.setup(empty.ctx)
  await command(empty.layers, "add-model").run()
  assert.match(empty.toasts.at(-1).message, /No providers with a base URL configured/)

  const malformed = createContext({ responses: { status: { providers: [{ id: "proxy" }] } } })
  await tui.setup(malformed.ctx)
  await command(malformed.layers, "add-model").run()
  assert.equal(malformed.toasts.at(-1).variant, "error")
  assert.match(malformed.toasts.at(-1).message, /unexpected response/)
})

test("/reload-models reports a cancelled refresh as a warning", async () => {
  const { ctx, layers, toasts } = createContext({
    responses: { refresh: { providerCount: 0, totalModels: 0, failures: 0, updatedProviderIds: [], warnings: [], errors: ["Cancelled: aborted"], providers: [], cancelled: true } },
  })
  await tui.setup(ctx)
  await command(layers, "reload-models").run()
  assert.equal(toasts.at(-1).variant, "warning")
  assert.match(toasts.at(-1).message, /Cancelled/)
})

// ── Providers+ model (the dialog state machine, tested without the host renderer) ──

const STATUS_PROVIDERS = [
  { id: "proxy", baseURL: "https://api.example.com/v1", models: 2, modelIDs: ["a", "b"] },
  { id: "other", baseURL: "https://other.example/v1", models: 1, modelIDs: ["c"], lastError: "HTTP 401" },
]

async function createModel({ responses = {}, prompts = [], confirms = [], selects = [], onReopen = undefined, select = undefined } = {}) {
  const env = createContext({ responses, prompts, confirms, selects })
  const created = createProvidersModel(env.ctx, { api: rpcApi(env.ctx), ...(select ? { select } : {}), ...(onReopen ? { onReopen } : {}) })
  await until(() => created.loaded(), 2000, "initial status load")
  // Re-declare the live getter: spreading env would snapshot `clears` as a plain value.
  return { model: created, ...env, get clears() { return env.clears } }
}

test("Providers+ lists providers (always with add-provider) and opens a detail view", async () => {
  const { model } = await createModel({ responses: { status: { providers: STATUS_PROVIDERS } } })
  assert.deepEqual(model.rows().map((row) => row.kind), ["add-provider", "provider", "provider"])
  assert.equal(model.rows()[0].kind, "add-provider", "add-provider is always offered")
  assert.equal(model.providers().find((p) => p.id === "other").lastError, "HTTP 401")

  model.activate(1)
  assert.equal(model.view(), "detail")
  assert.equal(model.selected(), "proxy")
  assert.deepEqual(model.rows().map((row) => row.kind), ["action", "action", "action", "action"])

  model.move(1)
  model.move(1)
  assert.equal(model.cursor(), 2)
  model.back()
  assert.equal(model.view(), "list")
  assert.equal(model.selected(), undefined)
})

test("Providers+ auto refresh toggle calls setAutoRefresh and updates the state in place", async () => {
  const { model, calls, toasts } = await createModel({
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] }] },
      setAutoRefresh: [
        { ok: true, message: "Auto refresh enabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: true, persisted: true, configPath: "/remote/project/opencode.jsonc" },
        { ok: true, message: "Auto refresh disabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: false, persisted: true },
      ],
    },
  })
  model.activate(1)
  await model.toggleAutoRefresh()
  const toggles = calls.filter((c) => c.type === "rpc" && c.name === "setAutoRefresh")
  assert.deepEqual(toggles[0].input, { providerID: "proxy", enabled: true })
  assert.deepEqual(toggles[0].options, { location: { directory: "/remote/project" } })
  assert.equal(model.providers()[0].autoRefresh, true)
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /enabled/)

  await model.toggleAutoRefresh()
  assert.deepEqual(calls.filter((c) => c.type === "rpc" && c.name === "setAutoRefresh")[1].input, { providerID: "proxy", enabled: false })
  assert.equal(model.providers()[0].autoRefresh, undefined, "off is represented as absent")
})

test("Providers+ toggle failure surfaces the server message and keeps the state", async () => {
  const { model, toasts } = await createModel({
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] }] },
      setAutoRefresh: { ok: false, code: "config_error", message: "saving the setting failed: malformed config" },
    },
  })
  model.activate(1)
  await model.toggleAutoRefresh()
  assert.equal(toasts.at(-1).variant, "error")
  assert.match(toasts.at(-1).message, /saving the setting failed/)
  assert.equal(model.providers()[0].autoRefresh, undefined)
  assert.equal(model.busy(), undefined, "busy flag cleared")
})

test("Providers+ reload refreshes only the selected provider and adopts the returned status", async () => {
  const { model, calls, toasts } = await createModel({
    responses: {
      status: { providers: STATUS_PROVIDERS },
      refresh: {
        providerCount: 1,
        totalModels: 2,
        failures: 0,
        updatedProviderIds: ["proxy"],
        warnings: [],
        errors: [],
        providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 2, modelIDs: ["a", "b"], refreshedAt: 1 }],
      },
    },
  })
  model.activate(1)
  await model.reloadProvider()
  const refresh = calls.find((c) => c.type === "rpc" && c.name === "refresh")
  assert.deepEqual(refresh.input, { providerID: "proxy" })
  assert.deepEqual(refresh.options, { location: { directory: "/remote/project" } })
  assert.equal(model.providers()[0].models, 2)
  assert.equal(model.providers().length, 1, "status replaced with the refresh result")
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /Reloaded 2 model\(s\) from 'proxy'/)
})

test("Providers+ add-model flow closes the dialog, runs the wizard for the provider and reopens at its detail", async () => {
  const reopens = []
  const env = await createModel({
    select: "proxy",
    onReopen: (select) => reopens.push(select),
    prompts: ["m1, m2"],
    responses: {
      status: { providers: STATUS_PROVIDERS },
      addModel: { ok: true, message: "Added 2 model(s) to 'proxy'.", added: ["m1", "m2"], skipped: [], configPath: "/p", discoveryKept: true },
    },
  })
  assert.equal(env.model.view(), "detail", "opens at the selected provider")
  assert.equal(env.model.selected(), "proxy")
  await env.model.addModels()
  const addModel = env.calls.find((c) => c.type === "rpc" && c.name === "addModel")
  assert.deepEqual(addModel.input, { providerID: "proxy", modelIDs: ["m1", "m2"] })
  assert.deepEqual(reopens, ["proxy"])
  assert.ok(env.clears >= 1, "dialog cleared before the wizard prompts")
})

test("Providers+ add-provider flow runs the wizard and reopens the list", async () => {
  const reopens = []
  const env = await createModel({
    onReopen: (select) => reopens.push(select),
    prompts: ["fresh", "https://api.example.com/v1", ""],
    responses: {
      status: { providers: STATUS_PROVIDERS },
      addProvider: { ok: true, message: "Provider 'fresh' added with 2 model(s).", modelCount: 2, configPath: "/p", credentialStored: false, warnings: [] },
    },
  })
  await env.model.addProvider()
  const add = env.calls.find((c) => c.type === "rpc" && c.name === "addProvider")
  assert.deepEqual(add.input, { providerID: "fresh", baseURL: "https://api.example.com/v1" })
  assert.deepEqual(reopens, [undefined])
  assert.ok(env.clears >= 1, "dialog cleared before the wizard prompts")
})

test("Providers+ list refresh re-reads status without closing the dialog", async () => {
  const env = createContext({
    responses: {
      status: [
        { providers: [{ id: "proxy", baseURL: "https://a.test/v1", models: 1, modelIDs: ["a"] }] },
        { providers: [{ id: "proxy", baseURL: "https://a.test/v1", models: 3, modelIDs: ["a", "b", "c"] }] },
      ],
    },
  })
  const created = createProvidersModel(env.ctx, { api: rpcApi(env.ctx) })
  await until(() => created.loaded(), 2000, "initial status load")
  assert.equal(created.providers()[0].models, 1)
  await created.reload()
  assert.equal(created.providers()[0].models, 3)
})
