import { readFileSync } from 'node:fs'
import { UNSAID_VOICE_ABILITY, type VoiceAbility } from '../../../shared/voiceModels'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import { saidVoiceAbility } from './saidVoiceAbility'

/** OpenRouter's two public lists of voice models; its ordinary list leaves these models out. */
const LISTS = ['/audio/transcriptions/models', '/audio/speech/models'] as const
/** Voice models change rarely, and the two lists are large. */
const REFRESH_MS = 60 * 60_000
/** Models that take a whole file of requests and answer hours later. */
const BATCH = /:batch$/

interface ListedVoiceModel {
  id: string
  label: string
  can: VoiceAbility
}

interface CacheFile {
  version: 1
  checkedAt: number
  models: ListedVoiceModel[]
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

/** OpenRouter's voice models, kept on disk so a restart, a lost network or a sign-out does not lose what they can do. */
export class OpenRouterVoices {
  private checkedAt = 0
  private byId: Map<string, ListedVoiceModel> | undefined

  constructor(private readonly path: string) {}

  private load(): Map<string, ListedVoiceModel> {
    if (this.byId) return this.byId
    this.byId = new Map()
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<CacheFile>
      if (saved.version === 1 && Array.isArray(saved.models)) {
        for (const model of saved.models) if (typeof model?.id === 'string' && typeof model.label === 'string' && model.can && typeof model.can === 'object') this.byId.set(model.id, model)
        if (typeof saved.checkedAt === 'number') this.checkedAt = saved.checkedAt
      }
    } catch {
      // No list saved yet, or one that cannot be read: the next refresh writes it.
    }
    return this.byId
  }

  models(): ListedVoiceModel[] {
    return [...this.load().values()]
  }

  /** What a model can do. One that is not listed is still tried, so a choice made earlier fails only if OpenRouter refuses it. */
  can(modelId: string): VoiceAbility {
    if (BATCH.test(modelId)) return {}
    return this.load().get(modelId)?.can ?? UNSAID_VOICE_ABILITY
  }

  /** Reads both lists again when the saved ones are old. A list that cannot be read leaves the saved ones as they are. */
  async refresh(baseUrl: string, signal: AbortSignal, now = Date.now()): Promise<void> {
    const known = this.load()
    if (known.size > 0 && now >= this.checkedAt && now - this.checkedAt < REFRESH_MS) return
    const lists = await Promise.all(
      LISTS.map(async (path) => {
        const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, { headers: { Accept: 'application/json' }, signal })
        if (!response.ok) throw new Error(`OpenRouter's voice models could not be read (HTTP ${response.status})`)
        return readRows(await response.json())
      })
    )
    const next = new Map<string, ListedVoiceModel>()
    for (const model of lists.flat()) next.set(model.id, { ...model, can: { ...next.get(model.id)?.can, ...model.can } })
    if (signal.aborted || next.size === 0) return
    this.byId = next
    this.checkedAt = now
    atomicWriteJsonSync(this.path, { version: 1, checkedAt: now, models: [...next.values()] } satisfies CacheFile)
  }
}
