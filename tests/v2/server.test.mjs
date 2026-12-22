import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import plugin, { id as pluginID, parseAddModelInput } from "../../packages/v2/dist/v2/server.js"
import { DynamicProvidersRpc, MODEL_TYPES, RPC_ID, isAddModelResult, isAddProviderResult, isModelDetail, isRefreshResult, isSetAutoRefreshResult, isSetModelLimitResult, isSetModelThinkingResult, isSetSessionThinkingResult, isStatusResult } from "../../packages/v2/dist/v2/rpc.js"
import { clearModelsDevCache } from "../../packages/v2/dist/v2/discover.js"
import { createService } from "../../packages/v2/dist/v2/service.js"
import { parseOptions } from "../../packages/v2/dist/v2/options.js"
import {
  assertNoSecret,
  createHost,
  decodeModels,
  decodeProvider,
  jsonSchemaErrors,
  settle,
  startFixture,
  stubModelsDev,
  tempDir,
  testConfigPath,
  until,
} from "./helpers.mjs"

const NATIVE = "@opencode/ai/providers/openai-compatible"
const configFile = (directory) => testConfigPath(directory, "opencode.jsonc")
let restore
let fixture

beforeEach(async () => {
  clearModelsDevCache()
  restore = stubModelsDev({
    openai: { id: "openai", name: "OpenAI", models: { "gpt-4o": { id: "gpt-4o", name: "GPT-4o", release_date: "2024-05-13", attachment: true, reasoning: true, reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }], temperature: true, tool_call: true, cost: { input: 2.5, output: 10 }, limit: { context: 128000, output: 16384 }, modalities: { input: ["text", "image"], output: ["text"] } } } },
  })
  fixture = await startFixture({ models: ["fixture-a", "vendor/gpt-4o"] })
})

afterEach(async () => {
  restore()
  await fixture.close()
  delete process.env.OPENCODE_LOCAL_PROXY_API_KEY
  delete process.env.OPENCODE_LOCAL_ANTHROPICISH_API_KEY
})

async function boot(hostOptions, options = {}) {
  const directory = hostOptions.directory ?? (await tempDir())
  const host = createHost({ ...hostOptions, directory })
  host.options = options
  const cleanup = await plugin.setup(host)
  // Startup discovery is detached (setTimeout 0); it runs through the serialized queue,
  // so a status call queued after it resolves once startup discovery has finished.
  await settle()
  await host.rpcs[0].handlers.status({})
  return { host, cleanup, directory }
}

function tool(host, name) {
  const found = host.tools.find((t) => t.name === name)
  assert.ok(found, `tool ${name} registered`)
  return found
}

function rpc(host) {
  assert.equal(host.rpcs.length, 1)
  return host.rpcs[0].handlers
}

function models(host, id) {
  const record = host.records().get(id)
  return record ? [...record.models.keys()].sort() : undefined
}

test("default export matches the V2 loader contract { id, setup } and is not a V1 { id, server }", () => {
  assert.equal(typeof plugin.id, "string")
  assert.equal(plugin.id, pluginID)
  assert.equal(pluginID, "opencode-fc-additionals-v2")
  assert.equal(typeof plugin.setup, "function")
  assert.equal("server" in plugin, false)
  assert.equal(DynamicProvidersRpc.id, RPC_ID)
  assert.deepEqual(Object.keys(DynamicProvidersRpc.methods).sort(), [
    "addAccount",
    "addModel",
    "addProvider",
    "editAccount",
    "getAccountKey",
    "getSessionContext",
    "getSettings",
    "refresh",
    "removeAccount",
    "removeProvider",
    "setAutoRefresh",
    "setModelLimit",
    "setModelThinking",
    "setRequestTimeout",
    "setSessionAutoCompact",
    "setSessionContext",
    "setSessionThinking",
    "status",
    "switchAccount",
    "updateProvider",
  ])
})

test("RPC and tool schemas avoid JSON Schema keywords the 2.0.21 host rejects (pattern)", async () => {
  // Regression: the real host answered rpc.invalid_input "Pattern encountered while patterns is set to error".
  assert.equal(JSON.stringify(DynamicProvidersRpc).includes('"pattern"'), false)
  const { host } = await boot({})
  for (const t of host.tools) assert.equal(JSON.stringify(t.input).includes('"pattern"'), false, t.name)
})

test("startup discovers eligible config providers once and produces schema-valid native models", async () => {
  const { host } = await boot({
    configProviders: { proxy: { name: "Proxy", settings: { baseURL: fixture.baseURL } } },
  })
  assert.deepEqual(models(host, "proxy"), ["fixture-a", "vendor/gpt-4o"])
  const record = host.records().get("proxy")
  decodeProvider(record)
  const decoded = decodeModels(record)
  const enriched = decoded.find((m) => m.id === "vendor/gpt-4o")
  assert.equal(enriched.capabilities.tools, true)
  assert.equal(enriched.limit.context, 128000)
  assert.deepEqual(enriched.cost, [{ input: 2.5, output: 10, cache: { read: 0, write: 0 } }])
  const unknown = decoded.find((m) => m.id === "fixture-a")
  assert.equal(unknown.capabilities.tools, false)
  assert.equal(record.provider.package, NATIVE)
  assert.equal(record.provider.settings.baseURL, fixture.baseURL)
  // Exactly one models request at startup; nothing polls afterwards.
  const before = fixture.state.seenAuth.length
  assert.equal(before, 1)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(fixture.state.seenAuth.length, before)
})

test("status { wait: false } paints configured providers immediately while startup discovery is in flight", async () => {
  fixture.state.hold = true
  fixture.state.held = []
  const host = createHost({
    directory: await tempDir(),
    configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } },
  })
  host.options = {}
  const cleanup = await plugin.setup(host)
  try {
    await until(() => fixture.state.held?.length === 1, 2000, "startup discovery in flight")
    const started = Date.now()
    const fast = await host.rpcs[0].handlers.status({ wait: false })
    assert.ok(Date.now() - started < 500, "fast status did not wait for endpoint discovery")
    const proxy = fast.providers.find((p) => p.id === "proxy")
    assert.equal(proxy?.models, 0, "fast status reports the configured provider before discovery settles")
    assert.equal(isStatusResult(fast), true)
    assert.deepEqual(jsonSchemaErrors(DynamicProvidersRpc.methods.status.output, fast), [])

    const waiting = host.rpcs[0].handlers.status({})
    fixture.state.hold = false
    const held = fixture.state.held
    fixture.state.held = []
    for (const release of held) release()
    const settled = await waiting
    assert.deepEqual(settled.providers.find((p) => p.id === "proxy").modelIDs.sort(), ["fixture-a", "vendor/gpt-4o"])
  } finally {
    fixture.state.hold = false
    const held = fixture.state.held ?? []
    fixture.state.held = []
    for (const release of held) release()
    await cleanup()
  }
})

test("skips explicit-model, native-discovery, incompatible-package and opted-out providers", async () => {
  const { host } = await boot(
    {
      configProviders: {
        pinned: { settings: { baseURL: fixture.baseURL }, models: { manual: {} } },
        ollama: { settings: { baseURL: fixture.baseURL } },
        anthropicish: { package: "@ai-sdk/google", settings: { baseURL: fixture.baseURL } },
        optedout: { settings: { baseURL: fixture.baseURL } },
        nourl: { settings: {} },
        badurl: { settings: { baseURL: "ftp://example.invalid" } },
      },
    },
    { providers: { optedout: { discover: false } } },
  )
  assert.deepEqual(models(host, "pinned"), ["manual"])
  assert.deepEqual(models(host, "ollama"), [])
  assert.deepEqual(models(host, "anthropicish"), [])
  assert.deepEqual(models(host, "optedout"), [])
  assert.equal(fixture.state.seenAuth.length, 0, "no discovery requests for ineligible providers")
  const status = await rpc(host).status({})
  // status() lists every config provider with a baseURL (so /add-model can offer them);
  // ineligible ones simply carry no discovered models. Explicit config models are still
  // reported as custom models for the provider that declares them.
  assert.deepEqual(
    status.providers.map((p) => p.id).sort(),
    ["anthropicish", "badurl", "ollama", "optedout", "pinned"],
  )
  const pinnedStatus = status.providers.find((p) => p.id === "pinned")
  assert.deepEqual(pinnedStatus.modelIDs, ["manual"])
  assert.equal(pinnedStatus.modelDetails[0].source, "custom")
  assert.equal(
    status.providers.filter((p) => p.id !== "pinned").every((p) => p.models === 0),
    true,
  )
})

