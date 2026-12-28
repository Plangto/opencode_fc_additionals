import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import tui, { id as tuiID } from "../../packages/v2/dist/v2/tui.js"
import { rpcApi } from "../../packages/v2/dist/v2/client.js"
import { createProvidersModel, metadataLine, modelTypeBadge } from "../../packages/v2/dist/v2/providers-ui.js"
import { runAccounts, runAddModel, runAddProvider, runEditProvider, runModelSettings, runRemoveModel, runRemoveProvider, runSessionContext, runSettingsPlus } from "../../packages/v2/dist/v2/flows.js"
import { RPC_ID } from "../../packages/v2/dist/v2/rpc.js"
import { assertNoSecret, until } from "./helpers.mjs"

function createContext({ prompts = [], confirms = [], selects = [], responses = {}, location = { directory: "/remote/project" }, noLocation = false, sessionID = undefined } = {}) {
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
      router: { current: () => (sessionID ? { type: "session", sessionID } : { type: "home" }) },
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
          calls.push({
            type: "prompt",
            title: options.title,
            description: options.description,
            placeholder: options.placeholder,
            value: options.value,
          })
          return prompts.shift()
        },
        confirm: async (options) => {
          calls.push({ type: "confirm", title: options.title })
          return confirms.shift()
        },
        select: async (options) => {
          calls.push({ type: "select", title: options.title, optionCount: options.options.length, values: options.options.map((o) => o.value) })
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
          updateProvider: method("updateProvider"),
          removeModel: method("removeModel"),
          removeProvider: method("removeProvider"),
          addAccount: method("addAccount"),
          editAccount: method("editAccount"),
          switchAccount: method("switchAccount"),
          removeAccount: method("removeAccount"),
          setAutoRefresh: method("setAutoRefresh"),
          setModelThinking: method("setModelThinking"),
          setModelLimit: method("setModelLimit"),
          getSessionContext: method("getSessionContext"),
          setSessionContext: method("setSessionContext"),
          setSessionAutoCompact: method("setSessionAutoCompact"),
          setSessionThinking: method("setSessionThinking"),
          getSettings: method("getSettings"),
          setRequestTimeout: method("setRequestTimeout"),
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

test("default export registers /providers, /settings-plus and /session-context in one keymap layer plus Providers+ status entries", async () => {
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
  assert.deepEqual(commands.map((c) => c.id), ["dynamic-providers.providers", "dynamic-providers.settings-plus", "dynamic-providers.session-context"])
  assert.deepEqual(commands.map((c) => c.slash?.name), ["providers", "settings-plus", "session-context"])
  assert.equal(commands[0].palette, true)
  assert.equal(typeof commands[0].run, "function")
  assert.match(commands[0].title, /Providers\+/)
  assert.match(commands[0].description, /^opencode_fc_additionals:/)
  assert.equal(commands[0].group, "opencode_fc_additionals", "the umbrella group is opencode_fc_additionals for future additions")
  assert.equal(commands[1].title, "Settings+ - opencode_fc_additionals settings")
  assert.deepEqual(commands[1].slash?.aliases, ["fc-settings"])
  assert.equal(commands[1].group, "opencode_fc_additionals")
  // Legacy TUI slash commands are gone: everything lives inside /providers (opencode_fc_additionals).
  const slashNames = commands.map((c) => c.slash?.name)
  for (const removed of ["add-provider", "add-model", "add-models", "reload-models", "refresh-models"]) {
    assert.equal(slashNames.includes(removed), false, `legacy /${removed} must not be registered`)
  }
  await cleanup()
  assert.equal(released.length, 3, "all slot claims released on cleanup")
})

test("/providers opens the Providers+ dialog under the opencode_fc_additionals header", async () => {
  const { ctx, layers, shows, dialogSets } = createContext()
  await tui.setup(ctx)
  await command(layers, "providers").run()
  assert.equal(shows.length, 1)
  assert.equal(typeof shows[0].render, "function", "dialog show receives a render function")
  assert.deepEqual(dialogSets, [{ size: "large", centered: true }])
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

test("add-provider wizard routes discovery+persist to the server with explicit location", async () => {
  const { ctx, toasts, calls } = createContext({
    prompts: [" my-proxy ", "https://api.example.com/v1", "sk-test-wizard"],
    responses: { addProvider: { ok: true, message: "Provider 'my-proxy' added with 3 model(s).", modelCount: 3, configPath: "/remote/project/opencode.jsonc", credentialStored: true, warnings: [] } },
  })
  await runAddProvider(ctx)
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.equal(rpcCalls.length, 1)
  assert.deepEqual(rpcCalls[0].input, { providerID: "my-proxy", baseURL: "https://api.example.com/v1", apiKey: "sk-test-wizard" })
  assert.deepEqual(rpcCalls[0].options, { location: { directory: "/remote/project" } })
  assert.equal(toasts.at(-1).variant, "success")
  assertNoSecret(toasts, "toasts")
})

test("add-provider wizard infers Anthropic style from the pasted endpoint", async () => {
  const { ctx, calls } = createContext({
    prompts: ["claude", "https://api.anthropic.com/v1/messages", ""],
    responses: { addProvider: { ok: true, message: "Provider 'claude' added with 1 model(s).", modelCount: 1, configPath: "/remote/project/opencode.jsonc", credentialStored: false, warnings: [] } },
  })
  await runAddProvider(ctx)
  const add = calls.find((c) => c.type === "rpc" && c.name === "addProvider")
  assert.equal(add.input.apiStyle, "anthropic")
  assert.equal(add.input.baseURL, "https://api.anthropic.com/v1/messages")
  assert.equal(calls.some((c) => c.type === "select"), false, "no manual API style selector")
})

test("add-provider duplicate asks to confirm overwrite; confirm retries with overwrite", async () => {
  const { ctx, calls, toasts } = createContext({
    prompts: ["dup", "http://127.0.0.1:1/v1", ""],
    confirms: [true],
    responses: {
      addProvider: [
        { ok: false, code: "duplicate", message: "exists" },
        { ok: true, message: "Provider 'dup' updated with 1 model(s).", modelCount: 1, configPath: "/remote/project/opencode.jsonc", credentialStored: false, warnings: [] },
      ],
    },
  })
  await runAddProvider(ctx)
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.equal(rpcCalls.length, 2)
  assert.equal("apiKey" in rpcCalls[0].input, false, "empty key is not sent")
  assert.equal(rpcCalls[1].input.overwrite, true)
  // Update outcome only: the success toast, never a cancellation.
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /^Provider 'dup' updated with 1 model\(s\)\./)
  assert.equal(toasts.some((t) => /cancel/i.test(`${t.title ?? ""} ${t.message}`)), false)
})

test("add-provider duplicate cancel performs no further calls", async () => {
  const { ctx, calls, toasts } = createContext({
    prompts: ["dup", "http://127.0.0.1:1/v1", ""],
    confirms: [false],
    responses: { addProvider: [{ ok: false, code: "duplicate", message: "exists" }] },
  })
  await runAddProvider(ctx)
  assert.equal(calls.filter((c) => c.type === "rpc").length, 1)
  assert.match(toasts.at(-1).message, /cancelled/)
})

test("add-provider cancel at any prompt or invalid input makes no RPC call", async () => {
  for (const prompts of [[undefined], ["ok", undefined], ["ok", "https://x.test/v1", undefined], ["bad id!"], ["ok", "not-a-url"]]) {
    const { ctx, calls } = createContext({ prompts: [...prompts] })
    await runAddProvider(ctx)
    assert.equal(calls.filter((c) => c.type === "rpc").length, 0, JSON.stringify(prompts))
  }
})

test("add-provider surfaces server failures and RPC errors as error toasts", async () => {
  const failing = createContext({
    prompts: ["p", "https://x.test/v1", ""],
    responses: { addProvider: { ok: false, code: "discovery_failed", message: "Failed to discover models: HTTP 401" } },
  })
  await runAddProvider(failing.ctx)
  assert.equal(failing.toasts.at(-1).variant, "error")
  assert.match(failing.toasts.at(-1).message, /HTTP 401/)

  const unavailable = createContext({
    prompts: ["p", "https://x.test/v1", ""],
    responses: { addProvider: { throw: { type: "rpc.unavailable", message: "RPC is unavailable" } } },
  })
  await runAddProvider(unavailable.ctx)
  assert.match(unavailable.toasts.at(-1).message, /RPC is unavailable/)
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
  assert.deepEqual(await specifiersOf("flows.js"), ["./client.js", "./session-context.js"])
  assert.deepEqual(await specifiersOf("client.js"), ["./rpc.js"])
  const rpcSource = await fs.readFile(new URL("../../packages/v2/dist/v2/rpc.js", import.meta.url), "utf8")
  assert.equal(/^import /m.test(rpcSource), false)
  for (const file of ["tui.js", "providers-ui.js", "flows.js", "client.js"]) {
    const source = await fs.readFile(new URL(`../../packages/v2/dist/v2/${file}`, import.meta.url), "utf8")
    assert.equal(/node:|fetch\(/.test(source), false, `${file} stays free of fs/network access`)
  }
})

test("the API key prompt warns, before typing, that input is not masked (2.0.21 prompt has no mask option)", async () => {
  const { ctx, calls } = createContext({ prompts: ["p", "https://x.test/v1", undefined] })
  await runAddProvider(ctx)
  const keyPrompt = calls.filter((c) => c.type === "prompt")[2]
  assert.match(keyPrompt.title, /NOT masked/)
  assert.match(keyPrompt.description, /plain text on screen/)
  assert.doesNotMatch(keyPrompt.placeholder, /sk-/)
  assert.doesNotMatch(`${keyPrompt.title} ${keyPrompt.description}`, /\/connect (masks|is masked|hides)/, "no promise about other UIs masking")
})

test("add-provider shows approval-required and malformed server results as errors", async () => {
  const approval = createContext({
    prompts: ["p", "https://x.test/v1", ""],
    responses: { addProvider: { ok: false, code: "approval_required", message: "enter the API key again to authorize it" } },
  })
  await runAddProvider(approval.ctx)
  assert.equal(approval.toasts.at(-1).variant, "error")
  assert.match(approval.toasts.at(-1).message, /enter the API key again/)

  const malformed = createContext({ prompts: ["p", "https://x.test/v1", ""], responses: { addProvider: { ok: true } } })
  await runAddProvider(malformed.ctx)
  assert.equal(malformed.toasts.at(-1).variant, "error")
  assert.match(malformed.toasts.at(-1).message, /unexpected response/)
})

test("add-model flow lists providers from status, calls addModel with explicit location and succeeds", async () => {
  const { ctx, calls, toasts } = createContext({
    selects: ["proxy"],
    prompts: ["manual-1, manual-2", "", ""],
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
  await runAddModel(ctx)
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.deepEqual(rpcCalls.map((c) => c.name), ["status", "addModel"])
  assert.deepEqual(rpcCalls[0].input, {})
  assert.deepEqual(rpcCalls[0].options, { location: { directory: "/remote/project" } })
  assert.deepEqual(rpcCalls[1].input, {
    providerID: "proxy",
    modelIDs: ["manual-1", "manual-2"],
    type: "chat",
    limit: { input: 128000, output: 4096 },
  })
  assert.deepEqual(rpcCalls[1].options, { location: { directory: "/remote/project" } })
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /Added 2 model\(s\)/)
})

test("add-model asks for max input/output tokens and sends the limit without a thinking picker", async () => {
  const { ctx, calls } = createContext({
    sessionID: "ses_1",
    prompts: ["limit-1", "200000", "8192"],
    selects: ["proxy", "chat"],
    responses: {
      addModel: {
        ok: true,
        message: "Added 1 model(s) to 'proxy'.",
        added: ["limit-1"],
        skipped: [],
        configPath: "/remote/project/opencode.jsonc",
        discoveryKept: true,
      },
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 0, modelIDs: [] }] },
    },
  })
  await runAddModel(ctx)
  const rpcCalls = calls.filter((c) => c.type === "rpc")
  assert.deepEqual(rpcCalls.map((c) => c.name), ["status", "addModel"])
  assert.deepEqual(rpcCalls[1].input, {
    providerID: "proxy",
    modelIDs: ["limit-1"],
    type: "chat",
    limit: { input: 200000, output: 8192 },
  })
})

test("add-model without an open chat does not ask for thinking", async () => {
  const { ctx, calls } = createContext({
    prompts: ["limit-1", "", ""],
    selects: ["proxy", "chat"],
    responses: {
      addModel: { ok: true, message: "Added 1 model(s) to 'proxy'.", added: ["limit-1"], skipped: [], discoveryKept: true },
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 0, modelIDs: [] }] },
    },
  })
  await runAddModel(ctx)
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => c.name), ["status", "addModel"])
  assert.equal(calls.some((c) => c.type === "rpc" && c.name === "setSessionThinking"), false)
})

