import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { modelNameFromId } from '../../../shared/modelNames'
import { SPEECH_PROVIDERS, type SpeechProviderId } from '../../../shared/speechProviders'
import { LISTENS, onlineVoiceAbility, PROVIDER_TTS_MAX_CHARS, savedVoiceAbility, speaks, type VoiceAbility, type VoiceModel } from '../../../shared/voiceModels'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import { pinnedFetch } from '../local/http'
import { voiceNames } from './saidVoiceAbility'
import { builtInIds } from './speechProviders'
import type { VoiceConnection } from './voicePlug'

/** A model as its provider lists it. `can.speak` holds only what the list says: no voices when it names none. */
export interface ListedModel {
  id: string
  label: string
  can: VoiceAbility
}

type Row = Record<string, unknown>
type Found = { id: unknown; label?: unknown; can: VoiceAbility }

interface ModelList {
  url: string
  /**
   * The models Mousse can use as they are: it sends a whole recording and gets back text, or sends text and plays the
   * sound. Only what a row says counts, never what it leaves out. `known` are the ids Mousse offers by itself.
   */
  read(body: unknown, known: ReadonlySet<string>): Found[]
}

/** Models change rarely. A list that could not be read is asked for again at the next refresh. */
const REFRESH_MS = 24 * 60 * 60_000
const READ_TIMEOUT_MS = 20_000
const MAX_MODELS = 200
const MODEL_ID = /^[\w.:/@+-]{1,256}$/

const record = (value: unknown): Row => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {})
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [])

function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error('No list of models')
  return value.map(record)
}

/** Speaks, with voices and limits the list does not say. */
const TALKS: VoiceAbility = { speak: { voices: [] } }

const LISTS: Partial<Record<SpeechProviderId, ModelList>> = {
  'speech-cartesia': {
    url: 'https://api.cartesia.ai/models',
    read: (body) => rows(record(body).data).flatMap((row) => {
      if (row.capability === 'tts') return [{ id: row.id, can: TALKS }]
      return row.capability === 'stt' && strings(row.modes).includes('batch') ? [{ id: row.id, can: LISTENS }] : []
    })
  },
  'speech-deepgram': {
    url: 'https://api.deepgram.com/v1/models',
    read: (body) => {
      const { stt, tts } = record(body)
      // A model has a row per language group; Mousse asks for all of them at once.
      const listens = rows(stt).filter((row) => row.batch === true && row.multilingual === true).map((row) => ({ id: typeof row.canonical_name === 'string' ? row.canonical_name.replace(/-general$/, '') : undefined, can: LISTENS }))
      // A voice is a model of its own there, `aura-2-thalia-en`. Mousse asks for the English ones.
      const voices = new Map<string, string[]>()
      for (const { architecture, canonical_name: model } of rows(tts)) {
        const voice = typeof architecture === 'string' && typeof model === 'string' && model.startsWith(`${architecture}-`) ? /^([a-z]+)-en$/.exec(model.slice(architecture.length + 1))?.[1] : undefined
        if (voice) voices.set(architecture as string, [...(voices.get(architecture as string) ?? []), voice])
      }
      return [...listens, ...Array.from(voices, ([id, names]) => ({ id, can: { speak: { voices: speaks(names).speak!.voices } } }))]
    }
  },
  'speech-elevenlabs': {
    url: 'https://api.elevenlabs.io/v1/models',
    // The list has no flag for transcription, so it adds no listening model.
    read: (body) => rows(body).filter((row) => row.can_do_text_to_speech === true && row.requires_alpha_access !== true).map((row) => {
      const limit = row.maximum_text_length_per_request
      return { id: row.model_id, label: row.name, can: { speak: { voices: [], ...(typeof limit === 'number' && limit >= 1 ? { maxChars: Math.min(Math.floor(limit), PROVIDER_TTS_MAX_CHARS) } : {}) } } }
    })
  },
  'speech-mistral': {
    url: 'https://api.mistral.ai/v1/models',
    read: (body, known) => {
      const listed = rows(record(body).data)
      const ids = new Set(listed.map((row) => row.id))
      return listed.flatMap((row) => {
        // One model is listed under each of its names: kept once, and not beside a name Mousse already offers.
        const other = row.name !== row.id && ids.has(row.name)
        if (row.archived === true || other || strings(row.aliases).some((name) => known.has(name))) return []
        const { audio_transcription: listens, audio_speech: talks } = record(row.capabilities)
        const can = { ...(listens === true ? LISTENS : {}), ...(talks === true ? TALKS : {}) }
        return [{ id: row.id, can }]
      })
    }
  },
  'speech-soniox': {
    url: 'https://api.soniox.com/v1/models',
    read: (body) => rows(record(body).models).filter((row) => row.transcription_mode === 'real_time' && !row.aliased_model_id).map((row) => ({ id: row.id, label: row.name, can: LISTENS }))
  },
  'speech-together': {
    // Its list of models says nothing of voice; this one names each speaking model with its voices.
    url: 'https://api.together.ai/v1/voices',
    read: (body) => rows(record(body).data).flatMap((row) => {
      const names = voiceNames(rows(row.voices).map((voice) => voice.name))
      return names.length > 0 ? [{ id: row.model, can: { speak: { voices: speaks(names).speak!.voices } } }] : []
    })
  },
  'speech-vercel': {
    url: 'https://ai-gateway.vercel.sh/v1/models',
    read: (body) => rows(record(body).data).flatMap((row) => {
      const id = String(row.id)
      const tags = strings(row.tags)
      const maker = id.slice(0, id.indexOf('/'))
      const label = `${SPEECH_PROVIDERS[`speech-${maker}` as SpeechProviderId] ?? modelNameFromId(maker)}: ${String(row.name || modelNameFromId(id))}`
      // A model tagged for a live connection may take nothing else, and the list does not say.
      if (row.type === 'transcription') return tags.includes('websocket-transcription') ? [] : [{ id, label, can: LISTENS }]
      if (row.type !== 'speech') return []
      // The list names no voices, so only makers whose voices Mousse knows. Music and sound effects are "speech" there too.
      if (maker === 'elevenlabs') return tags.every((tag) => tag === 'websocket-speech') ? [{ id, label, can: TALKS }] : []
      return maker === 'openai' ? [{ id, label, can: { speak: onlineVoiceAbility('openai', id.slice(maker.length + 1)).speak } }] : []
    })
  }
}