test("status lists enabled config providers only, never the auto catalog", async () => {
  const { host } = await boot({
    catalogProviders: {
      // Loopback endpoint: if the plugin ever treats auto catalog providers as candidates,
      // the discovery request shows up in fixture.state instead of hitting the network.
      "302ai": { baseURL: fixture.baseURL },
      anthropic: { baseURL: fixture.baseURL, package: "@opencode/ai/providers/anthropic" },
    },
    configProviders: {
      proxy: { settings: { baseURL: fixture.baseURL } },
      offline: { settings: { baseURL: "https://offline.invalid/v1" }, models: { manual: {} } },
    },
  })
  const status = await rpc(host).status({})
  assert.deepEqual(
    status.providers.map((p) => p.id).sort(),
    ["offline", "proxy"],
    "auto catalog providers are not offered and do not trigger discovery",
  )
  assert.equal(fixture.state.seenAuth.length, 1, "only the eligible config provider was discovered")
  assert.equal(fixture.state.seenXApiKey.length, 1, "catalog anthropic provider was not discovered")
  assert.deepEqual(status.providers.find((p) => p.id === "proxy").modelIDs.sort(), ["fixture-a", "vendor/gpt-4o"])
  const viaCatalog = await rpc(host).addModel({ providerID: "302ai", modelIDs: ["gpt-4o"] })
  assert.equal(viaCatalog.ok, false)
  assert.equal(viaCatalog.code, "invalid")
  assert.match(viaCatalog.message, /does not exist in the global OpenCode config/)
})

test("RPC outputs match their declared JSON Schemas and client guards (2.5.1 rejects invalid outputs)", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  const pluginEntry = { package: "@plangto/opencode_fc_additionals_v2" }
  await fs.writeFile(
    configPath,
    JSON.stringify({ plugins: [pluginEntry], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } }, null, 2),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  const handlers = rpc(host)
  const methods = DynamicProvidersRpc.methods
  try {
    const statusOut = await handlers.status({})
    assert.deepEqual(jsonSchemaErrors(methods.status.output, statusOut), [])
    assert.equal(isStatusResult(statusOut), true)
    assert.deepEqual(statusOut.providers.map((p) => p.id), ["proxy"])

    const refreshOut = await handlers.refresh({})
    assert.deepEqual(jsonSchemaErrors(methods.refresh.output, refreshOut), [])
    assert.equal(isRefreshResult(refreshOut), true)

    const addProviderFailed = await handlers.addProvider({ providerID: "other", baseURL: "ftp://invalid.example" })
    assert.equal(addProviderFailed.ok, false)
    assert.deepEqual(jsonSchemaErrors(methods.addProvider.output, addProviderFailed), [])
    assert.equal(isAddProviderResult(addProviderFailed), true)

    // Failure results omit success-only fields (`added`, `skipped`); this is the shape that
    // 2.5.1 rejected with `rpc.invalid_output Missing key at ["added"]`.
    const badId = await handlers.addModel({ providerID: "bad id!", modelIDs: ["m1"] })
    assert.equal(badId.ok, false)
    assert.deepEqual(jsonSchemaErrors(methods.addModel.output, badId), [])
    assert.equal(isAddModelResult(badId), true)

    const missing = await handlers.addModel({ providerID: "missing", modelIDs: ["m1"] })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, "invalid")
    assert.deepEqual(jsonSchemaErrors(methods.addModel.output, missing), [])
    assert.equal(isAddModelResult(missing), true)

    const added = await handlers.addModel({ providerID: "proxy", modelIDs: ["manual-1", "bad#id", "manual-2"] })
    assert.equal(added.ok, true)
    assert.deepEqual(added.added, ["manual-1", "manual-2"])
    assert.match(added.skipped.join(), /bad#id/)
    assert.deepEqual(jsonSchemaErrors(methods.addModel.output, added), [])
    assert.equal(isAddModelResult(added), true)
    assert.equal(added.discoveryKept, true)

    const saved = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(Object.keys(saved.providers.proxy.models), ["manual-1", "manual-2"])
    assert.equal(saved.plugins[0].options.providers.proxy.discover, true)

    // The per-provider auto refresh toggle shares the strict output validation.
    const enabled = await handlers.setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(enabled.ok, true)
    assert.equal(enabled.persisted, true, "the config declares the plugin as an object entry")
    assert.equal(enabled.configPath, configPath)
    assert.deepEqual(jsonSchemaErrors(methods.setAutoRefresh.output, enabled), [])
    assert.equal(isSetAutoRefreshResult(enabled), true)
    const savedToggle = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.equal(savedToggle.plugins[0].options.providers.proxy.autoRefresh, true)
    const disabled = await handlers.setAutoRefresh({ providerID: "proxy", enabled: false })
    assert.equal(disabled.ok, true)
    assert.equal(JSON.parse(await fs.readFile(configPath, "utf8")).plugins[0].options.providers.proxy.autoRefresh, false)
    assert.deepEqual(jsonSchemaErrors(methods.setAutoRefresh.output, disabled), [])
    assert.equal(isSetAutoRefreshResult(disabled), true)

    const unknownToggle = await handlers.setAutoRefresh({ providerID: "ghost", enabled: true })
    assert.equal(unknownToggle.ok, false)
    assert.equal(unknownToggle.code, "invalid")
    assert.deepEqual(jsonSchemaErrors(methods.setAutoRefresh.output, unknownToggle), [])
    assert.equal(isSetAutoRefreshResult(unknownToggle), true)

    // Per-model thinking choices share the strict output validation too.
    const thinking = await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "high" })
    assert.equal(thinking.ok, true, thinking.message)
    assert.equal(thinking.persisted, true)
    assert.equal(thinking.effort, "high")
    assert.deepEqual(jsonSchemaErrors(methods.setModelThinking.output, thinking), [])
    assert.equal(isSetModelThinkingResult(thinking), true)
    const savedThinking = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(savedThinking.plugins[0].options.providers.proxy.models["vendor/gpt-4o"], {
      thinking: { enabled: true, effort: "high" },
    })
    const thinkingOff = await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: false })
    assert.equal(thinkingOff.ok, true)
    assert.equal(thinkingOff.enabled, false)
    assert.deepEqual(jsonSchemaErrors(methods.setModelThinking.output, thinkingOff), [])
    assert.equal(isSetModelThinkingResult(thinkingOff), true)
    const badEffort = await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "extreme" })
    assert.equal(badEffort.ok, false)
    assert.equal(badEffort.code, "invalid")
    assert.deepEqual(jsonSchemaErrors(methods.setModelThinking.output, badEffort), [])
    assert.equal(isSetModelThinkingResult(badEffort), true)
  } finally {
    await cleanup()
  }
})

test("addModel persists the selected model type, defaults to chat, rejects unknown types, and status reports it after reload", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  const handlers = rpc(host)
  const methods = DynamicProvidersRpc.methods
  try {
    assert.deepEqual(methods.addModel.input.properties.type.enum, [...MODEL_TYPES])
    assert.deepEqual(parseAddModelInput({ providerID: "proxy", modelIDs: ["m"], type: "decision" }), {
      providerID: "proxy",
      modelIDs: ["m"],
      type: "decision",
    })
    assert.match(parseAddModelInput({ providerID: "proxy", modelIDs: ["m"], type: "bogus" }), /type must be one of/)

    const invalid = await handlers.addModel({ providerID: "proxy", modelIDs: ["m"], type: "bogus" })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, "invalid")
    assert.match(invalid.message, /type must be one of/)
    assert.deepEqual(jsonSchemaErrors(methods.addModel.output, invalid), [])
    assert.equal(isAddModelResult(invalid), true)

    const chat = await handlers.addModel({ providerID: "proxy", modelIDs: ["manual-chat"] })
    assert.equal(chat.ok, true, chat.message)
    assert.doesNotMatch(chat.message, /\(type:/, "the chat default is not noise in the success message")
    const decision = await handlers.addModel({ providerID: "proxy", modelIDs: ["classifier-1"], type: "decision" })
    assert.equal(decision.ok, true, decision.message)
    assert.match(decision.message, /\(type: decision\)/)
    assert.deepEqual(jsonSchemaErrors(methods.addModel.output, decision), [])
    assert.equal(isAddModelResult(decision), true)

    const saved = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(Object.keys(saved.providers.proxy.models).sort(), ["classifier-1", "manual-chat"])
    assert.equal(saved.providers.proxy.models["manual-chat"].type, "chat")
    assert.equal(saved.providers.proxy.models["classifier-1"].type, "decision")
  } finally {
    await cleanup()
  }

  // A fresh host (plugin restart) reads the persisted types back from the config.
  const restarted = createHost({ directory, configFromFile: true })
  restarted.options = {}
  const cleanupRestarted = await plugin.setup(restarted)
  await settle()
  try {
    const status = await rpc(restarted).status({})
    const proxy = status.providers.find((p) => p.id === "proxy")
    assert.equal(proxy.modelDetails.find((d) => d.id === "manual-chat").type, "chat")
    assert.equal(proxy.modelDetails.find((d) => d.id === "classifier-1").type, "decision")
    assert.equal(isModelDetail(proxy.modelDetails.find((d) => d.id === "classifier-1")), true)
    assert.equal(isModelDetail({ id: "bad", name: "Bad", type: "bogus" }), false, "unknown types fail the guard")
    assert.deepEqual(jsonSchemaErrors(methods.status.output, status), [])
    assert.equal(isStatusResult(status), true)
    assert.equal(restarted.models().get("proxy/classifier-1").type, "decision")
    assert.equal(restarted.models().get("proxy/manual-chat").type, "chat")
  } finally {
    await cleanupRestarted()
  }
})