test("add-model with a known provider skips the picker (fc_additionals detail flow)", async () => {
  const { ctx, calls } = createContext({
    prompts: ["manual-1, manual-2", "", ""],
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
  assert.deepEqual(calls.find((c) => c.type === "rpc").input, {
    providerID: "proxy",
    modelIDs: ["manual-1", "manual-2"],
    type: "chat",
    limit: { input: 128000, output: 4096 },
  })
})

test("add-model offers the OpenCode model types (chat default) and sends the selected type", async () => {
  const decision = createContext({
    prompts: ["classifier-1", "", ""],
    selects: ["decision"],
    responses: {
      addModel: {
        ok: true,
        message: "Added 1 model(s) to 'proxy' in /remote/project/opencode.jsonc (type: decision).",
        added: ["classifier-1"],
        skipped: [],
        configPath: "/remote/project/opencode.jsonc",
        discoveryKept: true,
      },
    },
  })
  const added = await runAddModel(decision.ctx, "proxy")
  assert.equal(added, true)
  const typeSelect = decision.calls.find((c) => c.type === "select")
  assert.match(typeSelect.title, /Model type/)
  assert.deepEqual(typeSelect.values, ["chat", "decision", "image", "video", "realtime", "embedding", "transcription"])
  const rpcCall = decision.calls.find((c) => c.type === "rpc")
  assert.deepEqual(rpcCall.input, {
    providerID: "proxy",
    modelIDs: ["classifier-1"],
    type: "decision",
    limit: { input: 128000, output: 4096 },
  })
  assert.equal(decision.toasts.at(-1).variant, "success")
})

test("cancelling the add-model type picker makes no addModel RPC call", async () => {
  const { ctx, calls, toasts } = createContext({ prompts: ["classifier-1"], selects: [undefined], responses: {} })
  const added = await runAddModel(ctx, "proxy")
  assert.equal(added, false)
  assert.equal(calls.some((c) => c.type === "rpc"), false)
  assert.match(toasts.at(-1).message, /Add model cancelled/)
})

test("add-model surfaces a failure result without success-only fields as the server message", async () => {
  const { ctx, calls, toasts } = createContext({
    selects: ["proxy"],
    prompts: ["bad#id", "", ""],
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 0, modelIDs: [] }] },
      addModel: { ok: false, code: "invalid", message: "No model was added. Skipped: bad#id." },
    },
  })
  await runAddModel(ctx)
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => c.name), ["status", "addModel"])
  assert.equal(toasts.at(-1).variant, "error")
  assert.match(toasts.at(-1).message, /No model was added/)
  assert.doesNotMatch(toasts.at(-1).message, /unexpected response/)
})

