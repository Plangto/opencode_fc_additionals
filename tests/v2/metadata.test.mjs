// Model metadata resolution: provider-aware models.dev matching, consensus fallback for
// unknown providers, endpoint limit parsing, legacy cache reuse and host-safe model keys.
import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import plugin from "../../packages/v2/dist/v2/server.js"
import { clearModelsDevCache, discoverAndEnrich, enrichManualModel } from "../../packages/v2/dist/v2/discover.js"
import { createHost, settle, startFixture, stubModelsDev, tempDir } from "./helpers.mjs"

const NATIVE = "@opencode/ai/providers/openai-compatible"
const rpc = (host) => host.rpcs.at(-1).handlers
const originalFetch = globalThis.fetch

let restore
let fixture

beforeEach(async () => {
  clearModelsDevCache()
  restore = stubModelsDev({})
  fixture = await startFixture({ models: [] })
})

afterEach(async () => {
  restore?.()
  restore = undefined
  await fixture.close()
  clearModelsDevCache()
})

function modelEntry(id, limits, options = {}) {
  return {
    id,
    name: options.name ?? id,
    release_date: "2025-01-01",
    attachment: false,
    reasoning: options.reasoning ?? true,
    ...(options.reasoning_options ? { reasoning_options: options.reasoning_options } : {}),
    temperature: false,
    tool_call: true,
    cost: { input: 1, output: 2 },
    limit: limits,
  }
}

const SHARED = "shared-model"
const CATALOG = {
  // Listed first: the old first-hit lookup picked this arbitrary entry for every provider.
  aaa: {
    id: "aaa",
    api: "https://api.aaa.example/v1",
    models: {
      [SHARED]: modelEntry(SHARED, { context: 1000, output: 100 }, { reasoning_options: [{ type: "effort", values: ["low"] }] }),
    },
  },
  bbb: {
    id: "bbb",
    api: "https://api.bbb.example/v1",
    models: {
      [SHARED]: modelEntry(SHARED, { context: 8000, output: 2000 }, { reasoning_options: [{ type: "effort", values: ["low", "high"] }] }),
    },
  },
  ccc: {
    id: "ccc",
    api: "https://api.ccc.example/v1",
    models: {
      [SHARED]: modelEntry(SHARED, { context: 8000, output: 2000 }, { reasoning_options: [{ type: "effort", values: ["low", "high"] }] }),
    },
  },
  ddd: {
    id: "ddd",
    api: "https://api.ddd.example/v1",
    models: {
      [SHARED]: modelEntry(SHARED, { context: 32000, output: 4000 }, { reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] }),
    },
  },
}

test("unknown providers get consensus limits and thinking options instead of the first catalog hit", async () => {
  restore = stubModelsDev(CATALOG)
  const result = await enrichManualModel(SHARED, { providerID: "unlisted-provider" })
  assert.equal("error" in result, false, JSON.stringify(result))
  if ("error" in result) return
  assert.equal(result.model.limit.context, 8000)
  assert.equal(result.model.limit.output, 2000)
  assert.deepEqual(result.model.reasoning_options, [{ type: "effort", values: ["low", "high"] }])
})

test("provider-specific entries win by provider ID", async () => {
  restore = stubModelsDev(CATALOG)
  const byID = await enrichManualModel(SHARED, { providerID: "ddd" })
  assert.equal("error" in byID, false)
  if (!("error" in byID)) {
    assert.equal(byID.model.limit.context, 32000)
    assert.equal(byID.model.limit.output, 4000)
    assert.deepEqual(byID.model.reasoning_options, [{ type: "effort", values: ["low", "high", "max"] }])
  }
})

test("an endpoint that reuses a catalog provider host inherits that provider's metadata", async () => {
  const url = new URL(fixture.baseURL)
  restore = stubModelsDev({
    known: {
      id: "known",
      api: `http://${url.hostname}:${url.port}/v1`,
      models: {
        [SHARED]: modelEntry(SHARED, { context: 64000, output: 8000 }, { reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "max"] }] }),
      },
    },
    other: {
      id: "other",
      api: "https://elsewhere.example/v1",
      models: { [SHARED]: modelEntry(SHARED, { context: 2000, output: 100 }) },
    },
  })
  fixture.state.models = [SHARED]
  const discovered = await discoverAndEnrich(fixture.baseURL, { providerID: "my-alias" })
  assert.equal(discovered[SHARED].limit.context, 64000)
  assert.equal(discovered[SHARED].limit.output, 8000)
  assert.deepEqual(discovered[SHARED].reasoning_options, [{ type: "toggle" }, { type: "effort", values: ["low", "max"] }])
})

