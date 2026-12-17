import type { Api, Model } from '@earendil-works/pi-ai'
import { MODEL_PREFS_MAX_IDS, type CustomModel, type InstanceModel, type ModelCapabilities, type ModelPrefs, type ModelPrefsPatch } from '../../shared/harness/types'
import { canonicalModelName } from '../../shared/modelNames'
import { parseThinkingSuffixFromModelId } from '../../shared/modelVariants'
import type { LlmModelOption, LlmProviderOption } from '../../shared/settings'

/**
 * Model preferences per instance (hidden, order, favorites, custom models), kept in the daemon's
 * profile config (`providers.modelPrefs`). Hidden models leave every picker and are rejected by
 * `resolve()` for every purpose.
 */

export const EMPTY_PREFS: ModelPrefs = Object.freeze({ hidden: [], order: [], favorites: [], custom: [] }) as ModelPrefs

/** Where prefs are persisted (the profile config's providers section). */
export interface ModelPrefsStore {
  read(): Record<string, unknown> | undefined
  write(prefs: Record<string, ModelPrefs>): void
}

// As many as a patch may send (the protocol's limit), so nothing a save sent is dropped here.
const MAX_IDS = MODEL_PREFS_MAX_IDS
const MAX_ID = 512

function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID))].slice(0, MAX_IDS)
}

function capabilities(value: unknown): ModelCapabilities {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    efforts: ids(raw.efforts),
    images: raw.images === true,
    ...(typeof raw.contextWindow === 'number' && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0 ? { contextWindow: Math.floor(raw.contextWindow) } : {})
  }
}

function customModels(value: unknown): CustomModel[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const models: CustomModel[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const raw = entry as Record<string, unknown>
    if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > MAX_ID || seen.has(raw.id.trim())) continue
    const id = raw.id.trim()
    seen.add(id)
    models.push({ id, ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim() } : {}), capabilities: capabilities(raw.capabilities) })
  }
  return models.slice(0, MAX_IDS)
}

/** Lenient decoder of one instance's stored prefs. */
export function decodeModelPrefs(raw: unknown): ModelPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_PREFS }
  const value = raw as Record<string, unknown>
  return { hidden: ids(value.hidden), order: ids(value.order), favorites: ids(value.favorites), custom: customModels(value.custom) }
}

/**
 * Adds and removes ids on a list, against the stored list rather than the caller's copy. The ids
 * added go last, so a list at its limit drops its oldest ids (often models no longer listed), never
 * the ones this edit adds.
 */
function edited(list: string[], add: string[] | undefined, remove: string[] | undefined): string[] {
  if (!add?.length && !remove?.length) return list
  const removed = new Set(remove)
  const added = ids(add).filter((id) => !removed.has(id))
  const adding = new Set(added)
  return [...list.filter((id) => !removed.has(id) && !adding.has(id)), ...added].slice(-MAX_IDS)
}

export function applyPrefsPatch(prefs: ModelPrefs, patch: ModelPrefsPatch): ModelPrefs {
  return {
    hidden: edited(patch.hidden !== undefined ? ids(patch.hidden) : prefs.hidden, patch.hide, patch.unhide),
    order: patch.order !== undefined ? ids(patch.order) : prefs.order,
    favorites: edited(patch.favorites !== undefined ? ids(patch.favorites) : prefs.favorites, patch.star, patch.unstar),
    custom: patch.custom !== undefined ? customModels(patch.custom) : prefs.custom
  }
}

export class ModelPrefsService {
  constructor(private readonly store: ModelPrefsStore) {}

  all(): Record<string, ModelPrefs> {
    const raw = this.store.read() ?? {}
    return Object.fromEntries(Object.entries(raw).map(([instanceId, value]) => [instanceId, decodeModelPrefs(value)]))
  }

  get(instanceId: string): ModelPrefs {
    return decodeModelPrefs((this.store.read() ?? {})[instanceId])
  }

  set(instanceId: string, patch: ModelPrefsPatch): ModelPrefs {
    const next = applyPrefsPatch(this.get(instanceId), patch)
    const all = this.all()
    if (next.hidden.length || next.order.length || next.favorites.length || next.custom.length) all[instanceId] = next
    else delete all[instanceId]
    this.store.write(all)
    return next
  }

  remove(instanceId: string): void {
    const all = this.all()
    if (!(instanceId in all)) return
    delete all[instanceId]
    this.store.write(all)
  }
}

/** Where remembered model names are persisted (the profile config's providers section). */
export interface ModelNamesStore {
  read(): Record<string, unknown> | undefined
  write(names: Record<string, Record<string, string>>): void
}

const MAX_NAME = 200

function decodeNames(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, string] => entry[0].length > 0 && entry[0].length <= MAX_ID && typeof entry[1] === 'string' && entry[1].length > 0 && entry[1].length <= MAX_NAME)
  return Object.fromEntries(entries.slice(-MAX_IDS))
}

/**
 * Every name an instance's listing gave a model, by model id, kept in the profile config
 * (`providers.modelNames`). A list that is empty for now (Codex before its first listing, or after
 * an account change) or no longer has a model forgets nothing, so a selection keeps its name.
 */
export class ModelNamesService {
  constructor(private readonly store: ModelNamesStore) {}

  get(instanceId: string): Record<string, string> {
    return decodeNames((this.store.read() ?? {})[instanceId])
  }

