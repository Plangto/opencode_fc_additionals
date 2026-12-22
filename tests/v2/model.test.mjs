import { test } from "node:test"
import assert from "node:assert/strict"
import { clearModelsDevCache, discoverAndEnrich, enrichManualModel } from "../../packages/v2/dist/v2/discover.js"
import { applyNativeModel, applyThinkingPreference, thinkingSupportOf, toNativeModel, toNativeModels } from "../../packages/v2/dist/v2/model.js"
import { Model, Schema, startFixture, stubModelsDev } from "./helpers.mjs"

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

test("model type defaults to chat and preserves known types on the native model and host draft", () => {
  const chatNative = toNativeModel("m", { name: "m", limit: { context: 1000, output: 100 } })
  assert.equal(chatNative.type, "chat")
  const chatDraft = Model.Info.default("proxy", "m")
  applyNativeModel(chatDraft, chatNative)
  assert.equal(chatDraft.type, "chat")
  assert.equal(Schema.decodeUnknownSync(Model.Info)(chatDraft).name, "m")

  // Decision models are classifier models routed by OpenCode for decision requests;
  // their type must survive the native draft so OpenCode keeps them out of chat pickers.
  const decisionNative = toNativeModel("classifier", { name: "Classifier", type: "decision", limit: { context: 1000, output: 100 } })
  assert.equal(decisionNative.type, "decision")
  const decisionDraft = Model.Info.default("proxy", "classifier")
  applyNativeModel(decisionDraft, decisionNative)
  assert.equal(decisionDraft.type, "decision")
  assert.equal(Schema.decodeUnknownSync(Model.Info)(decisionDraft).name, "Classifier")

  const unknownNative = toNativeModel("weird", { name: "Weird", type: "custom", limit: { context: 1000, output: 100 } })
  assert.equal(unknownNative.type, "chat", "unknown custom kinds fall back to chat")
})

test("known metadata maps limits, costs with cache, modalities and status", () => {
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
  assert.equal(model.time.released, 0, "models.dev release dates must not hide models in the Desktop picker")
  assert.equal(model.status, "beta")
  // V1-only fields are not forced into the V2 schema.
  for (const key of ["reasoning", "temperature", "attachment", "tool_call", "release_date", "modalities"]) {
    assert.equal(key in model, false, `${key} must not be present`)
  }
})

test("release dates never set time.released so Desktop keeps old and same-family models visible (model-picker regression)", () => {
  // OpenCode Desktop hides models released more than six months ago and collapses
  // same-family buckets to the newest model when time.released is non-zero.
  const oldNative = toNativeModel("openai/gpt-4o", {
    name: "GPT-4o",
    family: "gpt",
    release_date: "2024-05-13",
    limit: { context: 128000, output: 16384 },
  })
  assert.equal(oldNative.released, 0)
  const old = apply("openai/gpt-4o", {
    name: "GPT-4o",
    family: "gpt",
    release_date: "2024-05-13",
    limit: { context: 128000, output: 16384 },
  })
  assert.equal(old.time.released, 0)

  const newer = apply("openai/gpt-6", {
    name: "GPT-6",
    family: "gpt",
    release_date: "2026-12-01",
    limit: { context: 128000, output: 16384 },
  })
  assert.equal(newer.time.released, 0)

  // Cached inventories from older versions may still carry a non-zero released value;
  // applying them must reset time.released to 0 so they are not hidden/collapsed.
  const staleNative = { ...oldNative, released: Date.parse("2024-05-13") }
  const staleDraft = Model.Info.default("proxy", "openai/gpt-4o")
  staleDraft.time = { released: Date.parse("2024-05-13") }
  applyNativeModel(staleDraft, staleNative)
  assert.equal(staleDraft.time.released, 0)
  assert.equal(Schema.decodeUnknownSync(Model.Info)(staleDraft).time.released, 0)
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
          family: "manual-family",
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
      assert.equal("release_date" in result.model, false, "manual models must not persist a release date")
      assert.equal("family" in result.model, true, "family is still kept for timeout behavior")
    }
  } finally {
    restore()
    clearModelsDevCache()
  }
})

