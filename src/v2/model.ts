import type { Model } from "@opencode/plugin"
import type { ApiStyle, EnrichedModel } from "./discover.js"
import { isModelType, type ModelType } from "./rpc.js"

type DeepMutable<A> = A extends (...args: never[]) => unknown
  ? A
  : A extends ReadonlyMap<infer K, infer V>
    ? Map<DeepMutable<K>, DeepMutable<V>>
    : A extends ReadonlyArray<infer I>
      ? DeepMutable<I>[]
      : A extends object
        ? { -readonly [K in keyof A]: DeepMutable<A[K]> }
        : A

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

/** Per-provider/model default thinking choice persisted in this plugin's options. */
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
  /**
   * Always `0`. OpenCode Desktop's model picker hides models whose `time.released` is
   * non-zero and older than six months, and collapses same-family models to only the
   * newest. Keeping the field (always zero) preserves the inventory cache schema.
   */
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
  const variants: NativeVariant[] = []
  if (support.efforts.length > 0) {
    // A toggle plus effort levels means the model can also disable reasoning. Expose
    // that as an explicit off variant so per-chat switching and defaultVariant cover it.
    const hasDisableEffort = support.efforts.includes("none") || support.efforts.includes("off")
    if (support.toggle && !hasDisableEffort) {
      variants.push(
        style === "anthropic"
          ? { id: "off", settings: { thinking: { type: "disabled" } } }
          : { id: "off", settings: { reasoningEffort: "none" } },
      )
    }
    for (const effort of support.efforts) {
      variants.push({
        id: effort,
        settings: style === "anthropic" ? { effort } : { reasoningEffort: effort },
      })
    }
    return variants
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

  // Never mirror models.dev `release_date` into OpenCode's `time.released`: Desktop's
  // model picker collapses same-family models to the newest and hides models released
  // more than six months ago, so refreshed/discovered models vanished from the picker.
  // Keep `family` (used for long-header timeouts) and always report released = 0.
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
    released: 0,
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

/** Resolves a saved default thinking choice to one of the model's variant IDs. */
export function thinkingVariant(
  preference: ThinkingPreference,
  variants: readonly { readonly id: unknown }[],
): string | undefined {
  const ids = new Set(variants.map((variant) => String(variant.id)))
  if (!preference.enabled) {
    if (ids.has("off")) return "off"
    if (ids.has("none")) return "none"
    return undefined
  }
  if (preference.effort !== undefined) return ids.has(preference.effort) ? preference.effort : undefined
  return ids.has("on") ? "on" : undefined
}

type ModelWithExperimental = Omit<MutableModel, "experimental"> & {
  experimental?: { defaultVariant?: string } & Record<string, unknown>
}

/** Sets or clears the model's OpenCode default variant without touching provider settings. */
function setDefaultVariant(draft: MutableModel, variant: string | undefined): void {
  const target = draft as ModelWithExperimental
  const current = target.experimental
  if (variant === undefined) {
    if (current === undefined || current.defaultVariant === undefined) return
    const rest = { ...current }
    delete rest.defaultVariant
    if (Object.keys(rest).length > 0) target.experimental = rest
    else delete target.experimental
    return
  }
  target.experimental = { ...(current ?? {}), defaultVariant: variant }
}

/**
 * Applies a saved thinking choice as the model's OpenCode `defaultVariant` (the default
 * for new chats). Per-session thinking levels are chosen in OpenCode's model picker and
 * saved with the session variant, so this never rewrites provider settings.
 */
export function applyThinkingPreference(draft: MutableModel, preference: ThinkingPreference): void {
  setDefaultVariant(draft, thinkingVariant(preference, draft.variants))
}

/**
 * Writes discovered fields onto a host-created draft (which already carries the
 * native defaults from `Model.Info.default`). Identity fields are owned by the host.
 */
export function applyNativeModel(
  draft: MutableModel,
  model: NativeModel,
  options: { readonly preference?: ThinkingPreference } = {},
): void {
  draft.modelID = model.id as Model.Info["modelID"]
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
  // Force released = 0 even for cached inventories written by older versions that still
  // carried models.dev release timestamps (Desktop would hide or collapse those models).
  draft.time = { released: 0 }
  draft.status = model.status
  draft.enabled = true
  draft.variants = model.variants.map((variant) => ({
    id: variant.id as Model.Info["variants"][number]["id"],
    ...(variant.settings !== undefined ? { settings: { ...variant.settings } as NonNullable<Model.Info["variants"][number]["settings"]> } : {}),
  }))
  if (options.preference !== undefined) applyThinkingPreference(draft, options.preference)
}
