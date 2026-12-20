import { isLocalInstanceId } from './localServers'
import { canonicalModelName } from './modelNames'
import { ANTIGRAVITY_INSTANCE_ID } from './providerInstances'
import type { LlmModelOption } from './settings'

export interface ParsedModelVariant {
  id: string
  label: string
  familyLabel: string
  context?: string
  effort?: string
  speed?: string
  alias?: string
  availableEfforts?: string[]
}

export interface ModelFamily {
  familyId: string
  familyLabel: string
  variants: ParsedModelVariant[]
  contexts: string[]
  efforts: string[]
  speeds: string[]
  hasSubOptions: boolean
  /** Inferred model brand (e.g. anthropic, openai) for sectioning multi-vendor catalogs. */
  brandId: string
  brandLabel: string
}

export interface ModelBrandSection {
  brandId: string
  brandLabel: string
  families: ModelFamily[]
}

export interface ModelFamilyGroup {
  providerId: string
  label: string
  families: ModelFamily[]
  /** Brand sections within this provider. Multi-brand catalogs get multiple entries. */
  brandSections: ModelBrandSection[]
}

/** The levels Mousse offers when an agent or model reports none of its own (custom models, fallback lists). */
export const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
/**
 * Every level a model id may carry as a suffix (`gpt-6:ultra`), lowest first: the fallback levels
 * plus the extra ones agents report for some models (Codex's `none` and `ultra`, Claude Code's
 * `ultracode`). Which of them a model offers comes from what its agent reports (`LlmModelOption.efforts`);
 * this list only lets an id be read back, so a level an agent adds later needs one entry here.
 */
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'] as const
export const EFFORT_SUFFIXES = new Set<string>(['off', ...REASONING_LEVELS])

/** The lowest reasoning level a model offers (ordered by `REASONING_LEVELS`, skipping `off`). */
export function lowestReasoningLevel(efforts: readonly string[] | undefined): string | undefined {
  if (!efforts?.length) return undefined
  return REASONING_LEVELS.find((level) => efforts.includes(level)) ?? efforts.find((level) => level !== 'off')
}

/**
 * The level a spoken turn runs at instead of `current` (the level it would run at: the saved one, else the model's
 * default), so a spoken reply starts sooner: the lowest level the model offers. Undefined when the turn keeps
 * `current`: it is already that low, thinking is off, or the model lists no levels. Never a level above `current`, and
 * never Ultracode, which a person turns on themselves.
 */
export function spokenReasoningLevel(levels: readonly string[], current: string | undefined): string | undefined {
  const lowest = lowestReasoningLevel(levels)
  if (!lowest || lowest === 'ultracode' || current === 'off' || current === lowest) return undefined
  const rank = (level: string): number => (REASONING_LEVELS as readonly string[]).indexOf(level)
  if (current !== undefined && rank(current) !== -1 && rank(lowest) !== -1 && rank(current) < rank(lowest)) return undefined
  return lowest
}
const SPEED_SUFFIXES = new Set(['fast', 'slow'])

/** Legacy Antigravity advertises Gemini levels as distinct IDs, which must reach ACP intact. */
function antigravityModelEffort(providerId: string, modelId: string): string | undefined {
  if (providerId !== ANTIGRAVITY_INSTANCE_ID) return undefined
  return /^gemini-[\w.-]+-(low|medium|high|xhigh|max)$/.exec(modelId)?.[1]
}

export function parseThinkingSuffixFromModelId(modelId: string): {
  baseId: string
  effort?: string
} {
  const colonIdx = modelId.lastIndexOf(':')
  if (colonIdx === -1) return { baseId: modelId }

  const suffix = modelId.slice(colonIdx + 1)
  if (EFFORT_SUFFIXES.has(suffix)) {
    return { baseId: modelId.slice(0, colonIdx), effort: suffix }
  }

  return { baseId: modelId }
}

