import { test } from "node:test"
import assert from "node:assert/strict"
import { clearModelsDevCache, enrichManualModel } from "../../packages/v2/dist/v2/discover.js"
import { applyNativeModel, applyThinkingPreference, thinkingSupportOf, toNativeModel, toNativeModels } from "../../packages/v2/dist/v2/model.js"
import { Model, Schema, stubModelsDev } from "./helpers.mjs"

function apply(id, enriched, providerID = "proxy") {
  const native = toNativeModel(id, enriched)
  assert.ok(native, `expected ${id} to convert`)
  const draft = Model.Info.default(providerID, id)
  applyNativeModel(draft, native)
  return Schema.decodeUnknownSync(Model.Info)(draft)
}

test("unknown models default to tools=false and text-only, overriding V2 native defaults", () => {
  const model = apply("mystery-model", { name: "mystery-model", limit: { context: 128000, output: 4096 } })
  assert.equal(model.capabilities.tools, false)
  assert.deepEqual(model.capabilities.input, ["text"])
  assert.deepEqual(model.capabilities.output, ["text"])
  assert.deepEqual(model.cost, [])
  assert.equal(model.time.released, 0)
  assert.equal(model.status, "active")
  assert.equal(model.enabled, true)
  assert.deepEqual(model.limit, { context: 128000, output: 4096 })
})

test("known metadata maps limits, costs with cache, release time, modalities and status", () => {
  const model = apply("openai/gpt-4o", {
    name: "GPT-4o",
    family: "gpt",
    release_date: "2024-05-13",
    status: "beta",
    tool_call: true,
    reasoning: true,
    temperature: true,
    attachment: true,
    cost: { input: 2.5, output: 10, cache_read: 1.25 },
    limit: { context: 128000, input: 120000, output: 16384 },
    modalities: { input: ["text", "image"], output: ["text"] },
  })
  assert.equal(model.name, "GPT-4o")
  assert.equal(model.family, "gpt")
  assert.equal(model.modelID, "openai/gpt-4o")
  assert.equal(model.capabilities.tools, true)
  assert.deepEqual(model.capabilities.input, ["text", "image"])
  assert.deepEqual(model.limit, { context: 128000, input: 120000, output: 16384 })
  assert.deepEqual(model.cost, [{ input: 2.5, output: 10, cache: { read: 1.25, write: 0 } }])
  assert.equal(model.time.released, Date.parse("2024-05-13"))
  assert.equal(model.status, "beta")
  // V1-only fields are not forced into the V2 schema.
  for (const key of ["reasoning", "temperature", "attachment", "tool_call", "release_date", "modalities"]) {
    assert.equal(key in model, false, `${key} must not be present`)
  }
})

test("full slash-containing model IDs survive and parse as V2 model references", () => {
  const model = apply("meta-llama/llama-3.1-8b-instruct", { name: "x", limit: { context: 1, output: 1 } })
  assert.equal(model.id, "meta-llama/llama-3.1-8b-instruct")
  const ref = Model.Ref.parse(`proxy/${model.id}`)
  assert.equal(ref.providerID, "proxy")
  assert.equal(ref.id, "meta-llama/llama-3.1-8b-instruct")
})

test("missing or invalid metadata falls back to safe values", () => {
  const model = apply("broken", {
    name: "",
    release_date: "not a date",
    status: "retired",
    cost: { input: Number.NaN, output: 1 },
    limit: { context: -5, output: 0.5 },
    modalities: { input: [], output: [42] },
  })
  assert.equal(model.name, "broken")
  assert.equal(model.time.released, 0)
  assert.equal(model.status, "active")
  assert.deepEqual(model.cost, [])
  assert.deepEqual(model.limit, { context: 128000, output: 4096 })
  assert.deepEqual(model.capabilities.input, ["text"])
  assert.deepEqual(model.capabilities.output, ["text"])
})

