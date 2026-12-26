import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import {
  isPlainInstanceId,
  legacyProviderForInstance,
  piInstanceId,
  piProviderIdOf,
  providerInstanceDisabled,
  providerInstanceUnknown,
  readProviderInstances,
  type ModelOverride,
  type ProviderInstanceConfig,
  type ProviderInstanceMap
} from '../../shared/providerInstances'
import { EXCLUDED_PI_PROVIDER_IDS } from './drivers/pi/supportedProviders'
import type { ProviderAuthService } from '../providers/ProviderAuthService'

/**
 * What a profile stores: `providers.instances` and `providers.removedInstances` (the tombstones).
 */
export interface StoredProviderInstances {
  instances?: unknown
  removed?: unknown
}

/** One write of the instance map: the entries and the tombstones together. */
export interface ProviderInstanceState {
  instances: Record<string, unknown>
  removed: string[]
}

/** Where a profile keeps its instance map. `read` throws when the stored data cannot be read. */
export interface ProviderInstanceStore {
  read(): StoredProviderInstances
  write(state: ProviderInstanceState): void
}

/** The instance store over a profile's config `providers` section (`instances` and the tombstones). */
export function configInstanceStore(config: {
  getProvidersSection(): { instances?: unknown; removedInstances?: unknown }
  updateProvidersSection(partial: { instances: Record<string, unknown>; removedInstances: string[] | undefined }): void
}): ProviderInstanceStore {
  return {
    read: () => {
      const section = config.getProvidersSection()
      return { instances: section.instances, removed: section.removedInstances }
    },
    // One write: the entries and the tombstones never disagree on disk. An older build merges its
    // own writes over this section and keeps `removedInstances` as it is.
    write: ({ instances, removed }) =>
      config.updateProvidersSection({ instances, removedInstances: removed.length ? removed : undefined })
  }
}

export interface ResolvedProviderInstance {
  instanceId: string
  entry: ProviderInstanceConfig
  /** The `llmProvider` name turns on this instance report (pi: the pi-ai provider id). */
  llmProvider: string
}

