import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import plugin, { id as pluginID, parseAddModelInput } from "../../packages/v2/dist/v2/server.js"
import { DynamicProvidersRpc, MODEL_TYPES, RPC_ID, isAddModelResult, isAddProviderResult, isManageResult, isModelDetail, isRefreshResult, isSetAutoRefreshResult, isSetModelLimitResult, isSetModelThinkingResult, isSetSessionThinkingResult, isStatusResult } from "../../packages/v2/dist/v2/rpc.js"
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

test("removeModel deletes custom config models and hides discovered models until an explicit refresh", async () => {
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
    const handlers = rpc(host)
    const methods = DynamicProvidersRpc.methods
    const added = await handlers.addModel({ providerID: "proxy", modelIDs: ["custom-1", "custom-2"] })
    assert.equal(added.ok, true, added.message)
    await host.configReload()
    const limited = await handlers.setModelLimit({ providerID: "proxy", modelID: "custom-1", input: 200000 })
    assert.equal(limited.ok, true, limited.message)
    const siblingLimited = await handlers.setModelLimit({ providerID: "proxy", modelID: "custom-2", output: 8192 })
    assert.equal(siblingLimited.ok, true, siblingLimited.message)
    await host.configReload()

    let status = await handlers.status({})
    let proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual([...proxy.modelIDs].sort(), ["custom-1", "custom-2", "fixture-a"])
    assert.equal(proxy.modelDetails.find((d) => d.id === "custom-1").source, "custom")
    assert.equal(proxy.modelDetails.find((d) => d.id === "custom-1").inputLimit, 200000)
    assert.equal(proxy.modelDetails.find((d) => d.id === "fixture-a").source, "discovered")
    const beforeRemove = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(beforeRemove.plugins[0].options.providers.proxy.models["custom-1"].limit, { input: 200000 })

    const removed = await handlers.removeModel({ providerID: "proxy", modelID: "custom-1" })
    assert.equal(removed.ok, true, removed.message)
    assert.equal(removed.providerID, "proxy")
    assert.match(removed.message, /custom-1/)
    assert.match(removed.message, /proxy/)
    assert.deepEqual(jsonSchemaErrors(methods.removeModel.output, removed), [])
    assert.equal(isManageResult(removed), true)

    const config = JSON.parse(await fs.readFile(configPath, "utf8"))
    assert.deepEqual(Object.keys(config.providers.proxy.models).sort(), ["custom-2"])
    assert.equal(config.plugins[0].options.providers.proxy.models["custom-1"], undefined)
    assert.deepEqual(config.plugins[0].options.providers.proxy.models["custom-2"], { limit: { output: 8192 } }, "sibling model options stay")

    // The host no longer knows the model; status immediately drops it even before configReload.
    status = await handlers.status({})
    proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual([...proxy.modelIDs].sort(), ["custom-2", "fixture-a"])
    assert.equal(proxy.modelDetails.some((d) => d.id === "custom-1"), false)
    assert.equal(proxy.modelDetails.find((d) => d.id === "custom-2").source, "custom")
    await host.configReload()
    assert.equal(host.records().get("proxy").models.has("custom-1"), false)
    assert.equal(host.models().get("proxy/custom-1"), undefined)
    assert.equal(host.models().get("proxy/custom-2").limit.input, 128000)
    status = await handlers.status({})
    proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual([...proxy.modelIDs].sort(), ["custom-2", "fixture-a"])

    // A later refresh must not resurrect the deleted config model.
    fixture.state.models = ["fixture-b"]
    const refreshed = await handlers.refresh({})
    assert.equal(refreshed.failures, 0, refreshed.errors.join("\n"))
    assert.deepEqual([...models(host, "proxy")].sort(), ["custom-2", "fixture-b"])

    // Discovered models are hidden without rewriting config, disappear from the host and return
    // only when an explicit refresh rediscovers them.
    const configBeforeDiscovered = await fs.readFile(configPath, "utf8")
    const hidden = await handlers.removeModel({ providerID: "proxy", modelID: "fixture-b" })
    assert.equal(hidden.ok, true, hidden.message)
    assert.equal(hidden.providerID, "proxy")
    assert.match(hidden.message, /fixture-b/)
    assert.match(hidden.message, /refresh/i)
    assert.deepEqual(jsonSchemaErrors(methods.removeModel.output, hidden), [])
    assert.equal(isManageResult(hidden), true)
    assert.equal(await fs.readFile(configPath, "utf8"), configBeforeDiscovered, "discovered delete leaves config untouched")
    assert.deepEqual([...models(host, "proxy")].sort(), ["custom-2"], "hidden discovered model leaves the host list")
    status = await handlers.status({})
    proxy = status.providers.find((p) => p.id === "proxy")
    assert.deepEqual([...proxy.modelIDs].sort(), ["custom-2"])
    assert.equal(proxy.modelDetails.some((d) => d.id === "fixture-b"), false)

    const restored = await handlers.refresh({ providerID: "proxy" })
    assert.equal(restored.failures, 0, restored.errors.join("\n"))
    assert.deepEqual([...models(host, "proxy")].sort(), ["custom-2", "fixture-b"], "explicit refresh rediscovers the hidden model")

    // Unknown IDs and invalid inputs are rejected without rewriting config.
    const beforeInvalid = await fs.readFile(configPath, "utf8")
    const unknown = await handlers.removeModel({ providerID: "proxy", modelID: "missing" })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.code, "invalid")
    assert.match(unknown.message, /fixture-b|missing|not /i)
    assert.deepEqual(jsonSchemaErrors(methods.removeModel.output, unknown), [])
    assert.equal(isManageResult(unknown), true)
    const missingProvider = await handlers.removeModel({ providerID: "absent", modelID: "custom-2" })
    assert.equal(missingProvider.ok, false)
    assert.equal(missingProvider.code, "invalid")
    const badProvider = await handlers.removeModel({ providerID: "bad id!", modelID: "custom-2" })
    assert.equal(badProvider.ok, false)
    assert.equal(badProvider.code, "invalid")
    const emptyModel = await handlers.removeModel({ providerID: "proxy", modelID: "   " })
    assert.equal(emptyModel.ok, false)
    assert.equal(emptyModel.code, "invalid")
    const badModel = await handlers.removeModel({ providerID: "proxy", modelID: "a#b" })
    assert.equal(badModel.ok, false)
    assert.equal(badModel.code, "invalid")
    assert.equal(await fs.readFile(configPath, "utf8"), beforeInvalid, "invalid removals leave config untouched")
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

test("subagents auto-compact applies only to the setting session's subagents, persists per session, and turning it off cancels queued compaction", async () => {
  const { host, cleanup } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  try {
    const handlers = rpc(host)
    const methods = DynamicProvidersRpc.methods
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    host.session.parentIDs = { ses_sub: "ses_parent", ses_other_sub: "ses_other" }
    const set = await handlers.setSessionAutoCompact({ sessionID: "ses_parent", tokens: 0, subagentTokens: 50000, subagentQueue: true })
    assert.equal(set.ok, true, set.message)
    assert.equal("autoCompactAt" in set, false)
    assert.equal(set.subagentAutoCompactAt, 50000)
    assert.equal(set.subagentAutoCompactQueue, true)
    assert.deepEqual(jsonSchemaErrors(methods.setSessionAutoCompact.output, set), [])
    assert.deepEqual(host.pluginStorage.get("subagentAutoCompact/ses_parent"), { tokens: 50000, queue: true })
    let info = await handlers.getSessionContext({ sessionID: "ses_parent" })
    assert.equal(info.subagentAutoCompactAt, 50000)
    assert.equal(info.subagentAutoCompactQueue, true)
    assert.deepEqual(jsonSchemaErrors(methods.getSessionContext.output, info), [])
    const otherInfo = await handlers.getSessionContext({ sessionID: "ses_other" })
    assert.equal(otherInfo.subagentAutoCompactAt, undefined)
    assert.equal(otherInfo.subagentAutoCompactQueue, undefined)

    // A main session has no per-session setting and is not compacted by the subagent setting.
    host.emit({ type: "session.step.ended", data: { sessionID: "ses_plain", tokens: { input: 60000 } } })
    await settle()
    assert.equal(host.session.compactCalls.length, 0)

    // A subagent of ses_parent uses the setting; another session's subagent does not.
    host.emit({ type: "session.step.ended", data: { sessionID: "ses_other_sub", tokens: { input: 60000 } } })
    await settle()
    assert.equal(host.session.compactCalls.length, 0)
    host.emit({ type: "session.step.ended", data: { sessionID: "ses_sub", tokens: { input: 60000 } } })
    await until(() => host.session.compactCalls.length === 1, 2000, "subagent compaction")
    assert.deepEqual(host.session.compactCalls[0], { sessionID: "ses_sub", delivery: "queue" })

    // Turning subagents off removes the stored setting and cancels a still-queued compaction.
    const off = await handlers.setSessionAutoCompact({ sessionID: "ses_parent", tokens: 0, subagentTokens: 0 })
    assert.equal(off.ok, true, off.message)
    assert.equal("subagentAutoCompactAt" in off, false)
    assert.deepEqual(host.session.inboxCancelCalls, [{ sessionID: "ses_sub", inboxID: "inbox_compact_1" }])
    assert.equal(host.pluginStorage.has("subagentAutoCompact/ses_parent"), false)
    info = await handlers.getSessionContext({ sessionID: "ses_parent" })
    assert.equal(info.subagentAutoCompactAt, undefined)
    assert.equal(info.subagentAutoCompactQueue, undefined)

    assert.equal((await handlers.setSessionAutoCompact({ sessionID: "ses_parent", tokens: 0, subagentTokens: 500 })).ok, false)
    assert.equal((await handlers.setSessionAutoCompact({ sessionID: "ses_parent", tokens: 0, subagentTokens: 50000, subagentQueue: "yes" })).ok, false)
  } finally {
    await cleanup()
  }
})

test("per-session subagent auto-compact settings load from plugin storage on startup", async () => {
  const { host, cleanup } = await boot({ configProviders: { proxy: { settings: { baseURL: fixture.baseURL } } } })
  try {
    host.session.current = { providerID: "proxy", id: "fixture-a" }
    host.pluginStorage.set("subagentAutoCompact/ses_parent", { tokens: 40000, queue: true })
    const fresh = await plugin.setup(host)
    await settle()
    const info = await host.rpcs.at(-1).handlers.getSessionContext({ sessionID: "ses_parent" })
    assert.equal(info.subagentAutoCompactAt, 40000)
    assert.equal(info.subagentAutoCompactQueue, true)
    const other = await host.rpcs.at(-1).handlers.getSessionContext({ sessionID: "ses_other" })
    assert.equal(other.subagentAutoCompactAt, undefined)
    await fresh()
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