test("invalid IDs are skipped instead of producing broken references", () => {
  assert.equal(toNativeModel("", { name: "x", limit: { context: 1, output: 1 } }), undefined)
  assert.equal(toNativeModel("a#variant", { name: "x", limit: { context: 1, output: 1 } }), undefined)
  assert.equal(toNativeModel(" padded", { name: "x", limit: { context: 1, output: 1 } }), undefined)
  const list = toNativeModels({
    good: { name: "good", limit: { context: 1, output: 1 } },
    "bad#x": { name: "bad", limit: { context: 1, output: 1 } },
  })
  assert.deepEqual(list.map((m) => m.id), ["good"])
})

test("a deprecated status from models.dev is mapped to active so the model stays listed (deepseek-v4.1-flash regression)", () => {
  // OpenCode hides `status: "deprecated"` models from every listing; models.dev marks
  // still-served IDs (e.g. deepseek-v4.1-flash on RodasRouter) as deprecated.
  const model = apply("deepseek-v4.1-flash", {
    name: "DeepSeek V4.1 Flash",
    status: "deprecated",
    tool_call: true,
    limit: { context: 128000, output: 8192 },
  })
  assert.equal(model.status, "active")
  assert.equal(model.enabled, true)
})

test("enrichManualModel persists reasoning_options metadata cleaned of invalid entries", async () => {
  const restore = stubModelsDev({
    openai: {
      models: {
        "manual-reasoner": {
          id: "manual-reasoner",
          name: "Manual Reasoner",
          release_date: "2024-01-01",
          attachment: false,
          reasoning: true,
          reasoning_options: [
            { type: "toggle" },
            { type: "effort", values: [" low ", "high", "high", 42, ""] },
            { type: "unknown", values: ["x"] },
          ],
          temperature: false,
          tool_call: true,
          cost: { input: 1, output: 2 },
          limit: { context: 8000, output: 1000 },
        },
      },
    },
  })
  try {
    const result = await enrichManualModel("manual-reasoner")
    assert.equal("error" in result, false)
    if (!("error" in result)) {
      assert.deepEqual(result.model.reasoning_options, [
        { type: "toggle" },
        { type: "effort", values: ["low", "high"] },
      ])
    }
  } finally {
    restore()
    clearModelsDevCache()
  }
})

test("thinkingSupportOf exposes toggle and effort levels and ignores empty/malformed options", () => {
  assert.equal(thinkingSupportOf({ name: "plain" }), undefined)
  assert.equal(thinkingSupportOf({ name: "empty", reasoning_options: [] }), undefined)
  assert.deepEqual(
    thinkingSupportOf({
      name: "both",
      reasoning_options: [
        { type: "toggle" },
        { type: "effort", values: ["low", "high", "high", "", "  "] },
      ],
    }),
    { toggle: true, efforts: ["low", "high"] },
  )
  assert.deepEqual(
    thinkingSupportOf({ name: "toggle", reasoning_options: [{ type: "toggle" }, { type: "effort", values: [] }] }),
    { toggle: true, efforts: [] },
  )
})

test("effort reasoning_options produce selectable variants with the right wire setting per API style", () => {
  const enriched = {
    name: "Reasoner",
    reasoning: true,
    reasoning_options: [
      { type: "toggle" },
      { type: "effort", values: ["low", "high", "max"] },
    ],
  }
  const openai = apply("reasoner", enriched)
  assert.deepEqual(openai.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ])

  const anthropicNative = toNativeModel("reasoner", enriched, "anthropic")
  assert.ok(anthropicNative)
  assert.equal(anthropicNative.reasoning, true)
  assert.deepEqual(anthropicNative.thinking, { toggle: true, efforts: ["low", "high", "max"] })
  assert.deepEqual(anthropicNative.variants, [
    { id: "low", settings: { effort: "low" } },
    { id: "high", settings: { effort: "high" } },
    { id: "max", settings: { effort: "max" } },
  ])
})

