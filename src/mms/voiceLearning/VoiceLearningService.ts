import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeVocabulary } from '../../shared/dictationVocabulary'
import type { LearnedTerm, VoiceLearningChange, VoiceLearningModel, VoiceLearningModelOption, VoiceLearningState } from '../../shared/voiceLearning'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { logWarn } from '../log/diag'
import { oneDay, type Collected } from './conversations'
import { correctionKey, learn, LEARNING_SYSTEM, learningPrompt, readAnswer, type LearnedProfile, type LearningCandidate } from './learn'

const DAY_MS = 86_400_000
const RETRY_MS = 6 * 3_600_000
/** A message this new may still be corrected by the next one: it waits for the next day. */
const SETTLE_MS = 10 * 60_000
/** Nothing runs right after the start. */
const START_DELAY_MS = 5 * 60_000

interface Saved extends LearnedProfile {
  version: 1
  enabled: boolean
  model: VoiceLearningModel | null
  revision: number
  /** When it was last turned on with a model chosen. What was said before is never read. */
  since: string | null
  /** What agents got up to here was read. */
  through: string | null
  /** Threads that could not be read then, and how far each was. */
  behind: Record<string, string>
  /** When the next look at the conversations is due. */
  due: string | null
}

const FRESH: Saved = { version: 1, enabled: false, model: null, revision: 0, since: null, through: null, behind: {}, due: null, terms: [], candidates: [], removed: [] }

export class VoiceLearningRefusal extends Error {
  constructor(readonly code: 'conflict' | 'invalid', message: string, readonly state?: VoiceLearningState) {
    super(message)
    this.name = 'VoiceLearningRefusal'
  }
}

