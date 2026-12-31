import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { ResponderModel } from '../../../shared/groupResponders'
import type { RollupRequest } from '../../../shared/groupRollups'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'
import type { ChannelRollups } from './ChannelRollups'
import { gapText, newItems, readGap, TASKS_UNREAD, tasksText, type RollupItems, type rollupTasks, type ToldGap, type ToldItems } from './rollupTasks'
import { channelsText, scheduledSummary } from './summaryFormat'

export interface ScheduledRollupsDeps {
  rollups: Pick<ChannelRollups, 'create' | 'across'>
  /** The model's name for people, while it can be used here. */
  label: (route: ResponderModel) => string | undefined
  /** The targets and tasks of the channels a summary goes up from. Without it none are told. */
  tasks?: ReturnType<typeof rollupTasks>
  /** Which of these channels have work that was handed over and has no up-to-date task. Throws while that can't be read. */
  missing?: (groupId: string, channelIds: string[]) => string[]
  /** A folder of its own. */
  root: string
  codec: () => SecretCodec
}

/**
 * How far a schedule's rollups have come: of its own channel, or of each channel it reads for this one. `through` moves only when the Group took the words that cover up to there.
 * `last`: the words of the latest occurrence, saved before they are sent, so that every try of it sends the same ones.
 * They stay when they were posted, as Mousse can stop before the scheduler noted the run and then run it again. The next
 * occurrence replaces them, so one text is kept at most.
 */
type Through = string | Record<string, string>
type Progress = { through?: Through; tasks?: ToldItems; gap?: ToldGap; last?: Last }
/**
 * A summary of other channels has a `draft` first: what the model wrote. Its `text` is made from that and the targets and
 * tasks right before it goes out, and is then the one that every try sends. `shown`: the items in it. `cut`: it is not
 * what an earlier try sent, as that one told of something that may not be told any more. `from`: the channels it was made of.
 */
type Last = { at: string; from?: readonly string[]; through: Through; text?: string; draft?: Draft; told?: ToldItems; gap?: ToldGap; shown?: string[]; cut?: true }
type Draft = { channels: string[]; messages: number; partial?: true; model: string; body: string }

export type RollupWords = { text: string } | { nothing: true }
/** `sources`: the names of the channels it reads. `quiet`: words that address nobody. */
export type RollupNames = { channel: string; owner: string; sources: Readonly<Record<string, string>>; quiet: (text: string) => string }
/** What a message holds, less the heading and the last line. */
const MOST_BYTES = 14 * 1024
const TASKS_BYTES = 6 * 1024
/** The state of the tasks can't be told now, which may pass. */
const PASSING = new Set<unknown>(['unavailable', 'cannot_check', 'offline', 'disconnected', 'timeout', 'peer_offline'])

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** The words of scheduled rollups, by schedule. Whether one may be posted, and posting it, is `ChannelSchedules`' part. */
export class ScheduledRollups {
  private readonly over = new AbortController()

  constructor(private readonly deps: ScheduledRollupsDeps) {}

  offers(route: ResponderModel): boolean {
    return this.name(route) !== undefined
  }

  name(route: ResponderModel): string | undefined {
    return this.deps.label(route)
  }

  /** Mousse is closing: no model is waited for. */
  stop(): void {
    this.over.abort()
  }

  /**
   * What the occurrence due at `at` posts. Asked again for the same one, it answers with the same words. Of a summary of
   * other channels it only makes the draft: `ready` gives its words.
   */
  async words(jobId: string, at: string, request: RollupRequest & { from?: readonly string[] }, names: Pick<RollupNames, 'channel' | 'owner'>, still: () => boolean): Promise<RollupWords | { drafted: true }> {
    const progress = this.load(jobId)
    // Words of other channels than it reads now were checked for those, not for these: they are never sent again.
    if (progress.last?.at === at && String(progress.last.from) === String(request.from)) {
      const { draft, text } = progress.last
      if (draft) return { drafted: true }
      if (text !== undefined) return { text }
    }
    const label = this.deps.label(request)
    if (label === undefined) throw refusal('model_unavailable')
    const { through: before } = progress
    const { from, ...own } = request
    // A schedule that began to read other channels, or its own again, starts over: how far the others came says nothing here.
    if (from) {
      const rollup = await this.deps.rollups.across({ ...own, from }, this.over.signal, { after: typeof before === 'object' ? before : {}, still })
      const { through } = rollup
      // Without a new message there can still be news of a task.
      const draft: Draft = 'nothing' in rollup
        ? { channels: [], messages: 0, model: label, body: '' }
        : { channels: rollup.channels, messages: rollup.messages, model: label, body: rollup.text, ...(rollup.partial ? { partial: true as const } : {}) }
      this.save(jobId, { ...progress, last: { at, from, through, draft } })
      return { drafted: true }
    }
    const rollup = await this.deps.rollups.create(own, this.over.signal, { after: typeof before === 'string' ? before : undefined, still })
    if ('nothing' in rollup) return { nothing: true }
    const { messages, partial, through } = rollup
    const text = scheduledSummary({ ...names, messages, partial, model: label, at: new Date(at) }, rollup.text)
    this.save(jobId, { ...progress, last: { at, text, through } })
    return { text }
  }