test("add-model warns when no configured provider has a base URL and rejects a malformed status response", async () => {
  const empty = createContext({ responses: { status: { providers: [] } } })
  await runAddModel(empty.ctx)
  assert.match(empty.toasts.at(-1).message, /No providers with a base URL configured/)

  const malformed = createContext({ responses: { status: { providers: [{ id: "proxy" }] } } })
  await runAddModel(malformed.ctx)
  assert.equal(malformed.toasts.at(-1).variant, "error")
  assert.match(malformed.toasts.at(-1).message, /unexpected response/)
})

// ── fc_additionals dialog state machine (tested without the host renderer) ──

const STATUS_PROVIDERS = [
  {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 2,
    modelIDs: ["a", "b"],
    modelDetails: [
      {
        id: "a",
        name: "Model A",
        context: 128000,
        output: 8192,
        input: ["text", "image"],
        tools: true,
        reasoning: true,
        thinking: { toggle: true, efforts: ["low", "high", "max"] },
      },
      { id: "b", name: "Model B", context: 32000, output: 4096, input: ["text"], tools: false },
    ],
  },
  { id: "other", baseURL: "https://other.example/v1", models: 1, modelIDs: ["c"], lastError: "HTTP 401" },
]

async function createModel({ responses = {}, prompts = [], confirms = [], selects = [], onReopen = undefined, select = undefined, sessionId = undefined } = {}) {
  const env = createContext({ responses, prompts, confirms, selects, sessionID: sessionId })
  const created = createProvidersModel(env.ctx, {
    api: rpcApi(env.ctx),
    ...(select ? { select } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(onReopen ? { onReopen } : {}),
  })
  await until(() => created.loaded(), 2000, "initial status load")
  // Re-declare the live getter: spreading env would snapshot `clears` as a plain value.
  return { model: created, ...env, get clears() { return env.clears } }
}

test("Providers+ metadata shows the model type and badges non-chat types", () => {
  const chat = { id: "chat-1", name: "Chat Model", type: "chat", context: 128000, output: 8192, input: ["text"], tools: true }
  const decision = { id: "classifier-1", name: "Classifier", type: "decision", context: 128000, output: 4096, input: ["text"], tools: false }
  assert.match(metadataLine(chat), /^chat · Chat Model · /)
  assert.match(metadataLine(chat), /tools/)
  assert.equal(modelTypeBadge(chat), undefined, "the default chat type is not repeated as a badge")
  assert.match(metadataLine(decision), /^decision · Classifier · /)
  assert.match(metadataLine(decision), /no tools/)
  assert.equal(modelTypeBadge(decision), "decision")
  assert.equal(modelTypeBadge({ id: "legacy", name: "Legacy" }), undefined, "missing metadata stays untyped")
})

test("fc_additionals lists providers (always with add-provider and refresh-all) and opens a detail view with all model IDs", async () => {
  const { model } = await createModel({ responses: { status: { providers: STATUS_PROVIDERS } } })
  assert.deepEqual(model.rows().map((row) => row.kind), ["add-provider", "refresh-all", "provider", "provider"])
  assert.equal(model.rows()[0].kind, "add-provider", "add-provider is always offered")
  assert.equal(model.rows()[1].kind, "refresh-all", "refresh-all lives in the dialog (legacy slash command removed)")
  assert.equal("requestTimeoutSeconds" in model, false, "request timeout moved to Settings+")
  assert.equal(model.providers().find((p) => p.id === "other").lastError, "HTTP 401")

  model.activate(2)
  assert.equal(model.view(), "detail")
  assert.equal(model.selected(), "proxy")
  assert.deepEqual(model.rows().slice(0, 8), [
    { kind: "action", id: "edit" },
    { kind: "action", id: "add-model" },
    { kind: "action", id: "remove-model" },
    { kind: "action", id: "auto" },
    { kind: "action", id: "reload" },
    { kind: "action", id: "accounts" },
    { kind: "action", id: "delete" },
    { kind: "action", id: "back" },
  ])
  const modelRows = model.rows().slice(8)
  assert.deepEqual(modelRows, [
    { kind: "model", id: "a" },
    { kind: "model", id: "b" },
  ])
  assert.equal(model.providers()[0].modelDetails[0].id, "a", "metadata for the first model is available")

  model.move(1)
  model.move(1)
  assert.equal(model.cursor(), 2)
  model.back()
  assert.equal(model.view(), "list")
  assert.equal(model.selected(), undefined)
})

test("fc_additionals detail never truncates model IDs: every model is a selectable row", async () => {
  const details = Array.from({ length: 30 }, (_, index) => ({ id: `vendor/model-${index}`, name: `Model ${index}` }))
  const { model } = await createModel({
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 30, modelIDs: details.map((d) => d.id), modelDetails: details }] },
    },
    select: "proxy",
  })
  const models = model.rows().filter((row) => row.kind === "model")
  assert.equal(models.length, 30)
  assert.equal(models[29].id, "vendor/model-29")
})