test("discovery and manual enrichment honor known model types and ignore unknown ones", async () => {
  const restore = stubModelsDev({
    openai: {
      models: {
        "meta-decision": {
          id: "meta-decision",
          name: "Meta Decision",
          type: "decision",
          release_date: "2024-01-01",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: false,
          cost: { input: 0, output: 0 },
          limit: { context: 8000, output: 1000 },
        },
        "meta-embedding": {
          id: "meta-embedding",
          name: "Meta Embedding",
          type: "embedding",
          release_date: "2024-01-01",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: false,
          cost: { input: 0, output: 0 },
          limit: { context: 8000, output: 1000 },
        },
        "meta-invalid": {
          id: "meta-invalid",
          name: "Meta Invalid",
          type: "not-a-type",
          release_date: "2024-01-01",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: false,
          cost: { input: 0, output: 0 },
          limit: { context: 8000, output: 1000 },
        },
      },
    },
  })
  const fixture = await startFixture({
    models: [
      { id: "remote-decision", type: "decision" },
      { id: "remote-weird", type: "not-a-type" },
      { id: "remote-embedding", type: "embedding" },
      { id: "meta-decision" },
      { id: "meta-embedding" },
      { id: "meta-invalid" },
    ],
  })
  try {
    const discovered = await discoverAndEnrich(fixture.baseURL)
    assert.equal(discovered["remote-decision"].type, "decision")
    assert.equal(discovered["remote-embedding"].type, "embedding")
    assert.equal(discovered["remote-weird"].type, undefined)
    assert.equal(discovered["meta-decision"].type, "decision")
    assert.equal(discovered["meta-embedding"].type, "embedding")
    assert.equal(discovered["meta-invalid"].type, undefined)

    const manual = await enrichManualModel("meta-embedding")
    assert.equal("error" in manual, false)
    if (!("error" in manual)) assert.equal(manual.model.type, "embedding")
    const invalidManual = await enrichManualModel("meta-invalid")
    assert.equal("error" in invalidManual, false)
    if (!("error" in invalidManual)) assert.equal(invalidManual.model.type, undefined)
  } finally {
    restore()
    await fixture.close()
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
    { id: "off", settings: { reasoningEffort: "none" } },
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ])

  const anthropicNative = toNativeModel("reasoner", enriched, "anthropic")
  assert.ok(anthropicNative)
  assert.equal(anthropicNative.reasoning, true)
  assert.deepEqual(anthropicNative.thinking, { toggle: true, efforts: ["low", "high", "max"] })
  assert.deepEqual(anthropicNative.variants, [
    { id: "off", settings: { thinking: { type: "disabled" } } },
    { id: "low", settings: { effort: "low" } },
    { id: "high", settings: { effort: "high" } },
    { id: "max", settings: { effort: "max" } },
  ])

  const effortOnly = toNativeModel(
    "effort-only",
    { name: "Effort only", reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high"] }] },
  )
  assert.deepEqual(effortOnly.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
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

test("applyThinkingPreference sets experimental.defaultVariant and leaves provider settings alone", () => {
  const variants = [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
  ]
  const draft = Model.Info.default("proxy", "reasoner")
  draft.variants = variants
  draft.settings = { temperature: 1 }
  draft.experimental = { defaultVariant: "low", speed: { base: "base", id: "fast", faster: true } }
  applyThinkingPreference(draft, { enabled: true, effort: "high" })
  assert.equal(draft.experimental.defaultVariant, "high")
  assert.deepEqual(draft.experimental.speed, { base: "base", id: "fast", faster: true })
  assert.deepEqual(draft.settings, { temperature: 1 })

  // A preference that does not name an existing variant clears only defaultVariant.
  applyThinkingPreference(draft, { enabled: true, effort: "extreme" })
  assert.equal("defaultVariant" in draft.experimental, false)
  assert.deepEqual(draft.experimental.speed, { base: "base", id: "fast", faster: true })
  assert.deepEqual(draft.settings, { temperature: 1 })
  applyThinkingPreference(draft, { enabled: false })
  assert.deepEqual(draft.experimental, { speed: { base: "base", id: "fast", faster: true } })
  assert.deepEqual(draft.settings, { temperature: 1 })

  const toggleDraft = Model.Info.default("proxy", "toggle")
  toggleDraft.variants = [{ id: "off", settings: { reasoningEffort: "none" } }, { id: "on" }]
  applyThinkingPreference(toggleDraft, { enabled: false })
  assert.equal(toggleDraft.experimental.defaultVariant, "off")
  assert.equal(toggleDraft.settings, undefined)
  applyThinkingPreference(toggleDraft, { enabled: true })
  assert.equal(toggleDraft.experimental.defaultVariant, "on")

  const noneDraft = Model.Info.default("proxy", "none")
  noneDraft.variants = [
    { id: "none", settings: { reasoningEffort: "none" } },
    { id: "low", settings: { reasoningEffort: "low" } },
  ]
  applyThinkingPreference(noneDraft, { enabled: false })
  assert.equal(noneDraft.experimental.defaultVariant, "none")
  applyThinkingPreference(noneDraft, { enabled: true, effort: "low" })
  assert.equal(noneDraft.experimental.defaultVariant, "low")
  applyThinkingPreference(noneDraft, { enabled: true, effort: "extreme" })
  assert.equal(noneDraft.experimental, undefined)
})

test("applyNativeModel applies a saved default thinking variant while converting discovered fields", () => {
  const enriched = {
    name: "Reasoner",
    reasoning: true,
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }],
    tool_call: true,
    limit: { context: 64000, output: 8000 },
  }
  const draft = Model.Info.default("proxy", "reasoner")
  draft.settings = { baseURL: "https://example.test/v1" }
  applyNativeModel(draft, toNativeModel("reasoner", enriched), { preference: { enabled: true, effort: "high" } })
  const decoded = Schema.decodeUnknownSync(Model.Info)(draft)
  assert.equal(decoded.capabilities.tools, true)
  assert.equal(decoded.limit.context, 64000)
  assert.equal(decoded.variants.length, 3)
  assert.equal(draft.experimental.defaultVariant, "high")
  assert.deepEqual(draft.settings, { baseURL: "https://example.test/v1" })

  const anthropicDraft = Model.Info.default("proxy", "reasoner")
  applyNativeModel(anthropicDraft, toNativeModel("reasoner", enriched, "anthropic"), {
    preference: { enabled: true, effort: "low" },
  })
  const decodedAnthropic = Schema.decodeUnknownSync(Model.Info)(anthropicDraft)
  assert.equal(anthropicDraft.experimental.defaultVariant, "low")
  assert.equal(anthropicDraft.settings, undefined)
  assert.deepEqual(decodedAnthropic.variants, [
    { id: "off", settings: { thinking: { type: "disabled" } } },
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
