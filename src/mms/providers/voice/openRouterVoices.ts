import { readFileSync } from 'node:fs'
import { UNSAID_VOICE_ABILITY, savedVoiceAbility, type VoiceAbility } from '../../../shared/voiceModels'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import { saidVoiceAbility } from './saidVoiceAbility'

/** OpenRouter's two public lists of voice models; its ordinary list leaves these models out. */
const LISTS = ['/audio/transcriptions/models', '/audio/speech/models'] as const
type ListPath = (typeof LISTS)[number]
/** Voice models change rarely, and the two lists are large. */
const REFRESH_MS = 60 * 60_000
const READ_TIMEOUT_MS = 20_000
/** Models that take a whole file of requests and answer hours later. */
const BATCH = /:batch$/

interface ListedVoiceModel {
  id: string
  label: string
  can: VoiceAbility
}

/** One of the two lists as it was last read. */
interface SavedList {
  readAt: number
  models: ListedVoiceModel[]
}

interface CacheFile {
  version: 1
  lists: Partial<Record<ListPath, SavedList>>
}

function readRows(body: unknown): ListedVoiceModel[] {
  const rows = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(rows)) throw new Error('OpenRouter sent no list of voice models')
  return rows.flatMap((row: { id?: unknown; name?: unknown } | null) => {
    const id = row?.id
    if (typeof id !== 'string' || !id || id.length > 256 || BATCH.test(id)) return []
    const can = saidVoiceAbility(row)
    return can?.listen || can?.speak ? [{ id, label: typeof row!.name === 'string' && row!.name.trim() ? row!.name.trim() : id, can }] : []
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

/** OpenRouter's voice models, kept on disk so a restart, a lost network or a sign-out does not lose what they can do. */
export class OpenRouterVoices {
  private lists: CacheFile['lists'] | undefined
  private byId = new Map<string, ListedVoiceModel>()
  private readonly reading = new Map<ListPath, Promise<void>>()

  constructor(private readonly path: string) {}

  private load(): CacheFile['lists'] {
    if (this.lists) return this.lists
    this.lists = {}
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<CacheFile>
      if (saved.version === 1) this.lists = Object.fromEntries(LISTS.map((path) => [path, savedList(saved.lists?.[path])]))
    } catch {
      // No list saved yet, or one that cannot be read: the next refresh writes it.
    }
    this.join()
    return this.lists
  }

  /** One model per id: a model in both lists does both. */
  private join(): void {
    this.byId = new Map()
    for (const path of LISTS) for (const model of this.lists?.[path]?.models ?? []) this.byId.set(model.id, { ...model, can: { ...this.byId.get(model.id)?.can, ...model.can } })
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
   * Reads each list again when its saved one is old, and calls `changed` as soon as one is in: neither waits for the
   * other, which may never answer. A list still being read is not asked for twice. One that cannot be read, or comes
   * back empty, leaves its saved models as they are and is asked again at the next refresh.
   */
  async refresh(baseUrl: string, stopped: AbortSignal, changed: () => void): Promise<void> {
    const saved = this.load()
    const now = Date.now()
    await Promise.all(
      LISTS.map((path) => {
        const readAt = saved[path]?.readAt ?? 0
        if (!this.reading.has(path) && now >= readAt && now - readAt < REFRESH_MS) return undefined
        const reading = this.reading.get(path) ?? this.read(baseUrl, path, stopped, changed).finally(() => this.reading.delete(path))
        this.reading.set(path, reading)
        return reading
      })
    )
  }

  private async read(baseUrl: string, path: ListPath, stopped: AbortSignal, changed: () => void): Promise<void> {
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(READ_TIMEOUT_MS)])
    const readAt = Date.now()
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, { headers: { Accept: 'application/json' }, signal })
      const models = response.ok ? readRows(await response.json()) : []
      if (signal.aborted || models.length === 0) return
      this.lists = { ...this.lists, [path]: { readAt, models } }
    } catch {
      return
    }
    this.join()
    atomicWriteJsonSync(this.path, { version: 1, lists: this.lists } satisfies CacheFile)
    changed()
  }
}