/** Whether the provider has a list that says which of its models are for speech. */
export const hasModelList = (id: string): id is SpeechProviderId => Object.hasOwn(LISTS, id)

interface SavedList {
  /** Whose key read it (`accountOf`). A provider may give each account other models. */
  account: string
  readAt: number
  models: ListedModel[]
}

interface CacheFile {
  version: 1
  providers: Record<string, SavedList>
}

/** Tells keys apart without keeping one. */
const accountOf = (id: SpeechProviderId, key: string): string => createHash('sha256').update(`${id}\n${key}`).digest('hex').slice(0, 16)

/** The usable rows, each id once; what a list says never brings the key along. */
function clean(found: readonly Found[], key: string): ListedModel[] {
  const models = new Map<string, ListedModel>()
  for (const { id, label, can } of found) {
    if (typeof id !== 'string' || !MODEL_ID.test(id) || id.includes(key) || models.has(id) || !(can.listen || can.speak)) continue
    const name = typeof label === 'string' && !label.includes(key) ? label.trim().slice(0, 200) : ''
    models.set(id, { id, label: name || modelNameFromId(id), can })
  }
  return [...models.values()].slice(0, MAX_MODELS)
}

/** A saved list without its damaged models; with any damaged, it counts as not read, so it is read again. */
function savedList(value: unknown): SavedList | undefined {
  const { account, readAt, models } = record(value)
  if (typeof account !== 'string' || !Array.isArray(models)) return undefined
  const whole = models.map(record).flatMap(({ id, label, can: saved }) => {
    const can = savedVoiceAbility(saved)
    return typeof id === 'string' && typeof label === 'string' && (can.listen || can.speak) ? [{ id, label, can }] : []
  })
  return { account, readAt: typeof readAt === 'number' && whole.length === models.length ? readAt : 0, models: whole }
}

/**
 * The speech models each connected provider lists for its key, kept on disk so a restart or a lost network does not lose
 * them. A list belongs to the key that read it: with another key it is not used, and it is deleted with its key.
 */
