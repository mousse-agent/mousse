import { readFileSync } from 'node:fs'
import { UNSAID_VOICE_ABILITY, savedVoiceAbility, type VoiceAbility, type VoicePrices } from '../../../shared/voiceModels'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import { saidVoiceAbility } from './saidVoiceAbility'

/** OpenRouter's two public lists of voice models; its ordinary list leaves these models out. */
const LISTS = ['/audio/transcriptions/models', '/audio/speech/models'] as const
/**
 * The same models with what each costs, which the lists above leave out. It also names the free variant of a model
 * (`<id>:free`), but not which sound files a model gives, so a model is taken from here only when `LISTS` knows it.
 */
const PRICES = { '/audio/transcriptions/models': '/models?output_modalities=transcription', '/audio/speech/models': '/models?output_modalities=speech' } as const
type ListPath = (typeof LISTS)[number]
/** Voice models change rarely, and the lists are large. */
const REFRESH_MS = 60 * 60_000
const READ_TIMEOUT_MS = 20_000
/** Models that take a whole file of requests and answer hours later. */
const BATCH = /:batch$/

interface ListedVoiceModel {
  id: string
  label: string
  can: VoiceAbility
  price?: VoicePrices
}

interface PricedModel {
  id: string
  label: string
  price: number | 'varies'
}

/** One of the lists as it was last read. */
interface SavedList<Model = ListedVoiceModel> {
  readAt: number
  models: Model[]
}

interface CacheFile {
  version: 1
  lists: Partial<Record<ListPath, SavedList>>
  prices?: Partial<Record<ListPath, SavedList<PricedModel>>>
}

const nameOf = (row: { id?: unknown; name?: unknown }): string => (typeof row.name === 'string' && row.name.trim() ? row.name.trim() : String(row.id))

/**
 * A row's price. OpenRouter gives one number for what goes in and one for what comes out, without a unit. Listening is
 * priced per second of sound, but for a few models per hour: a cent or more can only be that, since a second costs far
 * less. Reading aloud is priced per character. A price on what comes out depends on how long the answer gets.
 */
function readPrices(path: ListPath, body: unknown): PricedModel[] {
  const rows = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(rows)) throw new Error('OpenRouter sent no list of prices')
  return rows.flatMap((row: { id?: unknown; name?: unknown; pricing?: { prompt?: unknown; completion?: unknown } | null } | null) => {
    if (typeof row?.id !== 'string' || !row.id || row.id.length > 256) return []
    const [into, out] = [row.pricing?.prompt, row.pricing?.completion].map((value) => (typeof value === 'string' && value.trim() ? Number(value) : typeof value === 'number' ? value : NaN))
    if (!(into! >= 0) || !Number.isFinite(into)) return []
    const price = out! > 0 ? 'varies' : path === '/audio/speech/models' || into! >= 0.01 ? into! : into! * 3600
    return [{ id: row.id, label: nameOf(row), price }]
  })
}

function readRows(body: unknown): ListedVoiceModel[] {
  const rows = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(rows)) throw new Error('OpenRouter sent no list of voice models')
  return rows.flatMap((row: { id?: unknown; name?: unknown } | null) => {
    const id = row?.id
    if (typeof id !== 'string' || !id || id.length > 256 || BATCH.test(id)) return []
    const can = saidVoiceAbility(row)
    return can?.listen || can?.speak ? [{ id, label: nameOf(row!), can }] : []
  })
}

/** A saved list without its damaged models; with any damaged, it counts as not read, so it is read again. */
function savedList(value: unknown): SavedList {
  const { readAt, models } = (value ?? {}) as { readAt?: unknown; models?: unknown }
  const rows: unknown[] = Array.isArray(models) ? models : []
  const whole = rows.flatMap((row) => {
    const { id, label, can: saved } = (row ?? {}) as { id?: unknown; label?: unknown; can?: unknown }
    const can = savedVoiceAbility(saved)
    return typeof id === 'string' && typeof label === 'string' && (can.listen || can.speak) ? [{ id, label, can }] : []
  })
  return { readAt: typeof readAt === 'number' && whole.length === rows.length ? readAt : 0, models: whole }
}

/** Saved prices; a damaged one is left out, and the list is then read again. */
function savedPrices(value: unknown): SavedList<PricedModel> {
  const { readAt, models } = (value ?? {}) as { readAt?: unknown; models?: unknown }
  const rows: unknown[] = Array.isArray(models) ? models : []
  const whole = rows.flatMap((row) => {
    const { id, label, price } = (row ?? {}) as Partial<Record<keyof PricedModel, unknown>>
    return typeof id === 'string' && typeof label === 'string' && (price === 'varies' || (typeof price === 'number' && price >= 0)) ? [{ id, label, price: price as PricedModel['price'] }] : []
  })
  return { readAt: typeof readAt === 'number' && whole.length === rows.length ? readAt : 0, models: whole }
}