test("discovered models keep known endpoint types in status and native models while defaulting to chat", async () => {
  fixture.state.models = [{ id: "fixture-a" }, { id: "classifier", type: "decision" }, { id: "weird", type: "custom" }]
  const { host, cleanup } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  try {
    const status = await rpc(host).status({})
    const proxy = status.providers.find((p) => p.id === "proxy")
    assert.equal(proxy.modelDetails.find((d) => d.id === "fixture-a").type, "chat")
    assert.equal(proxy.modelDetails.find((d) => d.id === "classifier").type, "decision")
    assert.equal(proxy.modelDetails.find((d) => d.id === "weird").type, "chat")
    assert.equal(host.records().get("proxy").models.get("classifier").type, "decision")
    assert.equal(host.records().get("proxy").models.get("fixture-a").type, "chat")
    assert.equal(host.records().get("proxy").models.get("weird").type, "chat")
    assert.deepEqual(jsonSchemaErrors(DynamicProvidersRpc.methods.status.output, status), [])
    assert.equal(isStatusResult(status), true)
  } finally {
    await cleanup()
  }
})

test("setModelThinking persists per model as the default variant, leaves settings alone, and status reports details and preference", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = { displayStyle: "name" }
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const status = await rpc(host).status({})
    const proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual(proxy.modelIDs, ["fixture-a", "vendor/gpt-4o"])
    const detail = proxy.modelDetails.find((d) => d.id === "vendor/gpt-4o")
    assert.equal(detail.type, "chat")
    assert.equal(detail.name, "GPT-4o")
    assert.equal(detail.context, 128000)
    assert.equal(detail.output, 16384)
    assert.deepEqual(detail.input, ["text", "image"])
    assert.equal(detail.tools, true)
    assert.equal(detail.reasoning, true)
    assert.deepEqual(detail.thinking, { toggle: true, efforts: ["low", "high", "max"] })
    assert.equal(detail.preference, undefined)
    const plain = proxy.modelDetails.find((d) => d.id === "fixture-a")
    assert.equal(plain.thinking, undefined)
    assert.equal(plain.reasoning, undefined)
    assert.deepEqual(host.records().get("proxy").models.get("vendor/gpt-4o").variants, [
      { id: "off", settings: { reasoningEffort: "none" } },
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])

    const result = await rpc(host).setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "high" })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.providerID, "proxy")
    assert.equal(result.modelID, "vendor/gpt-4o")
    assert.equal(result.enabled, true)
    assert.equal(result.effort, "high")
    assert.equal(result.persisted, true)
    assert.equal(result.configPath, configPath)
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(saved.plugins[0].options.providers.proxy.models["vendor/gpt-4o"], {
      thinking: { enabled: true, effort: "high" },
    })
    assert.equal(host.models().get("proxy/vendor/gpt-4o").experimental.defaultVariant, "high")
    assert.equal(host.models().get("proxy/vendor/gpt-4o").settings?.reasoningEffort, undefined)
    const after = await rpc(host).status({})
    assert.deepEqual(after.providers.find((p) => p.id === "proxy").modelDetails.find((d) => d.id === "vendor/gpt-4o").preference, {
      enabled: true,
      effort: "high",
    })

    const off = await rpc(host).setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: false })
    assert.equal(off.ok, true, off.message)
    assert.equal(off.enabled, false)
    assert.equal("effort" in off, false)
    assert.deepEqual(
      JSON.parse(await fs.readFile(configPath, "utf8")).plugins[0].options.providers.proxy.models["vendor/gpt-4o"],
      { thinking: { enabled: false } },
    )
    assert.equal(host.models().get("proxy/vendor/gpt-4o").experimental.defaultVariant, "off")
    assert.equal(host.models().get("proxy/vendor/gpt-4o").settings?.reasoningEffort, undefined)
    const finalStatus = await rpc(host).status({})
    assert.deepEqual(
      finalStatus.providers.find((p) => p.id === "proxy").modelDetails.find((d) => d.id === "vendor/gpt-4o").preference,
      { enabled: false },
    )
  } finally {
    await cleanup()
  }
})

test("setModelLimit persists per model, applies limits to the host model, reports effective limits and resets to defaults", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const methods = DynamicProvidersRpc.methods
    const saved = await rpc(host).setModelLimit({ providerID: "proxy", modelID: "vendor/gpt-4o", context: 64000, input: 32000, output: 8192 })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(saved.persisted, true)
    assert.deepEqual(saved.limit, { context: 64000, input: 32000, output: 8192 })
    assert.equal(saved.configPath, configPath)
    assert.deepEqual(jsonSchemaErrors(methods.setModelLimit.output, saved), [])
    assert.equal(isSetModelLimitResult(saved), true)
    const config = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(config.plugins[0].options.providers.proxy.models["vendor/gpt-4o"].limit, {
      context: 64000,
      input: 32000,
      output: 8192,
    })
    const live = host.models().get("proxy/vendor/gpt-4o")
    assert.equal(live.limit.context, 64000)
    assert.equal(live.limit.input, 32000)
    assert.equal(live.limit.output, 8192)
    let detail = (await rpc(host).status({})).providers.find((p) => p.id === "proxy").modelDetails.find((d) => d.id === "vendor/gpt-4o")
    assert.equal(detail.context, 64000)
    assert.equal(detail.inputLimit, 32000)
    assert.equal(detail.output, 8192)
    assert.equal(isModelDetail(detail), true)

    // Changing one field keeps the other overrides.
    const outputOnly = await rpc(host).setModelLimit({ providerID: "proxy", modelID: "vendor/gpt-4o", output: 4096 })
    assert.equal(outputOnly.ok, true, JSON.stringify(outputOnly))
    assert.deepEqual(outputOnly.limit, { context: 64000, input: 32000, output: 4096 })
    assert.equal(host.models().get("proxy/vendor/gpt-4o").limit.context, 64000)
    assert.equal(host.models().get("proxy/vendor/gpt-4o").limit.output, 4096)

    // 0 restores the default for that field; all zeros remove the override.
    const reset = await rpc(host).setModelLimit({ providerID: "proxy", modelID: "vendor/gpt-4o", context: 0, input: 0, output: 0 })
    assert.equal(reset.ok, true, JSON.stringify(reset))
    assert.equal("limit" in reset, false)
    assert.deepEqual(jsonSchemaErrors(methods.setModelLimit.output, reset), [])
    assert.equal(isSetModelLimitResult(reset), true)
    const after = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.equal("limit" in after.plugins[0].options.providers.proxy.models["vendor/gpt-4o"], false)
    const restored = host.models().get("proxy/vendor/gpt-4o")
    assert.equal(restored.limit.context, 128000)
    assert.equal(restored.limit.output, 16384)
    detail = (await rpc(host).status({})).providers.find((p) => p.id === "proxy").modelDetails.find((d) => d.id === "vendor/gpt-4o")
    assert.equal(detail.context, 128000)
    assert.equal(detail.inputLimit, undefined)
    assert.equal(detail.output, 16384)

    const invalid = await rpc(host).setModelLimit({ providerID: "proxy", modelID: "vendor/gpt-4o", context: -1 })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, "invalid")
    assert.deepEqual(jsonSchemaErrors(methods.setModelLimit.output, invalid), [])
    assert.equal(isSetModelLimitResult(invalid), true)
    const missing = await rpc(host).setModelLimit({ providerID: "proxy", modelID: "missing", context: 100 })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, "invalid")
    const empty = await rpc(host).setModelLimit({ providerID: "proxy", modelID: "vendor/gpt-4o" })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, "invalid")
  } finally {
    await cleanup()
  }
})

test("setModelThinking without a plugin entry stays session-only and still applies in this session", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  const original = JSON.stringify({ providers: { proxy: { settings: { baseURL: fixture.baseURL } } } }, null, 2)
  await fs.writeFile(configPath, original)
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const result = await rpc(host).setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "low" })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.persisted, false)
    assert.equal("configPath" in result, false)
    assert.match(result.message, /Session only/)
    assert.equal(await fs.readFile(configPath, "utf8"), original, "config is not touched")
    assert.equal(host.models().get("proxy/vendor/gpt-4o").experimental.defaultVariant, "low")
    assert.equal(host.models().get("proxy/vendor/gpt-4o").settings?.reasoningEffort, undefined)
    const status = await rpc(host).status({})
    assert.deepEqual(
      status.providers.find((p) => p.id === "proxy").modelDetails.find((d) => d.id === "vendor/gpt-4o").preference,
      { enabled: true, effort: "low" },
    )
  } finally {
    await cleanup()
  }
})

test("setModelThinking rejects unknown providers/models, unsupported efforts and malformed input", async () => {
  const directory = await tempDir()
  await fs.writeFile(
    configFile(directory),
    JSON.stringify({ plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } }, null, 2),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const handlers = rpc(host)
    const methods = DynamicProvidersRpc.methods
    const checkFailure = (result, pattern) => {
      assert.equal(result.ok, false)
      assert.equal(result.code, "invalid")
      assert.match(result.message, pattern)
      assert.deepEqual(jsonSchemaErrors(methods.setModelThinking.output, result), [])
      assert.equal(isSetModelThinkingResult(result), true)
    }
    checkFailure(await handlers.setModelThinking({ providerID: "ghost", modelID: "vendor/gpt-4o", enabled: true }), /was not found on provider 'ghost'/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "missing-model", enabled: true }), /was not found/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "fixture-a", enabled: true }), /does not expose configurable thinking/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true }), /effort level is required/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "extreme" }), /Unsupported effort 'extreme'/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o" }), /enabled must be a boolean/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "", enabled: true }), /modelID is required/)
    checkFailure(await handlers.setModelThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "" }), /effort must be a non-empty string/)
    // Nothing was persisted by any rejected call.
    const saved = JSON.parse(await fs.readFile(configFile(directory), "utf8"))
    assert.equal(saved.plugins[0].options, undefined)
  } finally {
    await cleanup()
  }
})