/**
 * `parseThinkingSuffixFromModelId`, except that an id the agent lists as it is never loses its last part: a local
 * server's `phi3:medium` is that model, not `phi3` at medium effort. Exact ids resolve before effort parsing.
 */
export function parseListedModelId(modelId: string, listed: (id: string) => boolean): { baseId: string; effort?: string } {
  if (listed(modelId)) return { baseId: modelId }
  return parseThinkingSuffixFromModelId(modelId)
}

export function extractFamilyLabel(label: string): string {
  let text = label.trim()
  text = text.replace(/\s+\((fast|slow)\)\s*$/i, '')
  const parenIdx = text.indexOf(' (')
  if (parenIdx !== -1) {
    text = text.slice(0, parenIdx)
  }
  const atIdx = text.indexOf(' @ ')
  if (atIdx !== -1) {
    text = text.slice(0, atIdx)
  }
  return text.trim()
}

function parseAliasFromLabel(label: string): string | undefined {
  const match = /\(([^)]+)\)/.exec(label)
  if (!match) return undefined
  const value = match[1]?.trim()
  if (!value || SPEED_SUFFIXES.has(value.toLowerCase())) return undefined
  return value
}

function parseContextFromLabel(label: string): string | undefined {
  const normalized = label.replace(/\s+\((fast|slow)\)\s*$/i, '')
  const match = /\s@\s(.+)$/.exec(normalized)
  return match?.[1]?.trim()
}

export function parseIdSuffixes(id: string): {
  baseId: string
  context?: string
  effort?: string
  speed?: string
} {
  let remaining = id
  let effort: string | undefined
  let speed: string | undefined

  // Endpoint speed can precede an appended effort (e.g. :fast:high).
  while (true) {
    const colonIdx = remaining.lastIndexOf(':')
    if (colonIdx === -1) break
    const suffix = remaining.slice(colonIdx + 1)
    if (SPEED_SUFFIXES.has(suffix)) {
      speed ??= suffix
    } else if (EFFORT_SUFFIXES.has(suffix)) {
      effort ??= suffix
    } else {
      break
    }
    remaining = remaining.slice(0, colonIdx)
  }

  const atIdx = remaining.indexOf('@')
  const baseId = atIdx === -1 ? remaining : remaining.slice(0, atIdx)
  const context = atIdx === -1 ? undefined : remaining.slice(atIdx + 1)

  return { baseId, context, effort, speed }
}

export function parseModelVariant(model: LlmModelOption): ParsedModelVariant {
  const parsedId = parseIdSuffixes(model.id)
  // Families are named in Mousse's one style whatever style the listing used.
  const familyLabel = extractFamilyLabel(canonicalModelName(model.label, model.id))
  const context = parseContextFromLabel(model.label) ?? parsedId.context
  const alias = parseAliasFromLabel(model.label)
  const speed =
    model.speed ?? parsedId.speed ??
    (/\(fast\)/i.test(model.label) ? 'fast' : /\((slow)\)/i.test(model.label) ? 'slow' : 'standard')

  return {
    id: model.id,
    label: model.label,
    familyLabel,
    context,
    effort: parsedId.effort,
    speed,
    alias,
    availableEfforts: model.efforts
  }
}

function uniqueSorted(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  )
}

function uniqueEfforts(values: Array<string | undefined>): string[] {
  const order = new Map<string, number>(REASONING_LEVELS.map((level, index) => [level, index]))
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
    .filter((effort) => effort !== 'off')
    .sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b))
}

/** Preferred order for brand sections inside multi-vendor providers (e.g. Cursor). */
const BRAND_SECTION_ORDER = [
  'opencode',
  'opencode-go',
  'cursor',
  'anthropic',
  'openai',
  'google',
  'xai',
  'deepseek',
  'mistral',
  'meta',
  'moonshot',
  'zhipu',
  'cohere',
  'groq',
  'openrouter',
  'other'
]