/** OpenRouter's voice models, kept on disk so a restart, a lost network or a sign-out does not lose what they can do. */
export class OpenRouterVoices {
  private lists: CacheFile['lists'] | undefined
  private prices: NonNullable<CacheFile['prices']> = {}
  private byId = new Map<string, ListedVoiceModel>()
  private readonly reading = new Map<string, Promise<void>>()
  private readonly failing = new Set<string>()

  constructor(private readonly path: string) {}

  private load(): CacheFile['lists'] {
    if (this.lists) return this.lists
    this.lists = {}
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<CacheFile>
      if (saved.version === 1) this.lists = Object.fromEntries(LISTS.map((path) => [path, savedList(saved.lists?.[path])]))
      if (saved.version === 1) this.prices = Object.fromEntries(LISTS.map((path) => [path, savedPrices(saved.prices?.[path])]))
    } catch {
      // No list saved yet, or one that cannot be read: the next refresh writes it.
    }
    this.join()
    return this.lists
  }

  /** One model per id: a model in both lists does both. A priced variant (`<id>:free`) does what its model does. */
  private join(): void {
    this.byId = new Map()
    for (const path of LISTS) for (const model of this.lists?.[path]?.models ?? []) this.byId.set(model.id, { ...model, can: { ...this.byId.get(model.id)?.can, ...model.can } })
    for (const path of LISTS) {
      const what = path === '/audio/speech/models' ? 'speak' : 'listen'
      for (const { id, label, price } of this.prices[path]?.models ?? []) {
        const known = this.byId.get(id)
        const can = known?.can ?? { [what]: this.byId.get(id.replace(/:[^:/]*$/, ''))?.can[what] }
        if (can[what]) this.byId.set(id, { id, label: known?.label ?? label, can, price: { ...known?.price, [what]: price } })
      }
    }
  }

  /** Whether the last read of a list of models failed; the models read before stay. */
  get failed(): boolean {
    return LISTS.some((path) => this.failing.has(path))
  }

  models(): ListedVoiceModel[] {
    this.load()
    return [...this.byId.values()]
  }

  /** What a model can do. One that is not listed is still tried, so a choice made earlier fails only if OpenRouter refuses it. */
  can(modelId: string): VoiceAbility {
    if (BATCH.test(modelId)) return {}
    this.load()
    return this.byId.get(modelId)?.can ?? UNSAID_VOICE_ABILITY
  }

  /**
   * Reads each list again when its saved one is old, and calls `changed` as soon as one is in: none waits for another,
   * which may never answer. A list still being read is not asked for twice. One that cannot be read, or comes back
   * empty, leaves its saved models as they are and is asked again at the next refresh. With `force`, none is too new.
   */
  async refresh(baseUrl: string, stopped: AbortSignal, changed: () => void, force = false): Promise<void> {
    const saved = this.load()
    const now = Date.now()
    const again = (path: string, list: { readAt: number } | undefined, keep: (body: unknown, readAt: number) => boolean): Promise<void> | undefined => {
      const readAt = list?.readAt ?? 0
      if (!force && !this.reading.has(path) && now >= readAt && now - readAt < REFRESH_MS) return undefined
      const reading = this.reading.get(path) ?? this.read(baseUrl, path, stopped, keep, changed).finally(() => this.reading.delete(path))
      this.reading.set(path, reading)
      return reading
    }
    await Promise.all([
      ...LISTS.map((path) =>
        again(path, saved[path], (body, readAt) => {
          const models = readRows(body)
          if (models.length > 0) this.lists = { ...this.lists, [path]: { readAt, models } }
          return models.length > 0
        })
      ),
      ...LISTS.map((path) =>
        again(PRICES[path], this.prices[path], (body, readAt) => {
          const models = readPrices(path, body)
          if (models.length > 0) this.prices = { ...this.prices, [path]: { readAt, models } }
          return models.length > 0
        })
      )
    ])
  }

  private async read(baseUrl: string, path: string, stopped: AbortSignal, keep: (body: unknown, readAt: number) => boolean, changed: () => void): Promise<void> {
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(READ_TIMEOUT_MS)])
    const readAt = Date.now()
    let kept = false
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, { headers: { Accept: 'application/json' }, signal })
      const body: unknown = response.ok ? await response.json() : undefined
      kept = !signal.aborted && response.ok && keep(body, readAt)
    } catch {
      // No answer, or one that is not a list.
    }
    if (!kept) {
      this.failing.add(path)
      return
    }
    this.failing.delete(path)
    this.join()
    // Told first: the list is offered from now on, also when it cannot be kept.
    changed()
    try {
      atomicWriteJsonSync(this.path, { version: 1, lists: this.lists ?? {}, prices: this.prices } satisfies CacheFile)
    } catch (error) {
      console.warn("OpenRouter's voice models could not be saved", { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