type PiCatalog = Partial<Pick<ProviderAuthService, 'has'>> & {
  credentials?: { listProviderIds(): string[] }
  models?: { getProviders(): ReadonlyArray<{ id: string }> }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** The stored tombstones, read leniently: anything but a list of non-empty strings is ignored. */
function removedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

let builtinPiProviderIds: ReadonlySet<string> | undefined
function builtinPiProviders(): ReadonlySet<string> {
  builtinPiProviderIds ??= new Set(builtinProviders().map((provider) => provider.id))
  return builtinPiProviderIds
}

/**
 * A profile's provider instances, and resolution of instance ids. An entry exists only because a person added it:
 * a new profile has none. Without a store the map lives in memory (tests, single-process tools).
 *
 * Removed instances are tombstoned (`removedInstances`): a tombstoned id is absent everywhere, even
 * when the stored map still holds an entry for it (an older Mousse seeds one per saved key). That
 * entry is left on disk untouched; only an explicit add (`setEntry` with `revive`) writes a fresh
 * entry and clears the tombstone, in one write.
 */
export class ProviderInstanceService {
  /** Last state read from (or written to) the store; what is served after a failed read. */
  private memory: StoredProviderInstances = {}
  private readError?: string

  constructor(private readonly options: {
    store?: ProviderInstanceStore
    providerAuth?: PiCatalog
  } = {}) {}

  /**
   * The profile's instances, without the removed ones, whatever the stored map holds for them. After a failed read
   * they come from the last successful one, and `storeError()` reports the error.
   */
  list(): ProviderInstanceMap {
    const { stored } = this.readStored()
    const listed = readProviderInstances(stored.instances)
    for (const instanceId of removedIds(stored.removed)) delete listed[instanceId]
    for (const providerId of EXCLUDED_PI_PROVIDER_IDS) delete listed[piInstanceId(providerId)]
    return listed
  }

  /** Whether `instanceId` is turned off on this computer (Settings → Providers). */
  isDisabled(instanceId: string): boolean {
    return this.list()[instanceId]?.enabled === false
  }

  /** Whether `instanceId` was removed from this profile (a tombstone); only an explicit add revives it. */
  isRemoved(instanceId: string): boolean {
    return removedIds(this.readStored().stored.removed).includes(instanceId)
  }

  /**
   * Stores one entry (an added instance, a device toggle, instance config). Fields of the stored
   * entry this version does not know are kept, so an older or newer build reads it unchanged.
   * Throws while the stored map cannot be read: nothing is written over it.
   *
   * A removed (tombstoned) instance takes no entry, except with `revive` (an explicit add): then a
   * fresh entry replaces any stale one and the tombstone goes, in the same write.
   */
  setEntry(instanceId: string, entry: ProviderInstanceConfig, options: { revive?: boolean } = {}): void {
    if (!isPlainInstanceId(instanceId)) throw new Error(`Invalid provider instance id "${instanceId}"`)
    const { stored, readable } = this.readStored()
    if (!readable) throw new Error(this.readError ?? 'The provider instances could not be read')
    const removed = removedIds(stored.removed)
    const tombstoned = removed.includes(instanceId)
    if (tombstoned && !options.revive) throw providerInstanceUnknown(instanceId, `Provider instance "${instanceId}" was removed. Add it again in Settings → Providers.`)
    const instances = isRecord(stored.instances) ? stored.instances : {}
    // An explicit add writes a fresh entry: nothing of a stale one (an older build's re-seed) is kept.
    const previous = options.revive ? undefined : instances[instanceId]
    const next: Record<string, unknown> = { ...(isRecord(previous) ? previous : {}), driver: entry.driver, enabled: entry.enabled }
    if (entry.config && Object.keys(entry.config).length) next.config = { ...entry.config }
    else delete next.config
    this.writeStored({
      instances: { ...instances, [instanceId]: next },
      removed: tombstoned ? removed.filter((id) => id !== instanceId) : removed
    })
  }

  /**
   * Removes an entry and tombstones its id in the same write, so it stays removed: nothing
   * resolves it until it is added again.
   */
  removeEntry(instanceId: string): void {
    const { stored, readable } = this.readStored()
    if (!readable) throw new Error(this.readError ?? 'The provider instances could not be read')
    const removed = removedIds(stored.removed)
    const { [instanceId]: _removed, ...rest } = isRecord(stored.instances) ? stored.instances : {}
    this.writeStored({ instances: rest, removed: removed.includes(instanceId) ? removed : [...removed, instanceId] })
  }

  /** Why the stored instance map could not be read, while that lasts. */
  storeError(): string | undefined {
    return this.readError
  }

  /**
   * The entry for `instanceId`. A `pi:<provider>` id for a known pi-ai provider without a stored
   * entry (no credentials yet) is an implicit enabled pi instance; the pi loop reports the missing
   * credentials itself.
   */
  get(instanceId: string): ProviderInstanceConfig | undefined {
    // A removed instance is unknown: neither a stored entry nor the implicit pi instance stands in.
    if (this.isRemoved(instanceId)) return undefined
    const listed = this.list()[instanceId]
    if (listed) return listed
    const providerId = piProviderIdOf(instanceId)
    return providerId && this.isKnownPiProvider(providerId) ? { driver: 'pi', enabled: true } : undefined
  }

  /**
   * Resolves an instance id; throws `provider_instance_unknown` or `provider_instance_disabled`
   * naming the id. `allowDisabled` is for stopping work already running on an instance.
   */
  resolve(instanceId: string, options: { allowDisabled?: boolean } = {}): ResolvedProviderInstance {
    const entry = this.get(instanceId)
    const llmProvider = entry && legacyProviderForInstance(instanceId, entry)
    // A driver without a legacy name reports `''`; only a pi instance whose id names no provider is unknown.
    if (!entry || llmProvider === undefined) throw providerInstanceUnknown(instanceId)
    if (!entry.enabled && !options.allowDisabled) throw providerInstanceDisabled(instanceId)
    return { instanceId, entry, llmProvider }
  }

  /**
   * A selection arriving from protocol or tool input, as stored: the instance must exist and be
   * enabled, and `llmProvider` is re-derived from it. Throws the instance errors.
   */
  overrideFor(input: Pick<ModelOverride, 'instanceId' | 'model' | 'effort'>): ModelOverride {
    const resolved = this.resolve(input.instanceId?.trim() ?? '')
    const { model, effort } = input
    return { instanceId: resolved.instanceId, llmProvider: resolved.llmProvider, model, ...(effort ? { effort } : {}) }
  }

  /** Normalizes a stored selection and derives its provider name from the selected instance. */
  normalize<T extends ModelOverride>(override: T): T
  normalize<T extends ModelOverride>(override: T | undefined): T | undefined
  normalize<T extends ModelOverride>(override: T | undefined): T | undefined {
    if (!override) return undefined
    const instanceId = typeof override.instanceId === 'string' ? override.instanceId.trim() : ''
    const entry = instanceId ? this.get(instanceId) : undefined
    return { ...override, instanceId, llmProvider: (entry && legacyProviderForInstance(instanceId, entry)) ?? override.llmProvider }
  }

  /** Whether `providerId` names a pi-ai provider: in the catalogue, credentialed, or registered locally. */
  isKnownPiProvider(providerId: string): boolean {
    const auth = this.options.providerAuth
    if (EXCLUDED_PI_PROVIDER_IDS.has(providerId)) return false
    if (builtinPiProviders().has(providerId)) return true
    if (auth?.credentials?.listProviderIds().includes(providerId)) return true
    // The pi loop serves any provider the credential service reports as configured.
    try {
      if (auth?.has?.(providerId)) return true
    } catch {
      /* fall through to the catalog */
    }
    try {
      return auth?.models?.getProviders().some((provider) => provider.id === providerId) ?? false
    } catch {
      return false
    }
  }

  /**
   * The stored state, and whether it was actually read. A failed read is never mistaken for an
   * empty profile: it returns the last successfully read state and must not be written back.
   */
  private readStored(): { stored: StoredProviderInstances; readable: boolean } {
    if (!this.options.store) return { stored: this.memory, readable: true }
    try {
      const stored = this.options.store.read()
      this.readError = undefined
      this.memory = stored
      return { stored, readable: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (this.readError !== message) console.warn('[providers] could not read provider instances; using the last copy read', message)
      this.readError = message
      return { stored: this.memory, readable: false }
    }
  }

  /** Saves a change the caller asked for: when it cannot be saved it throws, and nothing looks changed that is not. */
  private writeStored(state: ProviderInstanceState): void {
    try {
      this.options.store?.write(state)
    } catch (error) {
      console.warn('[providers] could not save provider instances', error instanceof Error ? error.message : String(error))
      throw new Error('Mousse could not save the provider instances')
    }
    this.memory = state
  }
}