const BRAND_LABELS: Record<string, string> = {
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
  cursor: 'Grok Build',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  xai: 'xAI',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  meta: 'Meta',
  moonshot: 'Moonshot',
  zhipu: 'Zhipu',
  cohere: 'Cohere',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  other: 'Other'
}

/**
 * Infer the model brand for section headers. Used when a single API provider
 * (Cursor, OpenRouter, …) hosts models from many vendors.
 */
export function inferModelBrand(
  modelId: string,
  label?: string,
  fallbackProviderId = 'other'
): { brandId: string; brandLabel: string } {
  const haystack = `${modelId} ${label ?? ''}`.toLowerCase()

  // OpenCode Zen / OpenCode Go host a curated cross-vendor catalog; keep their
  // models grouped under the OpenCode brand instead of scattering into vendor monograms.
  if (fallbackProviderId === 'opencode' || fallbackProviderId === 'opencode-go') {
    return {
      brandId: fallbackProviderId,
      brandLabel: BRAND_LABELS[fallbackProviderId] ?? fallbackProviderId
    }
  }

  // OpenRouter-style `vendor/model` paths take precedence.
  const pathMatch = /(?:^|\/)(anthropic|openai|google|google-ai-studio|vertex|xai|deepseek|mistral|meta|meta-llama|cohere|groq|moonshot|zhipu)(?:\/|$)/i.exec(
    modelId
  )
  if (pathMatch) {
    const raw = pathMatch[1].toLowerCase()
    const brandId =
      raw === 'google-ai-studio' || raw === 'vertex'
        ? 'google'
        : raw === 'meta-llama'
          ? 'meta'
          : raw
    return { brandId, brandLabel: BRAND_LABELS[brandId] ?? brandId }
  }

  if (
    /\b(composer|cursor|cyber)\b/.test(haystack) ||
    /^(composer|cursor|cyber|default)([/_:-]|$)/.test(haystack)
  ) {
    return { brandId: 'cursor', brandLabel: BRAND_LABELS.cursor }
  }
  if (
    /\b(claude|anthropic|haiku|sonnet|opus|fable)\b/.test(haystack) ||
    /^(claude|anthropic|haiku|sonnet|opus|fable)([/_:-]|$)/.test(haystack)
  ) {
    return { brandId: 'anthropic', brandLabel: BRAND_LABELS.anthropic }
  }
  if (
    /\b(gpt|openai|chatgpt|o1|o3|o4)\b/.test(haystack) ||
    /^(gpt|o1|o3|o4|chatgpt)([/_:-]|$)/.test(haystack)
  ) {
    return { brandId: 'openai', brandLabel: BRAND_LABELS.openai }
  }
  if (/\b(gemini|google)\b/.test(haystack) || /^(gemini|google)([/_:-]|$)/.test(haystack)) {
    return { brandId: 'google', brandLabel: BRAND_LABELS.google }
  }
  if (/\b(grok|xai)\b/.test(haystack) || /^(grok|xai)([/_:-]|$)/.test(haystack)) {
    return { brandId: 'xai', brandLabel: BRAND_LABELS.xai }
  }
  if (/\bdeepseek\b/.test(haystack) || /^deepseek([/_:-]|$)/.test(haystack)) {
    return { brandId: 'deepseek', brandLabel: BRAND_LABELS.deepseek }
  }
  if (/\b(mistral|codestral|mixtral)\b/.test(haystack) || /^(mistral|codestral|mixtral)([/_:-]|$)/.test(haystack)) {
    return { brandId: 'mistral', brandLabel: BRAND_LABELS.mistral }
  }
  if (/\b(llama|meta)\b/.test(haystack) || /^(llama|meta)([/_:-]|$)/.test(haystack)) {
    return { brandId: 'meta', brandLabel: BRAND_LABELS.meta }
  }
  if (/\b(kimi|moonshot)\b/.test(haystack) || /^(kimi|moonshot)([/_:-]|$)/.test(haystack)) {
    return { brandId: 'moonshot', brandLabel: BRAND_LABELS.moonshot }
  }
  if (/\b(glm|zhipu)\b/.test(haystack) || /^(glm|zhipu)([/_:-]|$)/.test(haystack)) {
    return { brandId: 'zhipu', brandLabel: BRAND_LABELS.zhipu }
  }
  if (/\bcohere\b/.test(haystack) || /^command([/_:-]|$)/.test(haystack)) {
    return { brandId: 'cohere', brandLabel: BRAND_LABELS.cohere }
  }
  if (/\bgroq\b/.test(haystack)) {
    return { brandId: 'groq', brandLabel: BRAND_LABELS.groq }
  }

  const fallback = fallbackProviderId.toLowerCase()
  if (BRAND_LABELS[fallback]) {
    return { brandId: fallback, brandLabel: BRAND_LABELS[fallback] }
  }
  return {
    brandId: fallback || 'other',
    brandLabel: BRAND_LABELS[fallback] ?? (fallbackProviderId || BRAND_LABELS.other)
  }
}

