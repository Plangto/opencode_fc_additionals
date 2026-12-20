import type { Model } from "@opencode/plugin"
import type { DeepMutable } from "@opencode/plugin/promise/types"
import type { ApiStyle, EnrichedModel } from "./discover.js"
import { isModelType, type ModelType } from "./rpc.js"

type MutableModel = DeepMutable<Model.Info>

const DEFAULT_CONTEXT = 128_000
const DEFAULT_OUTPUT = 4096

/** Configurable thinking support advertised by models.dev for a model. */
export interface ThinkingSupport {
  /** Whether thinking can be toggled off entirely (models.dev `{ type: "toggle" }`). */
  readonly toggle: boolean
  /** Selectable reasoning efforts (models.dev `{ type: "effort", values: [...] }`). */
  readonly efforts: readonly string[]
}

/** Per-provider/model thinking choice persisted in this plugin's options. */
export interface ThinkingPreference {
  readonly enabled: boolean
  readonly effort?: string
}

export interface NativeVariant {
  readonly id: string
  readonly settings?: Readonly<Record<string, unknown>>
}

/** Per-model limit overrides persisted under plugin options. */
export interface ModelLimitOverride {
  readonly context?: number
  readonly input?: number
  readonly output?: number
}

/** Plain, secret-free model definition derived from a successful discovery. */
export interface NativeModel {
  readonly id: string
  readonly name: string
  /** OpenCode model kind (`chat` default; decision/image/video/etc. are routed differently). */
  readonly type: ModelType
  readonly family?: string
  readonly capabilities: {
    readonly tools: boolean
    readonly input: readonly string[]
    readonly output: readonly string[]
  }
  readonly limit: {
    readonly context: number
    readonly input?: number
    readonly output: number
  }
  readonly cost: ReadonlyArray<{
    readonly input: number
    readonly output: number
    readonly cache: { readonly read: number; readonly write: number }
  }>
  readonly released: number
  /** Never "deprecated": OpenCode hides deprecated models from every listing. */
  readonly status: "alpha" | "beta" | "active"
  /** models.dev says the model reasons (reasoning_options or reasoning=true). */
  readonly reasoning?: boolean
  /** Configurable thinking/effort options, when the model supports them. */
  readonly thinking?: ThinkingSupport
  /** OpenCode model variants exposing the supported efforts (or on/off toggle). */
  readonly variants: readonly NativeVariant[]
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function modalities(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  const result = [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
  return result.length > 0 ? result : [...fallback]
}

/** Normalizes models.dev `reasoning_options` into the capabilities this plugin exposes. */
export function thinkingSupportOf(model: EnrichedModel): ThinkingSupport | undefined {
  let toggle = false
  let efforts: string[] = []
  for (const option of model.reasoning_options ?? []) {
    if (option.type === "toggle") toggle = true
    if (option.type === "effort" && Array.isArray(option.values)) {
      efforts = [...new Set(option.values.filter((value): value is string => typeof value === "string" && value.trim().length > 0).map((value) => value.trim()))]
    }
  }
  if (!toggle && efforts.length === 0) return undefined
  return { toggle, efforts }
}

function variantsFor(support: ThinkingSupport, style: ApiStyle): NativeVariant[] {
  if (support.efforts.length > 0) {
    return support.efforts.map((effort) => ({
      id: effort,
      settings: style === "anthropic" ? { effort } : { reasoningEffort: effort },
    }))
  }
  if (support.toggle) {
    return style === "anthropic"
      ? [
          { id: "off", settings: { thinking: { type: "disabled" } } },
          { id: "on", settings: { thinking: { type: "adaptive" } } },
        ]
      : [
          { id: "off", settings: { reasoningEffort: "none" } },
          { id: "on" },
        ]
  }
  return []
}

function thinkingSettings(preference: ThinkingPreference, style: ApiStyle): Record<string, unknown> | undefined {
  if (style === "anthropic") {
    if (!preference.enabled) return { thinking: { type: "disabled" } }
    if (preference.effort) return { effort: preference.effort }
    return { thinking: { type: "adaptive" } }
  }
  if (!preference.enabled) return { reasoningEffort: "none" }
  if (preference.effort) return { reasoningEffort: preference.effort }
  return undefined
}

/**
 * Converts the V1 enrichment shape into V2 native model fields. V1-only fields
 * (temperature, attachment) have no V2 schema equivalent and are dropped.
 */
export function toNativeModel(id: string, model: EnrichedModel, style: ApiStyle = "openai"): NativeModel | undefined {
  // `#` separates variants in V2 model references; sanitizeModelId already removes it.
  if (!id || id.includes("#") || id.trim() !== id) return undefined

  const input = modalities(model.modalities?.input, ["text"])
  const output = modalities(model.modalities?.output, ["text"])

  const context = positiveInt(model.limit?.context) ?? DEFAULT_CONTEXT
  const limitInput = positiveInt(model.limit?.input)
  const limitOutput = positiveInt(model.limit?.output) ?? DEFAULT_OUTPUT

  const cost: NativeModel["cost"][number][] = []
  if (model.cost) {
    const costInput = finiteNonNegative(model.cost.input)
    const costOutput = finiteNonNegative(model.cost.output)
    if (costInput !== undefined && costOutput !== undefined) {
      cost.push({
        input: costInput,
        output: costOutput,
        cache: {
          read: finiteNonNegative(model.cost.cache_read) ?? 0,
          write: finiteNonNegative(model.cost.cache_write) ?? 0,
        },
      })
    }
  }

  const released = model.release_date ? Date.parse(model.release_date) : Number.NaN
  // Defensive mapping: a "deprecated" status (persisted by older versions or mirrored from
  // models.dev) makes OpenCode hide the model entirely; such models stay "active" here.
  const status = model.status === "alpha" || model.status === "beta" ? model.status : "active"
  const thinking = thinkingSupportOf(model)
  const reasoning = model.reasoning === true || thinking !== undefined

  return {
    id,
    name: typeof model.name === "string" && model.name.length > 0 ? model.name : id,
    type: isModelType(model.type) ? model.type : "chat",
    ...(typeof model.family === "string" && model.family.length > 0 ? { family: model.family } : {}),
    capabilities: { tools: model.tool_call === true, input, output },
    limit: {
      context,
      ...(limitInput !== undefined ? { input: limitInput } : {}),
      output: limitOutput,
    },
    cost,
    released: Number.isFinite(released) ? released : 0,
    status,
    ...(reasoning ? { reasoning: true } : {}),
    ...(thinking ? { thinking } : {}),
    variants: thinking ? variantsFor(thinking, style) : [],
  }
}

export function toNativeModels(models: Record<string, EnrichedModel>, style: ApiStyle = "openai"): NativeModel[] {
  const result: NativeModel[] = []
  for (const [id, model] of Object.entries(models)) {
    const native = toNativeModel(id, model, style)
    if (native) result.push(native)
  }
  return result
}

/** Applies saved context/output limit overrides to a model draft (mutates `draft`). */
export function applyLimitOverrides(draft: MutableModel, override: ModelLimitOverride | undefined): void {
  if (!override) return
  draft.limit = {
    ...draft.limit,
    ...(override.context !== undefined ? { context: override.context as typeof draft.limit.context } : {}),
    ...(override.input !== undefined ? { input: override.input as NonNullable<typeof draft.limit.input> } : {}),
    ...(override.output !== undefined ? { output: override.output as typeof draft.limit.output } : {}),
  }
}

/** Applies a saved thinking choice to a model's provider settings (mutates `draft`). */
export function applyThinkingPreference(draft: MutableModel, preference: ThinkingPreference, style: ApiStyle = "openai"): void {
  const next = thinkingSettings(preference, style)
  if (next === undefined) return
  const current = draft.settings ? { ...draft.settings } : {}
  Object.assign(current, next)
  draft.settings = current as NonNullable<Model.Info["settings"]>
}

/**
 * Writes discovered fields onto a host-created draft (which already carries the
 * native defaults from `Model.Info.default`). Identity fields are owned by the host.
 */
export function applyNativeModel(
  draft: MutableModel,
  model: NativeModel,
  options: { readonly preference?: ThinkingPreference; readonly style?: ApiStyle; readonly modelID?: string } = {},
): void {
  draft.modelID = (options.modelID ?? model.id) as Model.Info["modelID"]
  draft.name = model.name
  // `type` exists on OpenCode 2.5.1's Model.Info schema, not on the pinned 2.0.21 types.
  ;(draft as MutableModel & { type?: string }).type = model.type
  // Optional schema fields are exact: an explicit `undefined` fails Model.Info decoding.
  if (model.family === undefined) delete draft.family
  else draft.family = model.family as NonNullable<Model.Info["family"]>
  draft.capabilities = {
    tools: model.capabilities.tools,
    input: [...model.capabilities.input],
    output: [...model.capabilities.output],
  }
  draft.limit = {
    context: model.limit.context,
    ...(model.limit.input !== undefined ? { input: model.limit.input } : {}),
    output: model.limit.output,
  }
  draft.cost = model.cost.map((cost) => ({
    input: cost.input as Model.Info["cost"][number]["input"],
    output: cost.output as Model.Info["cost"][number]["output"],
    cache: {
      read: cost.cache.read as Model.Info["cost"][number]["cache"]["read"],
      write: cost.cache.write as Model.Info["cost"][number]["cache"]["write"],
    },
  }))
  draft.time = { released: model.released }
  draft.status = model.status
  draft.enabled = true
  draft.variants = model.variants.map((variant) => ({
    id: variant.id as Model.Info["variants"][number]["id"],
    ...(variant.settings !== undefined ? { settings: { ...variant.settings } as NonNullable<Model.Info["variants"][number]["settings"]> } : {}),
  }))
  if (options.preference !== undefined) applyThinkingPreference(draft, options.preference, options.style ?? "openai")
}