test("setAutoRefresh persists per provider under the plugin's options and status reports it", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const before = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.equal(before.plugins[0].options, undefined, "no options are invented before the first toggle")
    const result = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.persisted, true)
    assert.match(result.message, /enabled/)
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.equal(saved.plugins[0].options.providers.proxy.autoRefresh, true)
    const status = await rpc(host).status({})
    assert.equal(status.providers.find((p) => p.id === "proxy").autoRefresh, true)

    const off = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: false })
    assert.equal(off.ok, true)
    assert.equal(JSON.parse(await fs.readFile(configPath, "utf8")).plugins[0].options.providers.proxy.autoRefresh, false)
    const statusAfter = await rpc(host).status({})
    assert.equal(statusAfter.providers.find((p) => p.id === "proxy").autoRefresh, undefined)
  } finally {
    await cleanup()
  }
})

test("idempotent settings saves leave the config file untouched (no extra hot reload)", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const { host, cleanup } = await boot({ directory, configFromFile: true })
  try {
    const first = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(first.ok, true, first.message)
    assert.equal(first.persisted, true)
    const before = await fs.stat(configPath, { bigint: true })
    await new Promise((resolve) => setTimeout(resolve, 25))
    const second = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(second.ok, true, second.message)
    assert.equal(second.persisted, true)
    const after = await fs.stat(configPath, { bigint: true })
    assert.equal(after.mtimeNs, before.mtimeNs, "same value is not rewritten")
  } finally {
    await cleanup()
  }
})

test("setAutoRefresh without a plugin entry stays session-only and says so", async () => {
  const directory = await tempDir()
  await fs.writeFile(configFile(directory), JSON.stringify({ providers: { proxy: { settings: { baseURL: fixture.baseURL } } } }, null, 2))
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const result = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(result.ok, true)
    assert.equal(result.persisted, false, "the config does not declare the plugin")
    assert.equal("configPath" in result, false)
    assert.match(result.message, /Session only/)
    const saved = JSON.parse(await fs.readFile(configFile(directory), "utf8"))
    assert.equal(saved.plugins, undefined, "no plugin registration is invented")
    const status = await rpc(host).status({})
    assert.equal(status.providers.find((p) => p.id === "proxy").autoRefresh, true, "session override still applies")
  } finally {
    await cleanup()
  }
})

test("setAutoRefresh accepts string plugin entries (converted in place) and rejects malformed/unknown input", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    ['{', `  "plugins": ["@plangto/opencode_fc_additionals_v2@1.0.2"],`, `  "providers": { "proxy": { "settings": { "baseURL": "${fixture.baseURL}" } } }`, '}'].join("\n"),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const result = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.persisted, true)
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(saved.plugins, [{ package: "@plangto/opencode_fc_additionals_v2@1.0.2", options: { providers: { proxy: { autoRefresh: true } } } }])

    const malformed = await rpc(host).setAutoRefresh({ providerID: "proxy" })
    assert.equal(malformed.ok, false)
    assert.equal(malformed.code, "invalid")
    const ghost = await rpc(host).setAutoRefresh({ providerID: "ghost", enabled: true })
    assert.equal(ghost.ok, false)
    assert.equal(ghost.code, "invalid")
    assert.match(ghost.message, /not a configured dynamic provider/)
  } finally {
    await cleanup()
  }
})

test("auto refresh timers fire only for opted-in providers, repeat, and stop when disabled or disposed", async () => {
  const other = await startFixture({ models: ["other-1"] })
  try {
    const directory = await tempDir()
    const host = createHost({
      directory,
      configProviders: {
        proxy: { settings: { baseURL: fixture.baseURL } },
        quiet: { settings: { baseURL: other.baseURL } },
      },
    })
    const service = createService(host, parseOptions({}), { autoRefreshMs: 20 })
    await host.integration.transform((editor) => service.transformIntegrations(editor))
    await host.provider.transform((editor) => service.transformProviders(editor))
    await host.model.transform((editor) => service.observeModels(editor))
    service.start()
    await settle(50)
    assert.deepEqual(service.scheduledAutoRefresh(), [], "nothing polls by default")

    const on = await service.setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(on.ok, true, on.message)
    assert.deepEqual(service.scheduledAutoRefresh(), ["proxy"])
    const baseline = fixture.state.seenAuth.length
    await until(() => fixture.state.seenAuth.length > baseline, 2000, "first auto refresh")
    await until(() => fixture.state.seenAuth.length > baseline + 1, 2000, "auto refresh repeats")
    assert.equal(other.state.seenAuth.length, 1, "the non-opted-in provider was never polled again")

    const off = await service.setAutoRefresh({ providerID: "proxy", enabled: false })
    assert.equal(off.ok, true)
    assert.deepEqual(service.scheduledAutoRefresh(), [])
    const after = fixture.state.seenAuth.length
    await settle(80)
    assert.equal(fixture.state.seenAuth.length, after, "no discovery after disabling")

    await service.setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.deepEqual(service.scheduledAutoRefresh(), ["proxy"])
    await service.dispose()
    assert.deepEqual(service.scheduledAutoRefresh(), [], "dispose clears timers")
    const disposed = fixture.state.seenAuth.length
    await settle(80)
    assert.equal(fixture.state.seenAuth.length, disposed, "no discovery after disposal")
  } finally {
    await other.close()
  }
})

test("settings saves let the next plugin generation reuse cached models; explicit refresh still fetches", async () => {
  const directory = await tempDir()
  const config = testConfigPath(directory, "opencode.jsonc")
  await fs.mkdir(path.dirname(config), { recursive: true })
  await fs.writeFile(
    config,
    JSON.stringify(
      {
        plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }],
        providers: { proxy: { settings: { baseURL: fixture.baseURL } } },
      },
      null,
      2,
    ),
  )
  const first = createHost({ directory, configFromFile: true })
  first.options = {}
  const cleanupFirst = await plugin.setup(first)
  try {
    await settle()
    await rpc(first).status({})
    assert.equal(fixture.state.seenAuth.length, 1, "first generation fetched models")
    const saved = await rpc(first).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(saved.ok, true, saved.message)
    assert.equal(saved.persisted, true)
    await cleanupFirst()

    const second = createHost({ directory, configFromFile: true })
    second.options = {}
    const cleanupSecond = await plugin.setup(second)
    try {
      await settle()
      const status = await rpc(second).status({})
      assert.deepEqual(models(second, "proxy"), ["fixture-a", "vendor/gpt-4o"])
      assert.equal(status.providers.find((p) => p.id === "proxy")?.models, 2)
      assert.equal(fixture.state.seenAuth.length, 1, "startup after a setting save reused the cached inventory")
      const refreshed = await rpc(second).refresh({})
      assert.equal(refreshed.failures, 0)
      assert.equal(fixture.state.seenAuth.length, 2, "explicit refresh still re-fetches the endpoint")
    } finally {
      await cleanupSecond()
    }
  } finally {
    await cleanupFirst()
  }
})

test("settings RPCs do not wait behind in-flight discovery or a waiting status call", async () => {
  fixture.state.hold = true
  fixture.state.held = []
  const host = createHost({
    directory: await tempDir(),
    configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } },
  })
  host.options = {}
  const cleanup = await plugin.setup(host)
  try {
    await until(() => fixture.state.held?.length === 1, 2000, "startup discovery in flight")
    const waitingStatus = rpc(host).status({})
    const started = Date.now()
    const result = await rpc(host).setAutoRefresh({ providerID: "proxy", enabled: true })
    assert.equal(result.ok, true, result.message)
    assert.ok(Date.now() - started < 500, `setting save waited ${Date.now() - started}ms behind discovery/status`)
    fixture.state.hold = false
    const held = fixture.state.held
    fixture.state.held = []
    for (const release of held) release()
    const settled = await waitingStatus
    assert.deepEqual(settled.providers.find((p) => p.id === "proxy").modelIDs.sort(), ["fixture-a", "vendor/gpt-4o"])
  } finally {
    fixture.state.hold = false
    for (const release of fixture.state.held ?? []) release()
    fixture.state.held = []
    await cleanup()
  }
})

test("anthropic-package providers are discovered with the Anthropic wire protocol (x-api-key, no Bearer)", async () => {
  process.env.OPENCODE_LOCAL_ANTHROPICISH_API_KEY = "sk-ant-fixture"
  const { host } = await boot({
    configProviders: {
      anthropicish: { package: "@opencode/ai/providers/anthropic", settings: { baseURL: fixture.baseURL } },
    },
  })
  assert.deepEqual(models(host, "anthropicish"), ["fixture-a", "vendor/gpt-4o"])
  assert.deepEqual(fixture.state.seenXApiKey, ["sk-ant-fixture"], "authenticated via x-api-key")
  assert.deepEqual(fixture.state.seenAuth, [null], "no Authorization header for anthropic style")
  const status = await rpc(host).status({})
  assert.equal(status.providers.length, 1)
  assert.equal(status.providers[0].models, 2)
})

