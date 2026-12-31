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
import { channelsText, scheduledSummary } from './summaryFormat'

export interface ScheduledRollupsDeps {
  rollups: Pick<ChannelRollups, 'create' | 'across'>
  /** The model's name for people, while it can be used here. */
  label: (route: ResponderModel) => string | undefined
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
type Progress = { through?: Through; last?: Last }
/** `from`: the other channels it was made of. */
type Last = { at: string; from?: readonly string[]; through: Through; text?: string }

export type RollupWords = { text: string } | { nothing: true }
export type RollupNames = { channel: string; owner: string }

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
   * What the occurrence due at `at` posts. Asked again for the same one, it answers with the same words. Whether they may
   * go out is checked anew right before each try (`ChannelSchedules`).
   */
  async words(jobId: string, at: string, request: RollupRequest & { from?: readonly string[] }, names: RollupNames, still: () => boolean): Promise<RollupWords> {
    const progress = this.load(jobId)
    const { last } = progress
    // Words of other channels than it reads now were checked for those, not for these: they are never sent again. Nor are those
    // of an earlier build that has a `draft` beside them: they can tell more than what was said, and nothing checks that now.
    if (last?.at === at && last.text !== undefined && !('draft' in last) && String(last.from) === String(request.from)) return { text: last.text }
    const label = this.deps.label(request)
    if (label === undefined) throw refusal('model_unavailable')
    const { through: before } = progress
    const { from, ...own } = request
    // A schedule that began to read other channels, or its own again, starts over: how far the others came says nothing here.
    if (from) {
      const rollup = await this.deps.rollups.across({ ...own, from }, this.over.signal, { after: typeof before === 'object' ? before : {}, still })
      if ('nothing' in rollup) return { nothing: true }
      const { messages, partial, through } = rollup
      const text = scheduledSummary({ owner: names.owner, channel: channelsText(rollup.channels), messages, partial, model: label, at: new Date(at) }, rollup.text)
      this.save(jobId, { ...progress, last: { at, from, text, through } })
      return { text }
    }
    const rollup = await this.deps.rollups.create(own, this.over.signal, { after: typeof before === 'string' ? before : undefined, still })
    if ('nothing' in rollup) return { nothing: true }
    const { messages, partial, through } = rollup
    const text = scheduledSummary({ ...names, messages, partial, model: label, at: new Date(at) }, rollup.text)
    this.save(jobId, { ...progress, last: { at, text, through } })
    return { text }
  }

  /** The Group took exactly these words: the next one goes on after what they covered. */
  sent(jobId: string, at: string): void {
    const { last } = this.load(jobId)
    if (last?.at === at) this.save(jobId, { through: last.through, last })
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