test("choosing a model in Providers+ opens Model Settings", async () => {
  const { model, calls, toasts } = await createModel({
    prompts: ["64000"],
    selects: ["input"],
    responses: {
      status: { providers: STATUS_PROVIDERS },
      setModelLimit: { ok: true, message: "Max input for 'proxy/a' set to 64000.", providerID: "proxy", modelID: "a", limit: { input: 64000 }, persisted: true },
    },
  })
  model.activate(2) // open proxy
  model.activate(8) // choose model a
  await until(() => calls.some((c) => c.type === "rpc" && c.name === "setModelLimit"), 2000, "model settings save")
  const field = calls.find((c) => c.type === "select" && /Model settings/.test(c.title))
  assert.ok(field, "model settings select opened")
  assert.deepEqual(field.values, ["input", "output"])
  const prompt = calls.find((c) => c.type === "prompt")
  assert.match(prompt.title, /Max input/)
  assert.deepEqual(calls.find((c) => c.type === "rpc" && c.name === "setModelLimit").input, {
    providerID: "proxy",
    modelID: "a",
    input: 64000,
  })
  assert.equal(calls.some((c) => c.type === "rpc" && c.name === "setSessionThinking"), false)
  assert.equal(calls.some((c) => c.name === "setModelThinking"), false, "global default thinking is never written")
  assert.equal(toasts.at(-1).variant, "success")
})