  /** Remembers the names of `models`; writes only when one is new or changed. */
  remember(instanceId: string, models: ReadonlyArray<{ id: string; label: string }>): void {
    const known = this.get(instanceId)
    const changed = models.filter((model) => model.label && model.label !== model.id && known[model.id] !== model.label)
    if (!changed.length) return
    // The newest names last, so the oldest are the ones dropped past the limit.
    for (const model of changed) {
      delete known[model.id]
      known[model.id] = model.label
    }
    this.store.write({ ...this.all(), [instanceId]: decodeNames(known) })
  }

  remove(instanceId: string): void {
    const all = this.all()
    if (!(instanceId in all)) return
    delete all[instanceId]
    this.store.write(all)
  }

  private all(): Record<string, Record<string, string>> {
    return Object.fromEntries(Object.entries(this.store.read() ?? {}).map(([instanceId, value]) => [instanceId, decodeNames(value)]))
  }
}

/**
 * Whether prefs hide the model a selection names. A selection carries its effort in the id
 * (`opus:high` is `opus` at high effort), so the canonical model behind it counts, not the string.
 */
export function hidesModel(prefs: ModelPrefs, model: string): boolean {
  if (prefs.hidden.includes(model)) return true
  const { baseId } = parseThinkingSuffixFromModelId(model)
  return baseId !== model && prefs.hidden.includes(baseId)
}

/**
 * The definition the pi loop runs for a custom model: the provider's transport (api, base URL,
 * headers, compatibility) from one of its listed models, with the id and the capabilities the user
 * declared. Pricing is unknown, so the cost is zero rather than another model's.
 */
export function customModelDefinition(template: Model<Api>, custom: CustomModel): Model<Api> {
  const { thinkingLevelMap: _levels, samplingParams: _sampling, ...transport } = template
  return {
    ...transport,
    id: custom.id,
    name: custom.label ?? custom.id,
    reasoning: custom.capabilities.efforts.length > 0,
    input: custom.capabilities.images ? ['text', 'image'] : ['text'],
    contextWindow: custom.capabilities.contextWindow ?? template.contextWindow,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
}

/** Capabilities of a listed model: its efforts, and images and window when its listing states them (unknown is no). */
function listedCapabilities(model: LlmModelOption): ModelCapabilities {
  return {
    efforts: model.efforts ?? [],
    ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
    ...(model.effortDescriptions ? { effortDescriptions: model.effortDescriptions } : {}),
    ...(model.thinkingOff === false ? { thinkingOff: false as const } : {}),
    ...(model.speeds?.length ? { speeds: [...model.speeds] } : {}),
    images: model.images === true,
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {})
  }
}

/**
 * The instance's models with prefs applied: listed models then custom ones (a custom id that the
 * runtime also lists keeps the listed entry), in the stored order, hidden ones flagged. Listed
 * models get their name in Mousse's one style; a custom model keeps the name its user gave it.
 */
export function modelsWithPrefs(listed: readonly LlmModelOption[], prefs: ModelPrefs): InstanceModel[] {
  const hidden = new Set(prefs.hidden)
  const favorites = new Set(prefs.favorites)
  const entries: InstanceModel[] = []
  const seen = new Set<string>()
  for (const model of listed) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    entries.push({
      id: model.id,
      // A local server's model keeps the name it serves under (`phi3:medium` is not a level of `phi3`).
      label: model.local ? model.label : canonicalModelName(model.label, model.id),
      source: 'catalog',
      capabilities: listedCapabilities(model),
      hidden: hidden.has(model.id),
      favorite: favorites.has(model.id),
      ...(model.older ? { older: true as const } : {}),
      ...(model.oneShot === false ? { oneShot: false as const } : {}),
      ...(model.resolvedId && model.resolvedId !== model.id ? { resolvedId: model.resolvedId } : {}),
      ...(model.local ? { local: model.local } : {})
    })
  }
  // A custom model runs on the transport of the provider's first listed model, so it runs one-shots
  // exactly when that model does (as `visibleProviderOption` lists it).
  const customOneShot = listed[0]?.oneShot === false ? { oneShot: false as const } : {}
  for (const model of prefs.custom) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    entries.push({ id: model.id, label: model.label ?? model.id, source: 'custom', capabilities: model.capabilities, hidden: hidden.has(model.id), favorite: favorites.has(model.id), ...customOneShot })
  }
  if (!prefs.order.length) return entries
  const rank = new Map(prefs.order.map((id, index) => [id, index]))
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (rank.get(a.entry.id) ?? prefs.order.length + a.index) - (rank.get(b.entry.id) ?? prefs.order.length + b.index))
    .map(({ entry }) => entry)
}

/** A picker listing without hidden models, custom models added, in display order. */
export function visibleProviderOption(option: LlmProviderOption, prefs: ModelPrefs): LlmProviderOption {
  const byId = new Map(option.models.map((model) => [model.id, model]))
  // A custom model runs on the transport of the provider's first listed model, so it runs one-shots
  // exactly when that model does.
  const customOneShot = option.models[0]?.oneShot === false ? { oneShot: false as const } : {}
  const models = modelsWithPrefs(option.models, prefs)
    .filter((model) => !model.hidden)
    .map((model) => {
      const listed = byId.get(model.id)
      return listed ? { ...listed, label: model.label } : { id: model.id, label: model.label, ...(model.capabilities.efforts.length ? { efforts: model.capabilities.efforts } : {}), ...customOneShot }
    })
  return { ...option, models }
}
