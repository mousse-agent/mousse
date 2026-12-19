import { formatEffortLabel, parseIdSuffixes, parseModelVariant } from './modelVariants'
import { canonicalModelName, modelNameFromId, shortModelName } from './modelNames'

/**
 * A model as Mousse shows it: which instance runs it, the model, what was chosen for it, and its
 * name. Screens get one of these and name it with `modelLabel`; none of them formats a stored model
 * string, so no screen can show `gpt-6.1-sol:low`.
 */
export interface ModelChoice {
  /** The instance that runs the model, when the selection names one. */
  instanceId?: string
  /** The provider name the selection stores (`llmProvider`), or a picker id. */
  provider: string
  /** The model's id without its reasoning level, speed or context. */
  modelId: string
  /** Its name in Mousse's one style ("Claude Opus 5.5"), never an id with suffixes. */
  name: string
  effort?: string
  context?: string
  speed?: string
}

/**
 * A stored selection: the model as listed, its reasoning level, and the name it had when chosen.
 * A listed id can itself name a context or speed (`fable-5@1m`, `gpt-6:fast`).
 */
export interface StoredModelSelection {
  instanceId?: string
  provider: string
  model: string
  effort?: string
  name?: string
}

/**
 * The choice a stored selection makes. `listedLabel` is the name the instance lists the model
 * under, when anything on hand lists it; without one the selection's stored name stands, else the
 * name comes from the id.
 */
export function modelChoiceOf(selection: StoredModelSelection, listedLabel?: string): ModelChoice {
  const variant = parseIdSuffixes(selection.model)
  const parsed = variant.effort ? { baseId: selection.model } : variant
  const { effort } = selection
  const base = {
    ...(selection.instanceId ? { instanceId: selection.instanceId } : {}),
    provider: selection.provider,
    modelId: parsed.baseId,
    ...(effort ? { effort } : {})
  }
  const label = listedLabel?.trim() || selection.name?.trim()
  if (!label) {
    return { ...base, name: modelNameFromId(parsed.baseId), ...(parsed.context ? { context: parsed.context } : {}), ...(parsed.speed ? { speed: parsed.speed } : {}) }
  }
  const listed = parseModelVariant({ id: selection.model, label: canonicalModelName(label, parsed.baseId) })
  const context = listed.context ?? parsed.context
  const speed = parsed.speed ?? (listed.speed !== 'standard' ? listed.speed : undefined)
  return { ...base, name: listed.familyLabel, ...(context ? { context } : {}), ...(speed ? { speed } : {}) }
}

export interface ModelLabelOptions {
  /** Drop a brand the maker's logo beside the name already shows ("Opus 5.5"). */
  short?: boolean
  /** Name the reasoning level ("· High"); on by default. */
  effort?: boolean
}

/** The parts of a model's label: its name (with a fast variant), its context, its reasoning level. */
export function modelLabelParts(choice: ModelChoice, options: ModelLabelOptions = {}): string[] {
  const name = options.short ? shortModelName(choice.name) : choice.name
  const fast = choice.speed === 'fast' && !/\(fast\)/i.test(name) ? ' (fast)' : ''
  const parts = [`${name}${fast}`]
  if (choice.context) parts.push(choice.context)
  if (options.effort !== false && choice.effort && choice.effort !== 'off') parts.push(formatEffortLabel(choice.effort))
  return parts
}

/** A model as every screen names it: "Claude Opus 5.5 · High", "GPT-6.1 Sol · 1M · Low". */
export function modelLabel(choice: ModelChoice, options: ModelLabelOptions = {}): string {
  return modelLabelParts(choice, options).join(' · ')
}

/**
 * The reasoning levels of a transcript marker whose two sides are one model at different levels ("Medium", "High"),
 * as a model's label names them; a side with no level is the model's default. Undefined when the model differs
 * (a model change, which names each side's level in its label) or the level is the same.
 */
export function reasoningChange(from: StoredModelSelection, to: StoredModelSelection): { from: string; to: string } | undefined {
  const sameProvider = from.instanceId && to.instanceId ? from.instanceId === to.instanceId : from.provider === to.provider
  if (!sameProvider || from.model !== to.model || from.effort === to.effort) return undefined
  const label = (effort: string | undefined): string => (effort ? formatEffortLabel(effort) : 'Default')
  return { from: label(from.effort), to: label(to.effort) }
}

/** Finds a listed ID. A speed or context variant can use its base model's listing. */
export function findListedModel<T extends { id: string }>(models: readonly T[], model: string): T | undefined {
  const exact = models.find((entry) => entry.id === model)
  if (exact) return exact
  const variant = parseIdSuffixes(model)
  return variant.effort ? undefined : models.find((entry) => entry.id === variant.baseId)
}