test("toggle-only reasoning_options produce off/on variants per API style", () => {
  const enriched = { name: "Toggle", reasoning: true, reasoning_options: [{ type: "toggle" }] }
  const openai = apply("toggle-openai", enriched)
  assert.deepEqual(openai.variants, [{ id: "off", settings: { reasoningEffort: "none" } }, { id: "on" }])
  const anthropic = toNativeModel("toggle-anthropic", enriched, "anthropic")
  assert.deepEqual(anthropic.variants, [
    { id: "off", settings: { thinking: { type: "disabled" } } },
    { id: "on", settings: { thinking: { type: "adaptive" } } },
  ])
})

test("applyThinkingPreference writes provider settings per API style and keeps unrelated settings", () => {
  for (const [style, enabled, effort, expected] of [
    ["openai", true, "high", { reasoningEffort: "high" }],
    ["openai", true, undefined, undefined],
    ["openai", false, undefined, { reasoningEffort: "none" }],
    ["anthropic", true, "max", { effort: "max" }],
    ["anthropic", true, undefined, { thinking: { type: "adaptive" } }],
    ["anthropic", false, undefined, { thinking: { type: "disabled" } }],
  ]) {
    const draft = Model.Info.default("proxy", "reasoner")
    draft.settings = { temperature: 1 }
    applyThinkingPreference(draft, { enabled, ...(effort ? { effort } : {}) }, style)
    if (expected === undefined) {
      assert.deepEqual(draft.settings, { temperature: 1 }, `${style} keeps settings unchanged`)
      continue
    }
    const decoded = Schema.decodeUnknownSync(Model.Info)(draft)
    for (const [key, value] of Object.entries(expected)) {
      if (key === "reasoningEffort") assert.equal(decoded.settings.reasoningEffort, value, `${style} ${enabled}`)
      else assert.deepEqual(decoded.settings[key], value, `${style} ${enabled}`)
    }
    assert.equal(decoded.settings.temperature, 1, `${style} preserves unrelated settings`)
  }
})

test("applyNativeModel applies a saved thinking preference while converting discovered fields", () => {
  const enriched = {
    name: "Reasoner",
    reasoning: true,
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }],
    tool_call: true,
    limit: { context: 64000, output: 8000 },
  }
  const draft = Model.Info.default("proxy", "reasoner")
  applyNativeModel(draft, toNativeModel("reasoner", enriched), { preference: { enabled: true, effort: "high" }, style: "openai" })
  const decoded = Schema.decodeUnknownSync(Model.Info)(draft)
  assert.equal(decoded.capabilities.tools, true)
  assert.equal(decoded.limit.context, 64000)
  assert.equal(decoded.variants.length, 2)
  assert.equal(decoded.settings.reasoningEffort, "high")

  const anthropicDraft = Model.Info.default("proxy", "reasoner")
  applyNativeModel(anthropicDraft, toNativeModel("reasoner", enriched, "anthropic"), {
    preference: { enabled: true, effort: "low" },
    style: "anthropic",
  })
  const decodedAnthropic = Schema.decodeUnknownSync(Model.Info)(anthropicDraft)
  assert.equal(decodedAnthropic.settings.effort, "low")
  assert.deepEqual(decodedAnthropic.variants, [
    { id: "low", settings: { effort: "low" } },
    { id: "high", settings: { effort: "high" } },
  ])
})

test("enrichManualModel does not persist a deprecated status", async () => {
  const restore = stubModelsDev({
    openai: {
      models: {
        "legacy-model": {
          id: "legacy-model",
          name: "Legacy Model",
          release_date: "2024-01-01",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          cost: { input: 1, output: 2 },
          limit: { context: 8000, output: 1000 },
          status: "deprecated",
        },
      },
    },
  })
  try {
    const result = await enrichManualModel("legacy-model")
    assert.equal("error" in result, false)
    if (!("error" in result)) {
      assert.equal(result.model.status, undefined, "no deprecated status reaches the persisted config model")
    }
  } finally {
    restore()
    clearModelsDevCache()
  }
})