export class SpeechModelLists {
  private lists: Map<string, SavedList> | undefined
  /** How the last read went, where it went wrong. */
  private readonly problems = new Map<SpeechProviderId, { account: string; what: 'denied' | 'failed'; at: number }>()
  private readonly reading = new Map<string, Promise<void>>()

  constructor(private readonly path: string, private readonly keyOf: (id: SpeechProviderId) => string | undefined) {}

  private load(): Map<string, SavedList> {
    if (this.lists) return this.lists
    this.lists = new Map()
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<CacheFile>
      if (saved.version === 1) for (const [id, value] of Object.entries(record(saved.providers))) {
        const list = hasModelList(id) ? savedList(value) : undefined
        if (list) this.lists.set(id, list)
      }
    } catch {
      // No list saved yet, or one that cannot be read: the next refresh writes it.
    }
    return this.lists
  }

  /** What belongs to the key saved now. */
  private mine<T extends { account: string }>(id: SpeechProviderId, entry: T | undefined): T | undefined {
    const key = entry && this.keyOf(id)
    return key && entry.account === accountOf(id, key) ? entry : undefined
  }

  models(id: SpeechProviderId): readonly ListedModel[] {
    return this.mine(id, this.load().get(id))?.models ?? []
  }

  /** `denied` when the provider refused this key its list, `failed` when no list came. The models read before stay. */
  state(id: SpeechProviderId): NonNullable<VoiceModel['list']> {
    return this.mine(id, this.problems.get(id))?.what ?? 'ok'
  }

  /** Deletes the list of a key that was replaced or removed. */
  forget(id: SpeechProviderId): void {
    this.problems.delete(id)
    const list = this.load().get(id)
    if (!list || this.mine(id, list)) return
    this.lists!.delete(id)
    this.save()
  }

  /** Reads the provider's list when the one kept is a day old, or at once when `now` is set. One being read is not asked for twice. */
  refresh(id: SpeechProviderId, connection: VoiceConnection, stopped: AbortSignal, now = false): Promise<void> {
    const key = this.keyOf(id)
    if (!key) return Promise.resolve()
    const account = accountOf(id, key)
    const running = `${id} ${account}`
    const before = this.reading.get(running)
    if (before) return before
    const problem = this.mine(id, this.problems.get(id))
    const askedAt = problem?.at ?? this.mine(id, this.load().get(id))?.readAt ?? 0
    const age = Date.now() - askedAt
    if (!now && problem?.what !== 'failed' && age >= 0 && age < REFRESH_MS) return Promise.resolve()
    const reading = this.read(id, key, connection, stopped)
      .catch((): 'failed' => 'failed')
      .then((outcome) => {
        // A key replaced or removed meanwhile takes nothing from a read of the old one.
        if (stopped.aborted || this.keyOf(id) !== key) return
        if (typeof outcome === 'string') {
          this.problems.set(id, { account, what: outcome, at: Date.now() })
          return
        }
        this.problems.delete(id)
        this.load().set(id, { account, readAt: Date.now(), models: outcome })
        this.save()
      })
      .finally(() => this.reading.delete(running))
    this.reading.set(running, reading)
    return reading
  }

  private async read(id: SpeechProviderId, key: string, connection: VoiceConnection, stopped: AbortSignal): Promise<ListedModel[] | 'denied' | 'failed'> {
    const { url, read } = LISTS[id]!
    const get = pinnedFetch({ origin: new URL(url).origin, keyless: false }, connection.fetch)
    const response = await get(url, { headers: { Accept: 'application/json', ...connection.headers }, signal: AbortSignal.any([stopped, AbortSignal.timeout(READ_TIMEOUT_MS)]) })
    if (!response.ok) {
      await response.body?.cancel()
      return response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429 ? 'denied' : 'failed'
    }
    const models = clean(read(await response.json(), builtInIds(id)), key)
    // An empty list is never the whole truth: the models known before stay.
    return models.length > 0 ? models : 'failed'
  }

  private save(): void {
    try {
      atomicWriteJsonSync(this.path, { version: 1, providers: Object.fromEntries(this.load()) } satisfies CacheFile)
    } catch (error) {
      console.warn('The speech model lists could not be saved', { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