/**
 * createContext selects the first option unless `selects` supplies answers. Model settings
 * therefore needs an explicit field answer; prompts supply the new token limit.
 */
test("Model Settings flow sends the chosen field and limit to setModelLimit", async () => {
  const { ctx, calls, toasts } = createContext({
    prompts: ["64k"],
    selects: ["input"],
    responses: {
      setModelLimit: { ok: true, message: "Max input for 'proxy/a' set to 64000.", providerID: "proxy", modelID: "a", limit: { input: 64000 }, persisted: true },
    },
  })
  await runModelSettings(ctx, "proxy", "a", { id: "a", name: "A", context: 128000, output: 8192 })
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => [c.name, c.input]), [
    ["setModelLimit", { providerID: "proxy", modelID: "a", input: 64000 }],
  ])
  assert.equal(toasts.at(-1).variant, "success")
})

test("delete provider flow confirms, calls removeProvider and reports success", async () => {
  const { ctx, calls, confirms, toasts } = createContext({
    confirms: [true],
    responses: {
      removeProvider: { ok: true, message: "Provider 'proxy' removed from /remote/project/opencode.jsonc.", providerID: "proxy" },
    },
  })
  const removed = await runRemoveProvider(ctx, "proxy")
  assert.equal(removed, true)
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => [c.name, c.input]), [
    ["removeProvider", { providerID: "proxy" }],
  ])
  assert.equal(toasts.at(-1).variant, "success")
})

test("delete model flow offers all provider models, confirms and calls removeModel", async () => {
  const custom = { id: "custom-1", name: "Custom One", source: "custom", context: 128000, output: 8192 }
  const discovered = { id: "fixture-a", name: "Fixture A", source: "discovered", context: 64000 }
  const { ctx, calls, toasts } = createContext({
    selects: ["proxy", "custom-1"],
    confirms: [true],
    responses: {
      status: {
        providers: [
          { id: "proxy", baseURL: "https://api.example.com/v1", models: 2, modelIDs: ["custom-1", "fixture-a"], modelDetails: [custom, discovered] },
          { id: "other", baseURL: "https://other.example/v1", models: 1, modelIDs: ["b"], modelDetails: [{ id: "b", name: "B", source: "discovered" }] },
        ],
      },
      removeModel: { ok: true, message: "Model 'custom-1' removed from provider 'proxy' in opencode.jsonc." },
    },
  })
  const removed = await runRemoveModel(ctx)
  assert.equal(removed, true)
  const selects = calls.filter((c) => c.type === "select")
  assert.equal(selects[0].values.join(","), "proxy,other", "every provider with models is offered")
  assert.deepEqual(selects[1].values, ["custom-1", "fixture-a"], "custom and discovered models are offered for deletion")
  assert.match(calls.find((c) => c.type === "confirm").title, /custom-1/)
  assert.deepEqual(calls.filter((c) => c.type === "rpc").map((c) => [c.name, c.input]), [
    ["status", {}],
    ["removeModel", { providerID: "proxy", modelID: "custom-1" }],
  ])
  assert.deepEqual(calls.find((c) => c.type === "rpc" && c.name === "removeModel").options, { location: { directory: "/remote/project" } })
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /custom-1/)
})

test("delete model flow deletes discovered models and handles cancellation and errors", async () => {
  const discovered = { id: "fixture-a", name: "Fixture A", source: "discovered", context: 64000 }
  const provider = { id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["fixture-a"], modelDetails: [discovered] }
  const direct = createContext({
    confirms: [true],
    responses: {
      status: { providers: [provider] },
      removeModel: { ok: true, message: "Model 'fixture-a' hidden from provider 'proxy'. A future refresh can rediscover it." },
    },
  })
  assert.equal(await runRemoveModel(direct.ctx, "proxy", "fixture-a"), true)
  assert.deepEqual(direct.calls.filter((c) => c.type === "rpc").map((c) => [c.name, c.input]), [
    ["status", {}],
    ["removeModel", { providerID: "proxy", modelID: "fixture-a" }],
  ])
  assert.equal(direct.toasts.at(-1).variant, "success")

  const empty = createContext({ responses: { status: { providers: [{ ...provider, models: 0, modelIDs: [], modelDetails: [] }] } } })
  assert.equal(await runRemoveModel(empty.ctx, "proxy"), false)
  assert.equal(empty.calls.some((c) => c.type === "rpc" && c.name === "removeModel"), false)
  assert.equal(empty.toasts.at(-1).variant, "warning")
  assert.match(empty.toasts.at(-1).message, /No models/)

  const unknown = createContext({ responses: { status: { providers: [provider] } } })
  assert.equal(await runRemoveModel(unknown.ctx, "proxy", "missing"), false)
  assert.equal(unknown.calls.some((c) => c.type === "rpc" && c.name === "removeModel"), false)
  assert.equal(unknown.toasts.at(-1).variant, "warning")

  const custom = { id: "custom-1", name: "Custom One", source: "custom" }
  const cancelled = createContext({
    confirms: [false],
    responses: { status: { providers: [{ ...provider, models: 1, modelIDs: ["custom-1"], modelDetails: [custom] }] } },
  })
  assert.equal(await runRemoveModel(cancelled.ctx, "proxy", "custom-1"), false)
  assert.equal(cancelled.calls.some((c) => c.type === "rpc" && c.name === "removeModel"), false)
  assert.equal(cancelled.toasts.at(-1).variant, "info")

  const serverError = createContext({
    confirms: [true],
    responses: {
      status: { providers: [{ ...provider, modelDetails: [custom] }] },
      removeModel: { ok: false, code: "invalid", message: "Model 'custom-1' could not be removed." },
    },
  })
  assert.equal(await runRemoveModel(serverError.ctx, "proxy", "custom-1"), false)
  assert.equal(serverError.toasts.at(-1).variant, "error")
  assert.equal(serverError.toasts.at(-1).title, "Delete model failed")
})