test("explicit opt-in adds discovered models alongside explicit ones; aisdk package specifier is compatible", async () => {
  const { host } = await boot(
    {
      configProviders: {
        pinned: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: fixture.baseURL }, models: { manual: {} } },
      },
    },
    { providers: { pinned: { discover: true, displayStyle: "name" } } },
  )
  assert.deepEqual(models(host, "pinned"), ["fixture-a", "manual", "vendor/gpt-4o"])
  assert.equal(host.records().get("pinned").models.get("vendor/gpt-4o").name, "GPT-4o")
})

test("manual config model overrides keep precedence over discovered metadata", async () => {
  const { host } = await boot(
    {
      configProviders: {
        proxy: {
          settings: { baseURL: fixture.baseURL },
          models: { "vendor/gpt-4o": { name: "My Override", limit: { output: 1234 } }, "fixture-a": { disabled: true } },
        },
      },
    },
    { providers: { proxy: { discover: true } } },
  )
  const final = host.models()
  assert.equal(final.get("proxy/vendor/gpt-4o").name, "My Override")
  assert.equal(final.get("proxy/vendor/gpt-4o").limit.output, 1234)
  assert.equal(final.get("proxy/vendor/gpt-4o").limit.context, 128000, "discovered fields not overridden stay")
  assert.equal(final.get("proxy/vendor/gpt-4o").capabilities.tools, true)
  assert.equal(final.get("proxy/fixture-a").enabled, false)
})

test("behaviour does not depend on fold order relative to the config provider plugin", async () => {
  for (const configOrder of ["after", "before"]) {
    const { host } = await boot({ configOrder, configProviders: { proxy: { settings: { baseURL: fixture.baseURL } }, pinned: { settings: { baseURL: fixture.baseURL }, models: { manual: {} } } } })
    assert.deepEqual(models(host, "proxy"), ["fixture-a", "vendor/gpt-4o"], configOrder)
    assert.deepEqual(models(host, "pinned"), ["manual"], configOrder)
    fixture.state.models = ["only-new"]
    await rpc(host).refresh({})
    assert.deepEqual(models(host, "proxy"), ["only-new"], configOrder)
    fixture.state.models = ["fixture-a", "vendor/gpt-4o"]
  }
})

test("providers removed from config disappear after the next fold; newly configured ones are discovered once", async () => {
  const config = { proxy: { settings: { baseURL: fixture.baseURL } } }
  const { host } = await boot({ configProviders: config })
  assert.deepEqual(models(host, "proxy"), ["fixture-a", "vendor/gpt-4o"])
  delete config.proxy
  config.later = { settings: { baseURL: fixture.baseURL } }
  const before = fixture.state.seenAuth.length
  await host.provider.reload() // simulates core reacting to config.updated
  await settle()
  await rpc(host).status({})
  await settle()
  await host.provider.reload()
  assert.equal(host.records().has("proxy") && models(host, "proxy").length > 0, false, "removed provider not resurrected")
  assert.deepEqual(models(host, "later"), ["fixture-a", "vendor/gpt-4o"])
  assert.equal(fixture.state.seenAuth.length - before, 1, "exactly one discovery for the new provider")
})

test("refresh removes stale IDs, adds new ones, and retains last-good inventory on outage and empty results", async () => {
  const { host } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  const refresh = tool(host, "refresh-models")
  assert.deepEqual(models(host, "proxy"), ["fixture-a", "vendor/gpt-4o"])

  fixture.state.models = ["fixture-b", "vendor/gpt-4o"]
  let out = await refresh.execute({}, {})
  assert.match(out.content, /Reloaded 2 model\(s\) from 1 provider/)
  assert.deepEqual(models(host, "proxy"), ["fixture-b", "vendor/gpt-4o"])

  fixture.state.status = 503
  out = await refresh.execute({}, {})
  assert.match(out.content, /failure/)
  assert.match(out.content, /keeping 2 previous model/)
  assert.deepEqual(models(host, "proxy"), ["fixture-b", "vendor/gpt-4o"])

  fixture.state.status = 200
  fixture.state.models = []
  out = await refresh.execute({}, {})
  assert.match(out.content, /returned 0 models \(keeping previous models\)/)
  assert.deepEqual(models(host, "proxy"), ["fixture-b", "vendor/gpt-4o"])

  // Replaying the fold (e.g. an unrelated reload) keeps the snapshot stable.
  await host.provider.reload()
  assert.deepEqual(models(host, "proxy"), ["fixture-b", "vendor/gpt-4o"])

  const status = await rpc(host).status({})
  assert.equal(status.providers[0].models, 2)
  assert.match(status.providers[0].lastError, /0 models/)
})

test("refresh via RPC targets a single provider and reports ineligible IDs", async () => {
  const other = await startFixture({ models: ["other-1"] })
  try {
    const { host } = await boot({
      configProviders: {
        proxy: { settings: { baseURL: fixture.baseURL } },
        second: { settings: { baseURL: other.baseURL } },
      },
    })
    fixture.state.models = ["changed"]
    other.state.models = ["other-2"]
    const result = await rpc(host).refresh({ providerID: "second" })
    assert.deepEqual(result.updatedProviderIds, ["second"])
    assert.deepEqual(models(host, "second"), ["other-2"])
    assert.deepEqual(models(host, "proxy"), ["fixture-a", "vendor/gpt-4o"])
    const missing = await rpc(host).refresh({ providerID: "nope" })
    assert.equal(missing.failures, 1)
    assert.match(missing.errors[0], /not eligible/)
  } finally {
    await other.close()
  }
})

test("discovery authenticates exactly like 2.0.21 execution: active connection (newest stored, then env), then settings.apiKey", async () => {
  const cases = [
    { name: "settings + stored", settings: "sk-test-settings", env: undefined, stored: "sk-test-stored", expect: "sk-test-stored" },
    { name: "env + stored", settings: undefined, env: "sk-test-env", stored: "sk-test-stored", expect: "sk-test-stored" },
    { name: "env + settings", settings: "sk-test-settings", env: "sk-test-env", stored: undefined, expect: "sk-test-env" },
    { name: "env only", settings: undefined, env: "sk-test-env", stored: undefined, expect: "sk-test-env" },
    { name: "settings only", settings: "sk-test-settings", env: undefined, stored: undefined, expect: "sk-test-settings" },
  ]
  for (const item of cases) {
    if (item.env) process.env.OPENCODE_LOCAL_PROXY_API_KEY = item.env
    else delete process.env.OPENCODE_LOCAL_PROXY_API_KEY
    fixture.state.requireKey = item.expect
    const { host, cleanup } = await boot({
      configProviders: { proxy: { settings: { baseURL: fixture.baseURL, ...(item.settings ? { apiKey: item.settings } : {}) } } },
      credentials: item.stored ? { proxy: { type: "key", key: item.stored } } : {},
    })
    assert.deepEqual(models(host, "proxy"), ["fixture-a", "vendor/gpt-4o"], item.name)
    assert.equal(fixture.state.seenAuth.at(-1), `Bearer ${item.expect}`, item.name)
    assertNoSecret(await rpc(host).status({}), "status")
    assertNoSecret(await rpc(host).refresh({}), "refresh")
    assertNoSecret((await tool(host, "refresh-models").execute({}, {})).content, "tool output")
    await cleanup()
  }
})

test("OAuth connections are rejected for discovery rather than used as API keys", async () => {
  const { host } = await boot({
    configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } },
    credentials: { proxy: { type: "oauth", access: "sk-test-oauth-token", refresh: "r", expires: 0, methodID: "m" } },
  })
  assert.equal(models(host, "proxy").length, 0)
  const result = await rpc(host).refresh({})
  assert.equal(result.failures, 1)
  assert.match(result.errors[0], /OAuth connection/)
  assert.equal(fixture.state.seenAuth.some((value) => value && value.includes("sk-test-oauth")), false)
  assertNoSecret(result)
})

test("integration transform registers key and legacy env methods for managed providers without clobbering config env", async () => {
  const { host } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  const methods = host.integrations().get("proxy").methods
  assert.ok(methods.some((m) => m.type === "key"))
  assert.deepEqual(methods.find((m) => m.type === "env"), { type: "env", names: ["OPENCODE_LOCAL_PROXY_API_KEY"] })
})