test("model names prefer endpoint name and display_name, then raw ID over catalog metadata", async () => {
  fixture.state.models = [
    { id: "named", name: "Endpoint Name" },
    { id: "displayed", display_name: "Endpoint Display" },
    { id: SHARED },
  ]
  restore = stubModelsDev(CATALOG)
  const discovered = await discoverAndEnrich(fixture.baseURL)
  assert.equal(discovered.named.name, "Endpoint Name")
  assert.equal(discovered.displayed.name, "Endpoint Display")
  assert.equal(discovered[SHARED].name, SHARED)
})

test("endpoint limit, pricing and reasoning fields are read when the model is unknown to models.dev", async () => {
  fixture.state.models = [
    {
      id: "endpoint-only",
      context_length: 500000,
      max_output_tokens: 32000,
      pricing: { prompt: 0.5, completion: 1.5 },
      supported_parameters: ["tools", "reasoning", "temperature"],
    },
    {
      id: "top-provider",
      top_provider: { context_length: 200000, max_completion_tokens: 16000 },
      capabilities: { reasoning: true },
    },
  ]
  const discovered = await discoverAndEnrich(fixture.baseURL)
  assert.equal(discovered["endpoint-only"].limit.context, 500000)
  assert.equal(discovered["endpoint-only"].limit.output, 32000)
  assert.deepEqual(discovered["endpoint-only"].cost, { input: 0.5, output: 1.5 })
  assert.equal(discovered["endpoint-only"].reasoning, true)
  assert.equal(discovered["endpoint-only"].tool_call, true)
  assert.equal(discovered["endpoint-only"].temperature, true)
  assert.equal(discovered["top-provider"].limit.context, 200000)
  assert.equal(discovered["top-provider"].limit.output, 16000)
  assert.equal(discovered["top-provider"].reasoning, true)
})

test("a stale legacy cache is reused immediately while models.dev is unreachable", async () => {
  const cacheRoot = process.env.XDG_CACHE_HOME
  const legacy = path.join(cacheRoot, "opencode-dynamic-providers-v2", "models-dev.json")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(
    legacy,
    JSON.stringify({
      timestamp: 1, // stale: triggers a background refresh that never completes in this test
      data: {
        legacy: {
          id: "legacy",
          models: {
            "legacy-model": modelEntry("legacy-model", { context: 777000, output: 7700 }, { reasoning_options: [{ type: "effort", values: ["low", "max"] }] }),
          },
        },
      },
    }),
  )
  restore = () => {
    globalThis.fetch = originalFetch
  }
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url === "https://models.dev/api.json") return new Promise(() => {})
    return originalFetch(input, init)
  }
  const result = await enrichManualModel("legacy-model")
  assert.equal("error" in result, false)
  if (!("error" in result)) {
    assert.equal(result.model.limit.context, 777000)
    assert.equal(result.model.limit.output, 7700)
    assert.deepEqual(result.model.reasoning_options, [{ type: "effort", values: ["low", "max"] }])
  }
})

test("slash-containing upstream IDs are injected as-is with the real modelID", async () => {
  fixture.state.models = ["vendor/model-a", "vendor/model-b"]
  restore = stubModelsDev({
    wave: {
      id: "wave",
      models: {
        "vendor/model-a": modelEntry("vendor/model-a", { context: 100000, output: 10000 }),
      },
    },
  })
  const directory = await tempDir()
  const layered = { wave: { name: "wave", package: NATIVE, settings: { baseURL: fixture.baseURL } } }
  const host = createHost({ directory, configProviders: layered })
  const cleanup = await plugin.setup(host)
  try {
    await settle()
    await rpc(host).status({})
    const record = host.records().get("wave")
    assert.ok(record, "provider record exists")
    assert.deepEqual([...record.models.keys()].sort(), ["vendor/model-a", "vendor/model-b"])
    const injected = record.models.get("vendor/model-a")
    assert.equal(injected.modelID, "vendor/model-a")
    assert.equal(injected.limit.context, 100000)
    assert.equal(injected.limit.output, 10000)
    // models.dev release_date (2025-01-01) must not reach time.released or Desktop will
    // hide/collapse this discovered model in its picker.
    assert.equal(injected.time.released, 0)
  } finally {
    await cleanup()
  }
})