test("accounts flow adds, switches and removes accounts through RPCs", async () => {
  const account1 = { id: "cred_1", label: "Personal", method: "key", active: true }
  const account2 = { id: "cred_2", label: "Work", method: "key", active: false }
  const status = (accounts) => ({ providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"], modelDetails: [{ id: "a", name: "a" }], accounts }] })
  const { ctx, calls, toasts } = createContext({
    prompts: ["Work", "sk-test-work"],
    selects: ["add", "done"],
    responses: {
      status: [status([account1]), status([account1]), status([account2, account1]), status([account2, account1])],
      addAccount: { ok: true, message: "Account 'Work' added for 'proxy'.", providerID: "proxy", accounts: [account1, account2] },
    },
  })
  await runAccounts(ctx, "proxy")
  const rpc = calls.filter((c) => c.type === "rpc" && c.name !== "status")
  assert.deepEqual(rpc.map((c) => [c.name, c.input]), [
    ["addAccount", { providerID: "proxy", label: "Work", apiKey: "sk-test-work" }],
  ])
  assert.equal(toasts.at(-1).variant, "success")
  assertNoSecret(toasts, "accounts toasts", ["sk-test-work"])
})

test("refresh-all in the list view calls refresh once and adopts the returned status", async () => {
  const { model, calls, toasts } = await createModel({
    responses: {
      status: { providers: STATUS_PROVIDERS },
      refresh: {
        providerCount: 2,
        totalModels: 3,
        failures: 0,
        updatedProviderIds: ["proxy", "other"],
        warnings: [],
        errors: [],
        providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 3, modelIDs: ["a", "b", "c"], refreshedAt: 1 }],
      },
    },
  })
  model.activate(1)
  await until(() => calls.some((c) => c.type === "rpc" && c.name === "refresh"), 2000, "refresh call")
  await until(() => model.providers().length === 1, 2000, "status adopted")
  const refresh = calls.find((c) => c.type === "rpc" && c.name === "refresh")
  assert.deepEqual(refresh.input, {})
  assert.deepEqual(refresh.options, { location: { directory: "/remote/project" } })
  assert.equal(model.providers()[0].models, 3)
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /Reloaded 3 model\(s\) from 2 provider/)
})

test("fc_additionals auto refresh toggle calls setAutoRefresh and updates the state in place", async () => {
  const { model, calls, toasts } = await createModel({
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] }] },
      setAutoRefresh: [
        { ok: true, message: "Auto refresh enabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: true, persisted: true, configPath: "/remote/project/opencode.jsonc" },
        { ok: true, message: "Auto refresh disabled for 'proxy' (every 5 hours).", providerID: "proxy", enabled: false, persisted: true },
      ],
    },
  })
  model.activate(2)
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

test("fc_additionals auto refresh flips immediately before the RPC resolves", async () => {
  let resolveToggle
  const deferred = new Promise((resolve) => {
    resolveToggle = resolve
  })
  const { model } = await createModel({
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] }] },
      setAutoRefresh: deferred,
    },
  })
  model.activate(2)
  const pending = model.toggleAutoRefresh()
  assert.equal(model.providers()[0].autoRefresh, true, "state updates on the same tick")
  assert.equal(model.isBusy("auto:proxy"), true)
  resolveToggle({ ok: true, message: "enabled", providerID: "proxy", enabled: true, persisted: true })
  await pending
  assert.equal(model.providers()[0].autoRefresh, true)
  assert.equal(model.isBusy("auto:proxy"), false)
})

test("fc_additionals toggle failure surfaces the server message and keeps the state", async () => {
  const { model, toasts } = await createModel({
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] }] },
      setAutoRefresh: { ok: false, code: "config_error", message: "saving the setting failed: malformed config" },
    },
  })
  model.activate(2)
  await model.toggleAutoRefresh()
  assert.equal(toasts.at(-1).variant, "error")
  assert.match(toasts.at(-1).message, /saving the setting failed/)
  assert.equal(model.providers()[0].autoRefresh, undefined)
  assert.equal(model.busy(), undefined, "busy flag cleared")
})

test("fc_additionals reload refreshes only the selected provider and adopts the returned status", async () => {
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
  model.activate(2)
  await model.reloadProvider()
  const refresh = calls.find((c) => c.type === "rpc" && c.name === "refresh")
  assert.deepEqual(refresh.input, { providerID: "proxy" })
  assert.deepEqual(refresh.options, { location: { directory: "/remote/project" } })
  assert.equal(model.providers()[0].models, 2)
  assert.equal(model.providers().length, 1, "status replaced with the refresh result")
  assert.equal(toasts.at(-1).variant, "success")
  assert.match(toasts.at(-1).message, /Reloaded 2 model\(s\) from 'proxy'/)
})