function brandSectionSortKey(brandId: string): number {
  const index = BRAND_SECTION_ORDER.indexOf(brandId)
  return index === -1 ? BRAND_SECTION_ORDER.length : index
}

/**
 * Rough “how new is this model?” score from digits in the name.
 * "GPT 5.6" → 5 + 6/1000 = 5.006, "Opus 4.8" → 4.008, higher = newer.
 */
export function modelNewnessScore(text: string): number {
  const nums = [...text.matchAll(/\d+/g)].map((match) => Number(match[0]))
  if (nums.length === 0) return 0
  return nums.reduce((score, n, index) => score + n / 1000 ** index, 0)
}

/** Newest first by digit score (GPT 5.6 above GPT 5.5 / Opus 4.x). */
export function compareModelsNewestFirst(a: string, b: string): number {
  const byScore = modelNewnessScore(b) - modelNewnessScore(a)
  if (byScore !== 0) return byScore
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * Families already grouped, per model list and provider. The composer asks for a provider's families several
 * times on each render (the level, the speed and the model button's name), and grouping a large catalog
 * (OpenRouter lists hundreds of models) took most of a thread switch. Model lists are built once and replaced,
 * not edited, so a list's families are kept with it; the length check catches a list that grew after grouping.
 */
const familiesOfList = new WeakMap<readonly LlmModelOption[], { length: number; byProvider: Map<string, ModelFamily[]> }>()

/** The families of `models`, newest first. The result is shared between callers: do not change it. */
export function groupModelsByFamily(
  providerId: string,
  models: LlmModelOption[]
): ModelFamily[] {
  let kept = familiesOfList.get(models)
  if (!kept || kept.length !== models.length) {
    kept = { length: models.length, byProvider: new Map() }
    familiesOfList.set(models, kept)
  }
  const known = kept.byProvider.get(providerId)
  if (known) return known
  const families = groupFamilies(providerId, models)
  kept.byProvider.set(providerId, families)
  return families
}

const newestFirstCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function groupFamilies(providerId: string, models: LlmModelOption[]): ModelFamily[] {
  const byFamily = new Map<string, ParsedModelVariant[]>()

  // A local server's ids are its models as they are (`phi3:medium` is not `phi3` at medium): one family each.
  const local = isLocalInstanceId(providerId) || providerId.startsWith('local-')
  for (const model of models) {
    const parsed = local
      ? { ...parseModelVariant(model), familyLabel: model.label, context: undefined, effort: undefined, speed: 'standard' }
      : parseModelVariant(model)
    parsed.effort ??= antigravityModelEffort(providerId, model.id)
    const key = local ? model.id : parsed.familyLabel
    const bucket = byFamily.get(key) ?? []
    bucket.push(parsed)
    byFamily.set(key, bucket)
  }

  return [...byFamily.entries()]
    .flatMap((entry) => (local ? [entry] : splitByAlias(entry)))
    .flatMap((entry) => (local ? [entry] : splitBySource(entry)))
    .map(([key, variants]) => {
      const familyLabel = local ? variants[0]!.familyLabel : key.split(SOURCE_SEPARATOR)[0]!
      const contexts = uniqueSorted(variants.map((variant) => variant.context))
      const efforts = uniqueEfforts([
        ...variants.map((variant) => variant.effort),
        ...variants.flatMap((variant) => variant.availableEfforts ?? [])
      ])
      const speeds = uniqueSorted(variants.map((variant) => variant.speed))
      const hasSubOptions = contexts.length > 1 || efforts.length > 1 || speeds.length > 1

      // Brand from the first non-alias-looking variant id (prefer canonical ids).
      const brandSource =
        variants.find((variant) => !variant.alias) ?? variants[0]
      const brand = inferModelBrand(brandSource?.id ?? familyLabel, familyLabel, providerId)

      return {
        familyId: `${providerId}:${key}`,
        familyLabel,
        variants,
        contexts,
        efforts,
        speeds,
        hasSubOptions,
        brandId: brand.brandId,
        brandLabel: brand.brandLabel
      } satisfies ModelFamily
    })
    // Newest published/versioned models first (catalog order is often oldest-first), as `compareModelsNewestFirst`
    // orders them, with each family's score worked out once instead of on every comparison.
    .map((family) => {
      const key = `${family.familyLabel} ${family.variants[0]?.id ?? ''}`
      return { family, key, score: modelNewnessScore(key) }
    })
    .sort((a, b) => b.score - a.score || newestFirstCollator.compare(b.key, a.key))
    .map(({ family }) => family)
}

/** The `source/` prefix of a routed model id (`openai/o3` → `openai`), or '' when it has none. */
function idSource(id: string): string {
  const slash = id.indexOf('/')
  return slash > 0 ? id.slice(0, slash) : ''
}

/**
 * One model from two sources of a routing provider (`opencode-go/deepseek-v4-flash` and
 * `opencode/deepseek-v4-flash`) is two families, so the picker lists each with its source. The key
 * carries the source after `SOURCE_SEPARATOR` so it stays unique; the family's label is the part before it.
 */
const SOURCE_SEPARATOR = '\u0000'

function splitBySource([familyLabel, variants]: [string, ParsedModelVariant[]]): Array<[string, ParsedModelVariant[]]> {
  const sources = new Set(variants.map((variant) => idSource(variant.id)))
  if (sources.size < 2) return [[familyLabel, variants]]
  const split = new Map<string, ParsedModelVariant[]>()
  for (const variant of variants) {
    const key = `${familyLabel}${SOURCE_SEPARATOR}${idSource(variant.id)}`
    split.set(key, [...(split.get(key) ?? []), variant])
  }
  return [...split.entries()]
}

/**
 * A family whose models each carry a different name in brackets, and that no context, level or speed tells apart
 * ("Orchestrator (Neon)", "Orchestrator (Carbon)"), is several models, not one. Each keeps its bracketed name as a
 * family of its own, so every one stays selectable. A bracketed nickname beside the plain name ("Fable 5" and
 * "Fable 5 (fable)") is the same model and stays in its family.
 */
function splitByAlias([familyLabel, variants]: [string, ParsedModelVariant[]]): Array<[string, ParsedModelVariant[]]> {
  if (variants.length < 2 || variants.some((variant) => !variant.alias)) return [[familyLabel, variants]]
  const aliases = new Set(variants.map((variant) => variant.alias!))
  if (aliases.size < 2) return [[familyLabel, variants]]
  const choiceOf = (variant: ParsedModelVariant) => `${variant.context ?? ''}|${variant.effort ?? ''}|${variant.speed}`
  if (new Set(variants.map(choiceOf)).size === variants.length) return [[familyLabel, variants]]
  const split = new Map<string, ParsedModelVariant[]>()
  for (const variant of variants) {
    const label = `${familyLabel} (${variant.alias})`
    split.set(label, [...(split.get(label) ?? []), variant])
  }
  return [...split.entries()]
}

export function groupFamiliesByBrand(families: ModelFamily[]): ModelBrandSection[] {
  const byBrand = new Map<string, ModelBrandSection>()

  for (const family of families) {
    const existing = byBrand.get(family.brandId)
    if (existing) {
      existing.families.push(family)
    } else {
      byBrand.set(family.brandId, {
        brandId: family.brandId,
        brandLabel: family.brandLabel,
        families: [family]
      })
    }
  }

  return [...byBrand.values()].sort((a, b) => {
    const order = brandSectionSortKey(a.brandId) - brandSectionSortKey(b.brandId)
    if (order !== 0) return order
    return a.brandLabel.localeCompare(b.brandLabel)
  })
}

export function groupProviderModels(
  providerId: string,
  label: string,
  models: LlmModelOption[]
): ModelFamilyGroup {
  const families = groupModelsByFamily(providerId, models)
  return {
    providerId,
    label,
    families,
    brandSections: groupFamiliesByBrand(families)
  }
}

export function findModelFamily(
  providerId: string,
  models: LlmModelOption[],
  modelId: string
): ModelFamily | undefined {
  const { baseId } = parseThinkingSuffixFromModelId(modelId)
  const parsed =
    models.find((model) => model.id === modelId) ?? models.find((model) => model.id === baseId)
  if (!parsed) {
    // Fall back to family match via variant ids that already include effort suffixes.
    return groupModelsByFamily(providerId, models).find(
      (family) =>
        family.variants.some((variant) => variant.id === modelId) ||
        family.variants.some((variant) => variant.id === baseId)
    )
  }
  return groupModelsByFamily(providerId, models).find((family) => family.variants.some((variant) => variant.id === parsed.id))
}

function withEffortSuffix(variant: ParsedModelVariant, effort: string): ParsedModelVariant {
  if (variant.effort === effort) return variant
  return {
    ...variant,
    id: `${variant.id}:${effort}`,
    effort
  }
}

export function resolveModelVariant(
  family: ModelFamily,
  options: { context?: string; effort?: string; speed?: string } = {}
): ParsedModelVariant | undefined {
  const { context, effort, speed } = options

  const exact = family.variants.find(
    (variant) =>
      (context === undefined || variant.context === context) &&
      (effort === undefined || variant.effort === effort) &&
      (speed === undefined || variant.speed === speed)
  )
  if (exact) return exact

  const ranked = family.variants
    .map((variant) => {
      let score = 0
      if (context !== undefined) score += variant.context === context ? 4 : -4
      if (effort !== undefined) score += variant.effort === effort ? 3 : variant.effort ? -2 : 1
      if (speed !== undefined) score += variant.speed === speed ? 2 : variant.speed ? -1 : 1
      if (!variant.alias) score += 1
      return { variant, score }
    })
    .sort((a, b) => b.score - a.score)

  const best = ranked[0]?.variant
  if (!best) return undefined

  if (effort !== undefined && family.efforts.includes(effort)) {
    return withEffortSuffix(best, effort)
  }

  return best
}

/** Strip an existing effort suffix and optionally re-apply a new one. */
export function applyEffortToModelId(modelId: string, effort?: string): string {
  const { baseId } = parseThinkingSuffixFromModelId(modelId)
  if (!effort || effort === 'off') return baseId
  return `${baseId}:${effort}`
}

export function formatEffortLabel(effort: string): string {
  if (!effort) return effort
  if (effort === 'xhigh') return 'XHigh'
  return effort.charAt(0).toUpperCase() + effort.slice(1)
}

/**
 * Resolve available effort levels for the currently selected model/family.
 */
export function getEffortsForModel(
  providerId: string,
  modelId: string,
  models: LlmModelOption[]
): string[] {
  if (!providerId || !modelId || models.length === 0) return []
  const family = findModelFamily(providerId, models, modelId)
  if (family?.efforts.length) return family.efforts

  const { baseId, effort } = parseListedModelId(modelId, (id) => models.some((entry) => entry.id === id))
  const model =
    models.find((entry) => entry.id === modelId) ?? models.find((entry) => entry.id === baseId)
  if (!model) return effort ? [effort] : []

  const fromMeta = uniqueEfforts([...(model.efforts ?? []), effort])
  return fromMeta
}

export function getCurrentEffort(
  modelId: string,
  models: LlmModelOption[],
  providerId?: string
): string | undefined {
  return resolveReasoning(providerId ?? '', modelId, models).current
}

/** The menu name of a reasoning level, in the agent's own words where it has them. */
export function reasoningLevelLabel(level: string): string {
  switch (level) {
    case 'xhigh': return 'Extra high'
    case 'ultracode': return 'Ultracode'
    default: return formatEffortLabel(level)
  }
}

export interface ReasoningChoice {
  /** The levels the menu offers, lowest first; `off` first when the model can turn thinking off. */
  levels: string[]
  /** The level the next turn runs at: the saved one when the model offers it, else its default. */
  current?: string
  /** The model's default level, when its agent reports one. */
  defaultLevel?: string
  /** A saved level this model does not offer (the turn runs at `current` instead). */
  unsupported?: string
  /** What the agent says each level does, when it says. */
  descriptions: Record<string, string>
}

/**
 * The reasoning levels of the selected model and the one a turn runs at. A saved level the model no
 * longer offers (a level of another model, or one its agent dropped) falls back to the model's default,
 * as the agent runs it; the menu says so.
 */
export function resolveReasoning(providerId: string, modelId: string, models: LlmModelOption[]): ReasoningChoice {
  const { baseId, effort: saved } = parseListedModelId(modelId, (id) => models.some((entry) => entry.id === id))
  const model = models.find((entry) => entry.id === modelId) ?? models.find((entry) => entry.id === baseId)
  const efforts = getEffortsForModel(providerId, modelId, models)
  const known = model !== undefined && efforts.length > 0
  const fixedEffort = model && antigravityModelEffort(providerId, model.id)
  const levels = known && !fixedEffort && model.thinkingOff !== false ? ['off', ...efforts] : known ? efforts : []
  const defaultLevel = model?.defaultEffort && efforts.includes(model.defaultEffort) ? model.defaultEffort : undefined
  const descriptions = model?.effortDescriptions ?? {}
  if (!known) {
    // Without the model's levels nothing is known to fall back to: the id's level stands.
    const family = providerId ? findModelFamily(providerId, models, modelId) : undefined
    return { levels, current: saved ?? family?.efforts[0], descriptions }
  }
  // Ultracode is opted into, never fallen back to: a model that lists it as its only level runs at its
  // agent's default until Ultracode is picked, as the turn does (a bare id sends no level).
  const fallback = fixedEffort ?? defaultLevel ?? efforts.find((level) => level !== 'ultracode')
  if (saved && !levels.includes(saved)) return { levels, current: fallback, ...(defaultLevel ? { defaultLevel } : {}), unsupported: saved, descriptions }
  return { levels, current: saved ?? fallback, ...(defaultLevel ? { defaultLevel } : {}), descriptions }
}

/**
 * The level a turn sends to its agent: the id's level when the model's listing offers it (or, for a
 * model listed without levels, when `accepted` has it), else none, so the agent runs its default.
 */
export function supportedEffortOf(modelId: string, models: readonly LlmModelOption[], accepted: ReadonlySet<string>): string | undefined {
  const { baseId, effort } = parseThinkingSuffixFromModelId(modelId)
  if (!effort || effort === 'off') return undefined
  const listed = models.find((entry) => entry.id === modelId) ?? models.find((entry) => entry.id === baseId)
  if (listed?.efforts?.length) return listed.efforts.includes(effort) ? effort : undefined
  return accepted.has(effort) ? effort : undefined
}

/**
 * The id among `candidates` (variants of one speed) that runs at the current model's level: the same
 * selectable id over a provider alias, an explicit speed endpoint over a provider default.
 */
function speedEndpoint(model: LlmModelOption, candidates: ParsedModelVariant[], effort: string | undefined): string | undefined {
  const currentBase = parseIdSuffixes(model.id).baseId
  const matching = candidates.filter((variant) => parseIdSuffixes(variant.id).baseId === currentBase)
  // Explicit endpoints override provider defaults, which may themselves enable Fast.
  const endpoints = (matching.length > 0 ? matching : candidates).sort((a, b) =>
    Number(parseIdSuffixes(b.id).speed !== undefined) - Number(parseIdSuffixes(a.id).speed !== undefined)
  )
  const target = endpoints.find((variant) => variant.effort === effort) ??
    endpoints.find((variant) => !variant.effort && effort && variant.availableEfforts?.includes(effort)) ??
    endpoints.find((variant) => !variant.effort) ?? endpoints[0]
  if (!target) return undefined
  return effort && !target.effort && target.availableEfforts?.includes(effort) ? applyEffortToModelId(target.id, effort) : target.id
}

/** Resolve a toggle only when the catalog lists both endpoint speeds for this context. */
export function getModelFastToggle(
  providerId: string,
  modelId: string,
  models: LlmModelOption[]
): { active: boolean; targetModelId: string } | undefined {
  const { baseId, effort: effortFromId } = parseThinkingSuffixFromModelId(modelId)
  const model = models.find((entry) => entry.id === modelId) ?? models.find((entry) => entry.id === baseId)
  const family = findModelFamily(providerId, models, modelId)
  if (!model || !family) return undefined

  const current = parseModelVariant(model)
  const variants = family.variants.filter((variant) => variant.context === current.context)
  if (!variants.some((variant) => variant.speed === 'fast') ||
      !variants.some((variant) => variant.speed !== 'fast')) return undefined

  const active = current.speed === 'fast'
  const target = speedEndpoint(model, variants.filter((variant) => (variant.speed === 'fast') !== active), effortFromId ?? current.effort)
  return target ? { active, targetModelId: target } : undefined
}

/** Speeds slowest first; one the list does not know goes last. */
const SPEED_ORDER = ['slow', 'standard', 'fast', 'ultrafast']

/** A speed's name in the run settings ("Fast"). */
export function speedLabel(speed: string): string {
  return speed.charAt(0).toUpperCase() + speed.slice(1)
}

/**
 * Every speed the catalog lists for the model's context, slowest first, with the id that runs each at
 * the model's current level; undefined when it lists one speed. A tier the agent adds later (an
 * "ultrafast" variant) shows up here with no change.
 */
export function getModelSpeedOptions(
  providerId: string,
  modelId: string,
  models: LlmModelOption[]
): { current: string; options: Array<{ speed: string; modelId: string }> } | undefined {
  const { baseId, effort: effortFromId } = parseThinkingSuffixFromModelId(modelId)
  const model = models.find((entry) => entry.id === modelId) ?? models.find((entry) => entry.id === baseId)
  const family = findModelFamily(providerId, models, modelId)
  if (!model || !family) return undefined

  const current = parseModelVariant(model)
  const currentSpeed = current.speed ?? 'standard'
  const variants = family.variants.filter((variant) => variant.context === current.context)
  const rank = (speed: string) => { const index = SPEED_ORDER.indexOf(speed); return index === -1 ? SPEED_ORDER.length : index }
  const speeds = [...new Set(variants.map((variant) => variant.speed ?? 'standard'))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  if (speeds.length < 2) return undefined

  const effort = effortFromId ?? current.effort
  const options = speeds.flatMap((speed) => {
    if (speed === currentSpeed) return [{ speed, modelId }]
    const target = speedEndpoint(model, variants.filter((variant) => (variant.speed ?? 'standard') === speed), effort)
    return target ? [{ speed, modelId: target }] : []
  })
  return options.length > 1 ? { current: currentSpeed, options } : undefined
}