test("add-provider via RPC: discovers with the key, persists secret-free config, stores key via integration", async () => {
  fixture.state.requireKey = "sk-test-added-key"
  const directory = await tempDir()
  await fs.writeFile(configFile(directory), '{\n  // keep me\n  "model": "x/y"\n}\n')
  const { host } = await boot({ directory })
  const result = await rpc(host).addProvider({ providerID: "added", baseURL: `${fixture.baseURL}/`, apiKey: "sk-test-added-key" })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.modelCount, 2)
  assert.equal(result.credentialStored, true)
  assert.equal(result.configPath, configFile(directory))
  assertNoSecret(result, "add result")

  const text = await fs.readFile(configFile(directory), "utf8")
  assert.match(text, /\/\/ keep me/)
  assert.equal(text.includes("sk-test"), false, "secret never written to config")
  assert.match(text, /"baseURL": "http:\/\/127\.0\.0\.1:\d+\/v1"/)
  assert.match(text, new RegExp(`"package": "${NATIVE.replaceAll("/", "\\/")}"`))
  assert.equal(
    await fs.stat(path.join(directory, "opencode.jsonc")).then(() => true, () => false),
    false,
    "no per-project config is written",
  )
  assert.deepEqual(await fs.readdir(path.dirname(configFile(directory))), ["opencode.jsonc"])

  assert.deepEqual(host.calls.connectKey, [{ integrationID: "added" }])
  assert.deepEqual(host.stored.added, { type: "key", key: "sk-test-added-key" })
  // Live before config reload: pending provider is injected and enabled.
  assert.deepEqual(models(host, "added"), ["fixture-a", "vendor/gpt-4o"])
  assert.equal(host.records().get("added").provider.activation, "enabled")
  decodeModels(host.records().get("added"))
})

test("add-provider duplicates require overwrite; overwrite updates in place; invalid input never writes", async () => {
  const directory = await tempDir()
  const { host } = await boot({ directory, configProviders: { builtin: { settings: {} } } })
  const add = rpc(host).addProvider

  let result = await add({ providerID: "builtin", baseURL: fixture.baseURL })
  assert.equal(result.ok, false)
  assert.equal(result.code, "duplicate")

  result = await add({ providerID: "fresh", baseURL: fixture.baseURL })
  assert.equal(result.ok, true)
  result = await add({ providerID: "fresh", baseURL: fixture.baseURL })
  assert.equal(result.code, "duplicate")
  result = await add({ providerID: "fresh", baseURL: fixture.baseURL, overwrite: true })
  assert.equal(result.ok, true)
  assert.match(result.message, /updated/)

  for (const bad of [
    { providerID: "has space", baseURL: fixture.baseURL },
    { providerID: "x", baseURL: "ftp://nope" },
    { providerID: "x", baseURL: "http://user:sk-test-inurl@127.0.0.1:1/v1" },
    { providerID: "", baseURL: fixture.baseURL },
    "not-an-object",
  ]) {
    const out = await add(bad)
    assert.equal(out.ok, false)
    assert.equal(out.code, "invalid")
    assertNoSecret(out)
  }
  const ids = Object.keys(JSON.parse(await fs.readFile(configFile(directory), "utf8")).providers)
  assert.deepEqual(ids, ["fresh"])
})

test("add-provider discovery failure or empty inventory persists nothing", async () => {
  const directory = await tempDir()
  const { host } = await boot({ directory })
  fixture.state.status = 500
  let result = await rpc(host).addProvider({ providerID: "down", baseURL: fixture.baseURL })
  assert.equal(result.code, "discovery_failed")
  fixture.state.status = 200
  fixture.state.models = []
  result = await rpc(host).addProvider({ providerID: "empty", baseURL: fixture.baseURL })
  assert.equal(result.code, "discovery_failed")
  assert.deepEqual(await fs.readdir(directory), [])
})

test("add-provider keeps the secret out of config when the credential store fails", async () => {
  const directory = await tempDir()
  const { host } = await boot({ directory, connectFails: true })
  const result = await rpc(host).addProvider({ providerID: "added", baseURL: fixture.baseURL, apiKey: "sk-test-fallback" })
  assert.equal(result.ok, true)
  assert.equal(result.credentialStored, false)
  assert.match(result.warnings[0], /could not be stored/)
  assertNoSecret(result)
  assert.equal((await fs.readFile(configFile(directory), "utf8")).includes("sk-test"), false)
})

test("add-provider tool never accepts API keys and refuses malformed config", async () => {
  const directory = await tempDir()
  await fs.writeFile(testConfigPath(directory, "opencode.json"), "{ broken")
  const { host } = await boot({ directory })
  const add = tool(host, "add-provider")
  assert.equal("apiKey" in add.input.properties, false)
  assert.equal(add.input.additionalProperties, false)
  const out = await add.execute({ providerID: "x", baseURL: fixture.baseURL, apiKey: "sk-test-tool" }, {})
  assert.match(out.content, /malformed/)
  assert.equal(await fs.readFile(testConfigPath(directory, "opencode.json"), "utf8"), "{ broken")
  assertNoSecret(out.content)
  assert.equal(fixture.state.seenAuth.includes("Bearer sk-test-tool"), false)
})

test("tool names satisfy core's registration rule and results use { content }", async () => {
  const { host } = await boot({})
  assert.deepEqual(host.tools.map((t) => t.name).sort(), ["add-provider", "refresh-models"])
  for (const t of host.tools) {
    assert.match(t.name, /^[A-Za-z0-9_-]{1,128}$/)
    assert.equal(typeof t.description, "string")
    assert.equal(t.input.type, "object")
  }
  const out = await tool(host, "refresh-models").execute({}, {})
  assert.equal(typeof out.content, "string")
  assert.match(out.content, /No dynamic providers configured/)
})

test("concurrent refresh and add calls are serialized without lost updates", async () => {
  const directory = await tempDir()
  const { host } = await boot({ directory, configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  const handlers = rpc(host)
  const results = await Promise.all([
    handlers.refresh({}),
    handlers.addProvider({ providerID: "a1", baseURL: fixture.baseURL }),
    handlers.addProvider({ providerID: "a2", baseURL: fixture.baseURL }),
    handlers.refresh({}),
  ])
  assert.equal(results[1].ok, true)
  assert.equal(results[2].ok, true)
  const ids = Object.keys(JSON.parse(await fs.readFile(configFile(directory), "utf8")).providers).sort()
  assert.deepEqual(ids, ["a1", "a2"])
})

test("cleanup stops the detached startup discovery and later reloads", async () => {
  const directory = await tempDir()
  const host = createHost({ directory, configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  const cleanup = await plugin.setup(host)
  await cleanup()
  await settle()
  assert.equal(fixture.state.seenAuth.length, 0)
  assert.deepEqual(models(host, "proxy"), [])
})

test("repeated setup generations register exactly one tool pair and one RPC handler each", async () => {
  for (let i = 0; i < 3; i++) {
    const { host, cleanup } = await boot({})
    assert.equal(host.tools.length, 2)
    assert.equal(host.rpcs.length, 1)
    await cleanup()
  }
})

test("addModel applies optional max input/output limits to the saved model", async () => {
  const directory = await tempDir()
  await fs.writeFile(
    configFile(directory),
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const host = createHost({ directory, configFromFile: true })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const added = await rpc(host).addModel({
      providerID: "proxy",
      modelIDs: ["limited"],
      limit: { input: 200000, output: 8192 },
    })
    assert.equal(added.ok, true, added.message)
    assert.match(added.message, /200k|200000/)
    const saved = JSON.parse(await fs.readFile(configFile(directory), "utf8"))
    assert.equal(saved.providers.proxy.models.limited.limit.input, 200000)
    assert.equal(saved.providers.proxy.models.limited.limit.output, 8192)
  } finally {
    await cleanup()
  }
})

test("setSessionContext adds a derived context model, switches the session, persists the override, restores it on prompt, and reset removes it", async () => {
  const { host, cleanup } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  try {
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    const handlers = rpc(host)
    const methods = DynamicProvidersRpc.methods
    const before = await handlers.getSessionContext({ sessionID: "ses_ctx" })
    assert.equal(before.modelID, "fixture-a")
    assert.equal(before.defaultContext, 128000)
    assert.equal(before.context, undefined)
    assert.deepEqual(jsonSchemaErrors(methods.getSessionContext.output, before), [])

    const set = await handlers.setSessionContext({ sessionID: "ses_ctx", context: 64000 })
    assert.equal(set.ok, true, set.message)
    assert.equal(set.modelID, "fixture-a~ctx64000")
    assert.equal(set.context, 64000)
    assert.deepEqual(jsonSchemaErrors(methods.setSessionContext.output, set), [])
    const derived = host.models().get("proxy/fixture-a~ctx64000")
    assert.ok(derived, "derived model is in the live model list")
    assert.equal(derived.limit.context, 64000)
    assert.equal(derived.limit.input, undefined)
    assert.equal(derived.modelID, "fixture-a")
    assert.equal(host.session.switched.at(-1).model.id, "fixture-a~ctx64000")
    assert.equal(host.pluginStorage.get("sessionContext/ses_ctx").context, 64000)

    const info = await handlers.getSessionContext({ sessionID: "ses_ctx" })
    assert.equal(info.context, 64000)
    assert.equal(info.defaultContext, 128000)

    // A TUI prompt that re-sends the base model is switched back to the derived model.
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    const switches = host.session.switched.length
    await host.session.hooks.prompt({ sessionID: "ses_ctx" })
    assert.equal(host.session.switched.length, switches + 1)
    assert.equal(host.session.current.id, "fixture-a~ctx64000")

    const reset = await handlers.setSessionContext({ sessionID: "ses_ctx", context: 0 })
    assert.equal(reset.ok, true, reset.message)
    assert.equal(reset.modelID, "fixture-a")
    assert.deepEqual(jsonSchemaErrors(methods.setSessionContext.output, reset), [])
    assert.equal(host.models().get("proxy/fixture-a~ctx64000"), undefined)
    assert.equal(host.pluginStorage.has("sessionContext/ses_ctx"), false)
    assert.equal(host.session.current.id, "fixture-a")

    const invalid = await handlers.setSessionContext({ sessionID: "ses_ctx", context: 500 })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, "invalid")
  } finally {
    await cleanup()
  }
})

test("managed providers default to a 180s request timeout, preserve explicit timeouts, and setRequestTimeout persists and reloads", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }],
        providers: {
          proxy: { settings: { baseURL: fixture.baseURL } },
          explicit: { settings: { baseURL: fixture.baseURL, timeout: 45000 } },
          pinned: { settings: { baseURL: fixture.baseURL }, models: { manual: {} } },
        },
      },
      null,
      2,
    ),
  )
  const { host, cleanup } = await boot({ directory, configFromFile: true })
  const methods = DynamicProvidersRpc.methods
  try {
    assert.equal(host.records().get("proxy").provider.settings.timeout, 180000, "default timeout is applied at fold")
    assert.equal(host.records().get("explicit").provider.settings.timeout, 45000, "explicit config timeout wins")
    assert.equal(host.records().get("pinned").provider.settings.timeout, undefined, "unmanaged providers are not changed")
    const settings = await rpc(host).getSettings({})
    assert.deepEqual(settings, { requestTimeoutSeconds: 180 })
    assert.deepEqual(jsonSchemaErrors(methods.getSettings.output, settings), [])
    const initial = await rpc(host).status({})
    assert.equal(initial.requestTimeoutSeconds, 180)
    assert.deepEqual(jsonSchemaErrors(methods.status.output, initial), [])

    const saved = await rpc(host).setRequestTimeout({ seconds: 60 })
    assert.equal(saved.ok, true, saved.message)
    assert.equal(saved.requestTimeoutSeconds, 60)
    assert.equal(saved.persisted, true)
    assert.equal(saved.configPath, configPath)
    assert.deepEqual(jsonSchemaErrors(methods.setRequestTimeout.output, saved), [])
    const config = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.equal(config.plugins[0].options.requestTimeoutSeconds, 60)
    assert.equal(config.providers.proxy.settings.baseURL, fixture.baseURL, "other providers/options are preserved")
    assert.equal(host.records().get("proxy").provider.settings.timeout, 60000)
    assert.equal(host.records().get("explicit").provider.settings.timeout, 45000)
    assert.equal((await rpc(host).getSettings({})).requestTimeoutSeconds, 60)
    assert.equal((await rpc(host).status({})).requestTimeoutSeconds, 60)

    const invalid = await rpc(host).setRequestTimeout({ seconds: 4 })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, "invalid")
    assert.equal((await rpc(host).getSettings({})).requestTimeoutSeconds, 60)
  } finally {
    await cleanup()
  }

  const optionsHost = createHost({
    directory: await tempDir(),
    configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } },
  })
  optionsHost.options = { requestTimeoutSeconds: 90 }
  const cleanupOptions = await plugin.setup(optionsHost)
  await settle()
  try {
    assert.equal(optionsHost.records().get("proxy").provider.settings.timeout, 90000)
    assert.equal((await rpc(optionsHost).getSettings({})).requestTimeoutSeconds, 90)
  } finally {
    await cleanupOptions()
  }
})