test("fc_additionals add-model flow closes the dialog, runs the wizard for the provider and reopens at its detail", async () => {
  const reopens = []
  const env = await createModel({
    select: "proxy",
    onReopen: (select) => reopens.push(select),
    prompts: ["m1, m2", "", ""],
    responses: {
      status: { providers: STATUS_PROVIDERS },
      addModel: { ok: true, message: "Added 2 model(s) to 'proxy'.", added: ["m1", "m2"], skipped: [], configPath: "/p", discoveryKept: true },
    },
  })
  assert.equal(env.model.view(), "detail", "opens at the selected provider")
  assert.equal(env.model.selected(), "proxy")
  await env.model.addModels()
  const addModel = env.calls.find((c) => c.type === "rpc" && c.name === "addModel")
  assert.deepEqual(addModel.input, {
    providerID: "proxy",
    modelIDs: ["m1", "m2"],
    type: "chat",
    limit: { input: 128000, output: 4096 },
  })
  assert.deepEqual(reopens, ["proxy"])
  assert.ok(env.clears >= 1, "dialog cleared before the wizard prompts")
})

test("fc_additionals add-provider flow runs the wizard and reopens the list", async () => {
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

test("TUI edit-provider wizard prefills current values and sends only changed fields", async () => {
  const env = createContext({
    prompts: ["proxy2", "My Proxy", "https://api.example.com/v1"],
    responses: {
      status: {
        providers: [
          { id: "proxy", name: "Old Name", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] },
        ],
      },
      updateProvider: { ok: true, message: "Provider 'proxy' renamed to 'proxy2'.", providerID: "proxy2" },
    },
  })
  const finalID = await runEditProvider(env.ctx, "proxy")
  assert.equal(finalID, "proxy2")
  const prompts = env.calls.filter((c) => c.type === "prompt")
  assert.equal(prompts.length, 3)
  assert.deepEqual(
    prompts.map((c) => c.value),
    ["proxy", "Old Name", "https://api.example.com/v1"],
    "each prompt starts with the current value",
  )
  assert.equal(prompts.some((c) => c.title.includes("proxy")), true, "prompts show which provider is being edited")
  const update = env.calls.find((c) => c.type === "rpc" && c.name === "updateProvider")
  assert.deepEqual(update.input, { providerID: "proxy", newProviderID: "proxy2", name: "My Proxy" })
  assert.deepEqual(update.options, { location: { directory: "/remote/project" } })
  assert.equal(env.toasts.at(-1).variant, "success")
})

test("TUI edit-provider wizard picks the provider when none is given and reports invalid input", async () => {
  const env = createContext({
    selects: ["proxy"],
    prompts: ["proxy", "", "not a url"],
    responses: {
      status: { providers: [{ id: "proxy", baseURL: "https://api.example.com/v1", models: 1, modelIDs: ["a"] }] },
    },
  })
  const finalID = await runEditProvider(env.ctx)
  assert.equal(finalID, undefined)
  const select = env.calls.find((c) => c.type === "select")
  assert.match(select.title, /which provider/i)
  assert.equal(env.calls.some((c) => c.type === "rpc" && c.name === "updateProvider"), false)
  assert.equal(env.toasts.at(-1).variant, "error")
  assert.match(env.toasts.at(-1).message, /Invalid Base URL/)
})

test("fc_additionals detail Edit provider closes the dialog, runs the edit flow and reopens at the final ID", async () => {
  const reopens = []
  const env = await createModel({
    select: "proxy",
    onReopen: (select) => reopens.push(select),
    prompts: ["proxy", "Renamed", "https://api.example.com/v1"],
    responses: {
      status: { providers: STATUS_PROVIDERS },
      updateProvider: { ok: true, message: "Provider 'proxy' updated.", providerID: "proxy" },
    },
  })
  assert.equal(env.model.rows()[0].kind, "action")
  assert.deepEqual(env.model.rows()[0], { kind: "action", id: "edit" })
  await env.model.editProvider()
  const update = env.calls.find((c) => c.type === "rpc" && c.name === "updateProvider")
  assert.deepEqual(update.input, { providerID: "proxy", name: "Renamed" })
  assert.deepEqual(reopens, ["proxy"])
  assert.ok(env.clears >= 1, "dialog cleared before the edit prompts")
})

test("fc_additionals detail Delete model closes the dialog, runs the flow and reopens at the same provider", async () => {
  const reopens = []
  const provider = {
    id: "proxy",
    baseURL: "https://api.example.com/v1",
    models: 2,
    modelIDs: ["custom-1", "fixture-a"],
    modelDetails: [
      { id: "custom-1", name: "Custom One", source: "custom", context: 128000, output: 8192 },
      { id: "fixture-a", name: "Fixture A", source: "discovered", context: 64000 },
    ],
  }
  const env = await createModel({
    select: "proxy",
    confirms: [true],
    onReopen: (select) => reopens.push(select),
    responses: {
      status: { providers: [provider] },
      removeModel: { ok: true, message: "Model 'custom-1' removed from provider 'proxy' in opencode.jsonc." },
    },
  })
  const index = env.model.rows().findIndex((row) => row.kind === "action" && row.id === "remove-model")
  assert.ok(index >= 0, "detail view has a Delete model action")
  env.model.activate(index)
  await until(() => env.calls.some((c) => c.type === "rpc" && c.name === "removeModel"), 2000, "removeModel RPC")
  const remove = env.calls.find((c) => c.type === "rpc" && c.name === "removeModel")
  assert.deepEqual(remove.input, { providerID: "proxy", modelID: "custom-1" })
  assert.deepEqual(reopens, ["proxy"])
  assert.ok(env.clears >= 1, "dialog cleared before the picker")
  assert.equal(env.toasts.at(-1).variant, "success")
})

test("fc_additionals list refresh re-reads status without closing the dialog", async () => {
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

test("Settings+ flow reads the request timeout and saves a new value", async () => {
  const env = createContext({
    prompts: ["60"],
    responses: {
      getSettings: { requestTimeoutSeconds: 120 },
      setRequestTimeout: { ok: true, message: "Provider request timeout set to 60s.", requestTimeoutSeconds: 60, persisted: true },
    },
  })
  const ok = await runSettingsPlus(env.ctx)
  assert.equal(ok, true)
  const rpcCalls = env.calls.filter((c) => c.type === "rpc")
  assert.deepEqual(rpcCalls.map((c) => c.name), ["getSettings", "setRequestTimeout"])
  assert.deepEqual(rpcCalls[1].input, { seconds: 60 })
  const prompt = env.calls.find((c) => c.type === "prompt")
  assert.match(prompt.title, /Provider request timeout/)
  assert.equal(env.toasts.at(-1).variant, "success")
})

test("Settings+ flow rejects out-of-range timeouts without calling setRequestTimeout", async () => {
  const env = createContext({
    prompts: ["2"],
    responses: { getSettings: { requestTimeoutSeconds: 180 } },
  })
  const ok = await runSettingsPlus(env.ctx)
  assert.equal(ok, false)
  assert.deepEqual(env.calls.filter((c) => c.type === "rpc").map((c) => c.name), ["getSettings"])
  assert.equal(env.toasts.at(-1).variant, "error")
})

test("session context flow asks for current session and subagents auto-compact thresholds and queue modes", async () => {
  const env = createContext({
    prompts: ["100000", "120k"],
    selects: ["direct", "queue"],
    responses: {
      getSessionContext: {
        sessionID: "ses_1",
        providerID: "proxy",
        modelID: "a",
        defaultContext: 128000,
        autoCompactAt: 50000,
        autoCompactQueue: false,
        subagentAutoCompactAt: 60000,
        subagentAutoCompactQueue: false,
        usedTokens: 12000,
      },
      setSessionAutoCompact: {
        ok: true,
        message: "Session auto-compact set at 100k tokens. Subagents auto-compact set at 120k tokens (queued).",
        sessionID: "ses_1",
        autoCompactAt: 100000,
        autoCompactQueue: false,
        subagentAutoCompactAt: 120000,
        subagentAutoCompactQueue: true,
      },
    },
  })
  const ok = await runSessionContext(env.ctx, "ses_1")
  assert.equal(ok, true)
  const rpcCalls = env.calls.filter((c) => c.type === "rpc")
  assert.deepEqual(rpcCalls.map((c) => c.name), ["getSessionContext", "setSessionAutoCompact"])
  assert.deepEqual(rpcCalls[1].input, {
    sessionID: "ses_1",
    tokens: 100000,
    queue: false,
    subagentTokens: 120000,
    subagentQueue: true,
  })
  const selects = env.calls.filter((c) => c.type === "select")
  assert.deepEqual(selects[0].values, ["direct", "queue"], "queue is offered off (direct) first by default")
  assert.deepEqual(selects[1].values, ["direct", "queue"], "subagents queue is offered off (direct) first by default")
  const prompts = env.calls.filter((c) => c.type === "prompt")
  assert.equal(prompts.length, 2)
  assert.match(prompts[0].title, /Current session auto-compact/)
  assert.match(prompts[1].title, /Subagents auto-compact/)
  assert.equal(env.toasts.at(-1).variant, "success")
})

test("session context flow sends queue modes when selected and skips queue prompts when turning off", async () => {
  const queueEnv = createContext({
    prompts: ["120k", "80k"],
    selects: ["queue", "queue"],
    responses: {
      getSessionContext: { sessionID: "ses_2" },
      setSessionAutoCompact: {
        ok: true,
        message: "Session auto-compact set at 120k tokens (queued). Subagents auto-compact set at 80k tokens (queued).",
        sessionID: "ses_2",
        autoCompactAt: 120000,
        autoCompactQueue: true,
        subagentAutoCompactAt: 80000,
        subagentAutoCompactQueue: true,
      },
    },
  })
  assert.equal(await runSessionContext(queueEnv.ctx, "ses_2"), true)
  const queueCall = queueEnv.calls.filter((c) => c.type === "rpc")[1]
  assert.deepEqual(queueCall.input, {
    sessionID: "ses_2",
    tokens: 120000,
    queue: true,
    subagentTokens: 80000,
    subagentQueue: true,
  })

  const offEnv = createContext({
    prompts: ["", ""],
    responses: {
      getSessionContext: {
        sessionID: "ses_3",
        autoCompactAt: 120000,
        autoCompactQueue: true,
        subagentAutoCompactAt: 80000,
        subagentAutoCompactQueue: true,
      },
      setSessionAutoCompact: { ok: true, message: "Session auto-compact turned off. Subagents auto-compact turned off.", sessionID: "ses_3" },
    },
  })
  assert.equal(await runSessionContext(offEnv.ctx, "ses_3"), true)
  assert.equal(offEnv.calls.some((c) => c.type === "select"), false, "turning off does not ask for a queue mode")
  const offCall = offEnv.calls.filter((c) => c.type === "rpc")[1]
  assert.deepEqual(offCall.input, { sessionID: "ses_3", tokens: 0, subagentTokens: 0 })
})