export interface VoiceLearningDeps {
  homeDir: string
  now(): number
  /** The models Labs offers now. */
  models(): VoiceLearningModelOption[]
  /** The conversations that may be read, from where each was read to (`collectConversations`). */
  collect(after: string, behind: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Collected>
  /** One request with no tools to exactly this model. */
  ask(model: VoiceLearningModel, system: string, prompt: string, signal: AbortSignal): Promise<string>
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isTime = (value: unknown): value is string => isText(value) && Number.isFinite(Date.parse(value))

function savedOf(value: unknown): Saved {
  if (!value || typeof value !== 'object' || (value as Saved).version !== 1) throw new Error('Not a Voice Learning file')
  const raw = value as Partial<Saved>
  const model = raw.model
  return {
    version: 1,
    enabled: raw.enabled === true,
    model: model && isText(model.providerId) && isText(model.modelId) ? { providerId: model.providerId, modelId: model.modelId, label: isText(model.label) ? model.label : model.modelId } : null,
    revision: Number.isSafeInteger(raw.revision) && raw.revision! >= 0 ? raw.revision! : 0,
    since: isTime(raw.since) ? raw.since : null,
    through: isTime(raw.through) ? raw.through : null,
    behind: Object.fromEntries(Object.entries(raw.behind ?? {}).filter(([, at]) => isTime(at))),
    due: isTime(raw.due) ? raw.due : null,
    terms: normalizeVocabulary(raw.terms).filter((term) => term.soundsLike.length > 0),
    candidates: (Array.isArray(raw.candidates) ? raw.candidates : []).filter((item): item is LearningCandidate => isText(item?.heard) && isText(item.meant) && Number.isSafeInteger(item.seen) && item.seen > 0),
    removed: (Array.isArray(raw.removed) ? raw.removed : []).filter(isText)
  }
}

/**
 * Voice Learning of one profile (`src/shared/voiceLearning.ts`): its switch, its model and what it learned, in one file
 * of its own. Once a day it sends what was said in voice chat since the last time to the chosen model, and only to that
 * one. Nothing typed or dictated and no agent's reply is sent; the person's own corrections are read here. Off, or with no model, nothing is read or sent; what is said meanwhile is never read later.
 */
export class VoiceLearningService {
  private readonly file: string
  private saved: Saved
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: AbortController | undefined
  private started = false
  /** For the live lists of a paired phone, which asks for the state again when it moves. */
  readonly mark = {
    revision: (): string => String(this.saved.revision),
    onChange: (listener: () => void): (() => void) => this.onChange(listener)
  }

  constructor(private readonly deps: VoiceLearningDeps) {
    this.file = join(deps.homeDir, 'voice-learning.json')
    this.saved = this.read()
  }

  state(): VoiceLearningState {
    const { enabled, model, revision } = this.saved
    return { enabled, model, models: this.deps.models(), revision }
  }

  /** The words voice chat writes: none while Voice Learning is off. */
  activeTerms(): LearnedTerm[] {
    return this.saved.enabled ? this.saved.terms : []
  }

  /** What was learned, for Labs, whether it is on or not. */
  learned(): LearnedTerm[] {
    return this.saved.terms
  }

  set(change: VoiceLearningChange): VoiceLearningState {
    if (change.revision !== this.saved.revision) throw new VoiceLearningRefusal('conflict', 'Voice Learning was changed somewhere else.', this.state())
    let model = this.saved.model
    if (change.model) {
      const { providerId, modelId } = change.model
      const option = this.deps.models().find((each) => each.providerId === providerId && each.modelId === modelId)
      if (!option) throw new VoiceLearningRefusal('invalid', 'That model is not available on this computer.', this.state())
      model = { providerId, modelId, label: option.label }
    }
    const enabled = change.enabled ?? this.saved.enabled
    if (enabled === this.saved.enabled && model?.providerId === this.saved.model?.providerId && model?.modelId === this.saved.model?.modelId) return this.state()
    const was = this.saved.enabled && this.saved.model !== null
    const is = enabled && model !== null
    const now = this.deps.now()
    // What is being asked now was asked under the choice that just changed.
    this.running?.abort()
    this.save({
      ...this.saved,
      enabled,
      model,
      ...(is && !was ? { since: new Date(now).toISOString(), through: new Date(now).toISOString(), behind: {}, due: new Date(now + DAY_MS).toISOString() } : {}),
      ...(is ? {} : { since: null, through: null, behind: {}, due: null })
    })
    return this.state()
  }

  /** The person takes back a learned correction: it is not used again and never learned again. */
  remove(term: string, heard: string): void {
    const key = correctionKey(heard, term)
    const terms = this.saved.terms
      .map((entry) => ({ ...entry, soundsLike: entry.soundsLike.filter((spelling) => correctionKey(spelling, entry.term) !== key) }))
      .filter((entry) => entry.soundsLike.length > 0)
    this.save({ ...this.saved, terms, removed: this.saved.removed.includes(key) ? this.saved.removed : [...this.saved.removed, key] })
  }

  /** Forgets everything learned. The switch, the model and which corrections were removed one by one stay. */
  reset(): void {
    this.running?.abort()
    this.save({ ...this.saved, terms: [], candidates: [] })
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  start(): void {
    this.started = true
    this.schedule(START_DELAY_MS)
  }

  stop(): void {
    this.started = false
    clearTimeout(this.timer)
    this.running?.abort()
  }

  /** Looks at what was said since the last time, when that is due. A failure keeps its place and tries again later. */
  async runDue(): Promise<void> {
    const { enabled, model, since, through: after, behind, due } = this.saved
    const now = this.deps.now()
    if (!enabled || !model || !since || !after || this.running || (due && Date.parse(due) > now)) return
    // Never another model in its place: one that is signed out or gone waits.
    if (!this.deps.models().some((each) => each.providerId === model.providerId && each.modelId === model.modelId)) {
      this.postpone(now + RETRY_MS)
      return
    }
    const run = (this.running = new AbortController())
    let answered = false
    try {
      const settled = new Date(now - SETTLE_MS).toISOString()
      const read = await this.deps.collect(after, behind, run.signal)
      const day = oneDay(read.conversations, since, settled > after ? settled : after)
      if (run.signal.aborted) return
      let answer = '{"corrections":[]}'
      if (day.exchanges.length) {
        answer = await this.deps.ask(model, LEARNING_SYSTEM, learningPrompt(day.exchanges), run.signal)
        answered = true
        // Turned off, moved to another model or reset meanwhile: this answer is not used.
        if (run.signal.aborted) return
      }
      const { terms, candidates, removed } = learn(this.saved, day.corrections, readAnswer(answer), day.exchanges)
      // A full day can end before the place the others reached, in what a thread that was behind still held.
      const through = day.through > after ? day.through : after
      const left = Object.fromEntries(read.conversations.filter((each) => each.after < after && day.through < after).map((each) => [each.id, day.through > each.after ? day.through : each.after]))
      this.save({ ...this.saved, terms, candidates, removed, through, behind: { ...left, ...read.behind }, due: new Date(now + DAY_MS).toISOString() }, JSON.stringify(terms) !== JSON.stringify(this.saved.terms))
    } catch (error) {
      if (run.signal.aborted) return
      logWarn('VoiceLearning', `Could not learn: ${error instanceof Error ? error.name : 'error'}`)
      // The conversations are sent once a day: an answer that made no sense is not asked for again before that.
      this.postpone(now + (answered ? DAY_MS : RETRY_MS))
    } finally {
      if (this.running === run) this.running = undefined
      this.schedule()
    }
  }

  private postpone(until: number): void {
    this.save({ ...this.saved, due: new Date(until).toISOString() }, false)
  }

  private schedule(least = 0): void {
    clearTimeout(this.timer)
    if (!this.started || !this.saved.enabled || !this.saved.model || !this.saved.due) return
    const wait = Math.min(DAY_MS, Math.max(least, Date.parse(this.saved.due) - this.deps.now(), 1_000))
    this.timer = setTimeout(() => void this.runDue().finally(() => this.schedule()), wait)
    this.timer.unref?.()
  }

  private read(): Saved {
    if (!existsSync(this.file)) return FRESH
    try {
      return savedOf(JSON.parse(readFileSync(this.file, 'utf8')))
    } catch {
      // Kept beside, never overwritten. A file that cannot be read turns nothing on.
      logWarn('VoiceLearning', 'The saved file could not be read; Voice Learning is off.')
      try {
        renameSync(this.file, `${this.file}.unreadable`)
      } catch {
        // It stays where it is until the next change is saved.
      }
      // Newer than any revision a phone saw, so a change it still has to send cannot turn this on again.
      const fresh = { ...FRESH, revision: this.deps.now() }
      try {
        atomicWriteJsonSync(this.file, fresh, { mode: 0o600 })
      } catch {
        // A full disk never keeps the profile from starting; the next change saves it.
      }
      return fresh
    }
  }

  /** `seen`: something a window or a phone shows changed, so the revision grows and they are told. */
  private save(next: Saved, seen = true): void {
    const saved = seen ? { ...next, revision: next.revision + 1 } : next
    atomicWriteJsonSync(this.file, saved, { mode: 0o600 })
    this.saved = saved
    this.schedule()
    if (!seen) return
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener's failure never keeps the others from hearing.
      }
    }
  }
}