test("addModel defaults custom model limits to 128k/4k, defaults thinking off, and custom IDs survive discovery refreshes", async () => {
  fixture.state.models = ["fixture-a"]
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const { host, cleanup } = await boot({ directory, configFromFile: true })
  try {
    assert.deepEqual(models(host, "proxy"), ["fixture-a"])
    const added = await rpc(host).addModel({ providerID: "proxy", modelIDs: ["vendor/gpt-4o", "custom-1"] })
    assert.equal(added.ok, true, added.message)
    assert.deepEqual(added.added, ["vendor/gpt-4o", "custom-1"])
    await host.configReload()
    const config = JSON.parse(await fs.readFile(configPath, "utf8"))
    for (const id of ["vendor/gpt-4o", "custom-1"]) {
      assert.equal(config.providers.proxy.models[id].limit.input, 128000, `${id} default max input`)
      assert.equal(config.providers.proxy.models[id].limit.output, 4096, `${id} default max output`)
    }
    assert.equal(config.plugins[0].options.providers.proxy.discover, true)
    assert.deepEqual(config.plugins[0].options.providers.proxy.models["vendor/gpt-4o"].thinking, { enabled: false })
    assert.equal(host.models().get("proxy/vendor/gpt-4o").experimental.defaultVariant, "off")
    assert.equal(host.models().get("proxy/vendor/gpt-4o").limit.input, 128000)
    assert.equal(host.models().get("proxy/vendor/gpt-4o").limit.output, 4096)
    assert.equal("release_date" in config.providers.proxy.models["vendor/gpt-4o"], false, "manual model must not persist release_date")
    assert.equal(host.models().get("proxy/vendor/gpt-4o").time.released, 0, "manual model must stay visible in the Desktop picker")
    assert.equal(host.models().get("proxy/fixture-a").time.released, 0, "discovered model must stay visible in the Desktop picker")

    let status = await rpc(host).status({})
    let proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual([...proxy.modelIDs].sort(), ["custom-1", "fixture-a", "vendor/gpt-4o"])
    assert.equal(proxy.modelDetails.find((d) => d.id === "custom-1").source, "custom")
    assert.equal(proxy.modelDetails.find((d) => d.id === "vendor/gpt-4o").source, "custom")
    assert.equal(proxy.modelDetails.find((d) => d.id === "vendor/gpt-4o").preference.enabled, false)
    assert.equal(proxy.modelDetails.find((d) => d.id === "fixture-a").source, "discovered")

    // Failed refresh keeps everything, including custom models.
    fixture.state.status = 503
    const failed = await rpc(host).refresh({})
    assert.equal(failed.failures, 1)
    assert.deepEqual([...models(host, "proxy")].sort(), ["custom-1", "fixture-a", "vendor/gpt-4o"])

    // Successful refresh replaces discovered inventory but never deletes custom config models.
    fixture.state.status = 200
    fixture.state.models = ["fixture-b"]
    const refreshed = await rpc(host).refresh({})
    assert.equal(refreshed.failures, 0, refreshed.errors.join("\n"))
    assert.deepEqual([...models(host, "proxy")].sort(), ["custom-1", "fixture-b", "vendor/gpt-4o"])
    assert.equal(JSON.parse(await fs.readFile(configPath, "utf8")).providers.proxy.models["custom-1"].limit.output, 4096)
    status = await rpc(host).status({})
    proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual([...proxy.modelIDs].sort(), ["custom-1", "fixture-b", "vendor/gpt-4o"])
    assert.equal(proxy.modelDetails.find((d) => d.id === "custom-1").source, "custom")
    assert.equal(proxy.modelDetails.find((d) => d.id === "fixture-b").source, "discovered")
    assert.equal(isStatusResult(status), true)
  } finally {
    await cleanup()
  }
})

test("session auto-compact sends without queue by default, persists the setting, and turning off cancels a queued compaction", async () => {
  const { host, cleanup } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  try {
    const handlers = rpc(host)
    const methods = DynamicProvidersRpc.methods
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    const set = await handlers.setSessionAutoCompact({ sessionID: "ses_auto", tokens: 100000 })
    assert.equal(set.ok, true, set.message)
    assert.equal(set.autoCompactAt, 100000)
    assert.equal(set.autoCompactQueue, false)
    assert.deepEqual(jsonSchemaErrors(methods.setSessionAutoCompact.output, set), [])
    assert.deepEqual(host.pluginStorage.get("sessionAutoCompact/ses_auto"), { tokens: 100000 })
    let info = await handlers.getSessionContext({ sessionID: "ses_auto" })
    assert.equal(info.autoCompactAt, 100000)
    assert.equal(info.autoCompactQueue, false)
    assert.deepEqual(jsonSchemaErrors(methods.getSessionContext.output, info), [])

    // Below threshold: no compaction.
    host.emit({ type: "session.step.ended", data: { sessionID: "ses_auto", tokens: { input: 80000, output: 5000, cache: { read: 10000 } } } })
    await settle()
    assert.equal(host.session.compactCalls.length, 0)
    info = await handlers.getSessionContext({ sessionID: "ses_auto" })
    assert.equal(info.usedTokens, 95000)
    assert.equal(set.message.includes("interrupting"), false)

    // Saving a threshold never triggers compaction by itself, even when current usage is above it.
    const lowered = await handlers.setSessionAutoCompact({ sessionID: "ses_auto", tokens: 90000 })
    assert.equal(lowered.ok, true, lowered.message)
    await settle()
    assert.equal(host.session.compactCalls.length, 0, "saving must not queue compaction")

    // At/above threshold: one compaction without delivery (queue off by default), never duplicated while pending.
    host.emit({ type: "session.step.ended", data: { sessionID: "ses_auto", tokens: { input: 90000, output: 5000, reasoning: 2000, cache: { read: 10000, write: 3000 } } } })
    await until(() => host.session.compactCalls.length === 1, 2000, "triggered compaction")
    assert.deepEqual(host.session.compactCalls[0], { sessionID: "ses_auto" })
    assert.equal(host.session.commandCalls.length, 0)
    host.emit({ type: "session.step.ended", data: { sessionID: "ses_auto", tokens: { input: 120000 } } })
    await settle()
    assert.equal(host.session.compactCalls.length, 1, "no duplicate while compaction is pending")

    // Turning off removes the still-queued compaction through the inbox and clears state.
    const off = await handlers.setSessionAutoCompact({ sessionID: "ses_auto", tokens: 0 })
    assert.equal(off.ok, true, off.message)
    assert.equal("autoCompactAt" in off, false)
    assert.deepEqual(host.session.inboxCancelCalls, [{ sessionID: "ses_auto", inboxID: "inbox_compact_1" }])
    assert.equal(host.pluginStorage.has("sessionAutoCompact/ses_auto"), false)
    info = await handlers.getSessionContext({ sessionID: "ses_auto" })
    assert.equal(info.autoCompactAt, undefined)
    assert.equal(info.autoCompactQueue, undefined)

    // Invalid thresholds and malformed queue flags are rejected.
    assert.equal((await handlers.setSessionAutoCompact({ sessionID: "ses_auto", tokens: 500 })).ok, false)
    assert.equal((await handlers.setSessionAutoCompact({ sessionID: "ses_auto", tokens: 100000, queue: "yes" })).ok, false)
  } finally {
    await cleanup()
  }
})