  /**
   * The words of a drafted summary, asked for right before each try to send them. The targets and tasks are read then, with
   * the rights of that moment. Words that may have gone out already stay the same for as long as all they tell may be told;
   * after that they are never sent again, and new ones are made from what may. Every reader of the channel was found to
   * read each of `from` just before, and the Group takes the words only as it was then.
   */
  async ready(jobId: string, at: string, { groupId, channelId, from }: { groupId: string; channelId: string; from: readonly string[] }, names: RollupNames): Promise<RollupWords> {
    const progress = this.load(jobId)
    const { last } = progress
    if (last?.at !== at || !last.draft || String(last.from) !== String(from)) throw refusal('storage_unavailable')
    const { draft, text: before, shown = [] } = last
    if (before !== undefined && !shown.length) return { text: before }
    // Before the tasks: what gets its task in between is then told twice rather than not at all.
    const gap = readGap(() => this.deps.missing?.(groupId, [...from]) ?? [], from, progress.gap)
    let now: RollupItems | undefined
    let unread = false
    try {
      now = await this.deps.tasks?.(groupId, channelId, from)
    } catch (error) {
      // Not knowing is not the same as nothing new: it is said, or the whole summary waits.
      if (!PASSING.has((error as { code?: unknown } | null)?.code)) throw error
      if (before !== undefined || !draft.body) throw refusal('unavailable')
      unread = true
    }
    const readable = new Set(now?.items.map((item) => item.itemId))
    if (before !== undefined && shown.every((itemId) => readable.has(itemId))) return { text: before }
    const room = Math.min(TASKS_BYTES, MOST_BYTES - Buffer.byteLength(draft.body))
    const tasks = unread ? TASKS_UNREAD : now ? names.quiet(tasksText(now, progress.tasks, names.sources, room)) : ''
    // Missing work alone is no news.
    if (!draft.body && !tasks) return { nothing: true }
    const news = now && tasks ? newItems(now, progress.tasks) : []
    const channels = draft.channels.length ? draft.channels : [...new Set(news.map((item) => names.sources[item.channelId] ?? names.channel))]
    const { messages, partial } = draft
    const text = scheduledSummary(
      { owner: names.owner, channel: channelsText(channels), messages, partial, model: draft.body ? draft.model : 'Mousse', at: new Date(at) },
      [draft.body, tasks, gapText(gap, progress.gap, names.sources)].filter(Boolean).join('\n\n')
    )
    this.save(jobId, {
      ...progress,
      last: {
        at, from, through: last.through, draft, text, gap,
        // Every item that was read counts as shown: the count of those that did not fit tells of them too.
        ...(now && tasks ? { told: { version: now.version, channels: [...new Set(now.items.map((item) => item.channelId))] }, shown: now.items.map((item) => item.itemId) } : {}),
        ...(before === undefined ? {} : { cut: true as const })
      }
    })
    return { text }
  }

  /**
   * The Group took exactly these words: the next one goes on after what they covered. `earlier`: it had words of an earlier
   * try instead. They covered the same messages, but which tasks they told of is not known, so those come again.
   */
  sent(jobId: string, at: string, earlier = false): void {
    const { last, tasks, gap: before } = this.load(jobId)
    if (last?.at !== at) return
    const told = earlier ? tasks : last.told ?? tasks
    const gap = earlier ? before : last.gap ?? before
    this.save(jobId, { through: last.through, ...(told ? { tasks: told } : {}), ...(gap ? { gap } : {}), last })
  }

  /** Whether an earlier try of this occurrence sent other words of the same draft. */
  cut(jobId: string, at: string): boolean {
    const { last } = this.load(jobId)
    return last?.at === at && last.cut === true
  }

  forget(jobId: string): void {
    try {
      fs.rmSync(this.fileOf(jobId), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.deps.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn('[groups] a kept rollup could not be deleted', { code: (error as NodeJS.ErrnoException).code })
    }
  }

  private fileOf(jobId: string): string {
    return join(this.deps.root, `${digest(jobId).slice(0, 32)}.sealed`)
  }

  private vault(): SecretCodec {
    let codec: SecretCodec | undefined
    try {
      codec = this.deps.codec()
    } catch {
      // Answered below, as without one.
    }
    if (!codec?.osProtected?.()) throw refusal('unprotected')
    return codec
  }

  /** Throws when what is there can't be read: starting over could post the same occurrence with other words. */
  private load(jobId: string): Progress {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(this.fileOf(jobId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw refusal('storage_unavailable')
    }
    try {
      const kept = JSON.parse(this.vault().decrypt(sealed) ?? '') as { jobId: string; progress: Progress }
      if (kept.jobId === jobId) return kept.progress
    } catch {
      // Answered below.
    }
    throw refusal('storage_unavailable')
  }

  private save(jobId: string, progress: Progress): void {
    const sealed = this.vault().encrypt(JSON.stringify({ jobId, progress }))
    if (!sealed) throw refusal('unprotected')
    try {
      ensurePrivateDirectory(this.deps.root)
      atomicWriteFileSync(this.fileOf(jobId), sealed, { mode: 0o600 })
    } catch {
      throw refusal('storage_unavailable')
    }
  }
}