test("session auto-compact queue option persists and hooks always read fresh transcript tokens", async () => {
  const { host, cleanup } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  try {
    const handlers = rpc(host)
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    const set = await handlers.setSessionAutoCompact({ sessionID: "ses_queue", tokens: 50000, queue: true })
    assert.equal(set.ok, true, set.message)
    assert.equal(set.autoCompactAt, 50000)
    assert.equal(set.autoCompactQueue, true)
    assert.deepEqual(host.pluginStorage.get("sessionAutoCompact/ses_queue"), { tokens: 50000, queue: true })
    const info = await handlers.getSessionContext({ sessionID: "ses_queue" })
    assert.equal(info.autoCompactAt, 50000)
    assert.equal(info.autoCompactQueue, true)

    // First idle hook sees a below-threshold transcript and caches it.
    host.session.contextValue = [{ type: "assistant", tokens: { input: 30000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } }]
    await host.session.hooks["experimental.idle"]({ sessionID: "ses_queue" })
    await settle()
    assert.equal(host.session.compactCalls.length, 0)

    // The next idle hook must re-read the transcript instead of reusing the stale cached count.
    host.session.contextValue = [{ type: "assistant", tokens: { input: 60000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } }]
    await host.session.hooks["experimental.idle"]({ sessionID: "ses_queue" })
    await until(() => host.session.compactCalls.length === 1, 2000, "hook-triggered compaction")
    assert.deepEqual(host.session.compactCalls[0], { sessionID: "ses_queue", delivery: "queue" })

    // Compaction completion clears pending state and stale usage; the next read comes from the context.
    host.emit({ type: "session.compaction.ended", data: { sessionID: "ses_queue", tokens: { input: 900, output: 100 } } })
    await settle()
    host.session.contextValue = [{ type: "compaction", status: "completed", tokens: { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }]
    const after = await handlers.getSessionContext({ sessionID: "ses_queue" })
    assert.equal(after.usedTokens, 1000)
    assert.equal(after.autoCompactAt, 50000)
    assert.equal(after.autoCompactQueue, true)

    // The experimental.step hook also observes fresh transcript usage without tokens on the hook payload.
    host.session.contextValue = [{ type: "assistant", tokens: { input: 70000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }]
    await host.session.hooks["experimental.step"]({ sessionID: "ses_queue", first: false, messages: [] })
    await until(() => host.session.compactCalls.length === 2, 2000, "step-hook compaction")
    assert.deepEqual(host.session.compactCalls[1], { sessionID: "ses_queue", delivery: "queue" })
  } finally {
    await cleanup()
  }
})

test("setSessionThinking applies the native session variant per chat, persists per session and never writes the global model default", async () => {
  const directory = await tempDir()
  const configPath = configFile(directory)
  await fs.writeFile(
    configPath,
    JSON.stringify(
      { plugins: [{ package: "@plangto/opencode_fc_additionals_v2" }], providers: { proxy: { settings: { baseURL: fixture.baseURL } } } },
      null,
      2,
    ),
  )
  const host = createHost({ directory, configFromFile: true })
  const cleanup = await plugin.setup(host)
  await settle()
  try {
    const handlers = rpc(host)
    const methods = DynamicProvidersRpc.methods
    const beforeConfig = await fs.readFile(configPath, "utf8")
    host.session.current = { providerID: "proxy", id: "vendor/gpt-4o" }

    const high = await handlers.setSessionThinking({
      sessionID: "ses_think_a",
      providerID: "proxy",
      modelID: "vendor/gpt-4o",
      enabled: true,
      effort: "high",
    })
    assert.equal(high.ok, true, high.message)
    assert.equal(high.applied, true)
    assert.equal(high.persisted, true)
    assert.equal(high.sessionID, "ses_think_a")
    assert.deepEqual(jsonSchemaErrors(methods.setSessionThinking.output, high), [])
    assert.equal(isSetSessionThinkingResult(high), true)
    assert.equal(host.session.current.variant, "high")
    assert.deepEqual(host.session.switched.at(-1), {
      sessionID: "ses_think_a",
      model: { providerID: "proxy", id: "vendor/gpt-4o", variant: "high" },
    })
    // Global config and the model's default variant are untouched.
    assert.equal(await fs.readFile(configPath, "utf8"), beforeConfig)
    assert.equal(host.models().get("proxy/vendor/gpt-4o").experimental?.defaultVariant, undefined)
    const proxyStatus = (await handlers.status({})).providers.find((p) => p.id === "proxy")
    assert.equal(proxyStatus.modelDetails.find((d) => d.id === "vendor/gpt-4o").preference, undefined)

    // A second chat picks a different effort independently.
    host.session.current = { providerID: "proxy", id: "vendor/gpt-4o" }
    const low = await handlers.setSessionThinking({
      sessionID: "ses_think_b",
      providerID: "proxy",
      modelID: "vendor/gpt-4o",
      enabled: true,
      effort: "low",
    })
    assert.equal(low.ok, true, low.message)
    assert.equal(host.session.current.variant, "low")
    assert.deepEqual(host.pluginStorage.get("sessionThinking/ses_think_a").models, [
      { providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "high" },
    ])
    assert.deepEqual(host.pluginStorage.get("sessionThinking/ses_think_b").models, [
      { providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "low" },
    ])

    let info = await handlers.getSessionContext({ sessionID: "ses_think_a" })
    assert.deepEqual(info.thinkingPreferences, [{ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "high" }])
    assert.deepEqual(jsonSchemaErrors(methods.getSessionContext.output, info), [])

    // Native variant changes made in OpenCode's own model picker update that chat's stored choice.
    host.session.current = { providerID: "proxy", id: "vendor/gpt-4o", variant: "max" }
    await host.session.hooks.prompt({ sessionID: "ses_think_a" })
    info = await handlers.getSessionContext({ sessionID: "ses_think_a" })
    assert.deepEqual(info.thinkingPreferences, [{ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: true, effort: "max" }])

    // A prompt that re-sends the base model without a variant restores the chat's stored choice.
    host.session.current = { providerID: "proxy", id: "vendor/gpt-4o" }
    await host.session.hooks.prompt({ sessionID: "ses_think_a" })
    assert.equal(host.session.current.variant, "max")

    // Disabling reasoning for this chat selects the off variant, still without touching config.
    host.session.current = { providerID: "proxy", id: "vendor/gpt-4o", variant: "high" }
    const off = await handlers.setSessionThinking({
      sessionID: "ses_think_a",
      providerID: "proxy",
      modelID: "vendor/gpt-4o",
      enabled: false,
    })
    assert.equal(off.ok, true, off.message)
    assert.equal(off.enabled, false)
    assert.equal("effort" in off, false)
    assert.equal(host.session.current.variant, "off")
    assert.equal(await fs.readFile(configPath, "utf8"), beforeConfig)

    // Choosing thinking for a model this chat is not using stores it for later, not applied now.
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    const other = await handlers.setSessionThinking({
      sessionID: "ses_think_a",
      providerID: "proxy",
      modelID: "vendor/gpt-4o",
      enabled: true,
      effort: "high",
    })
    assert.equal(other.ok, true, other.message)
    assert.equal(other.applied, false)
    assert.equal(host.session.current.id, "fixture-a")

    const badEffort = await handlers.setSessionThinking({
      sessionID: "ses_think_a",
      providerID: "proxy",
      modelID: "vendor/gpt-4o",
      enabled: true,
      effort: "extreme",
    })
    assert.equal(badEffort.ok, false)
    assert.deepEqual(jsonSchemaErrors(methods.setSessionThinking.output, badEffort), [])
    assert.equal(isSetSessionThinkingResult(badEffort), true)
    const missingSession = await handlers.setSessionThinking({ providerID: "proxy", modelID: "vendor/gpt-4o", enabled: false })
    assert.equal(missingSession.ok, false)
    assert.match(missingSession.message, /sessionID/)
  } finally {
    await cleanup()
  }
})
