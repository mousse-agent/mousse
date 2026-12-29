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

export interface ScheduledRollupsDeps {
  rollups: Pick<ChannelRollups, 'create'>
  /** The model's name for people, while it can be used here. */
  label: (route: ResponderModel) => string | undefined
  /** A folder of its own. */
  root: string
  codec: () => SecretCodec
}

/**
 * How far a schedule's rollups have come. `pending`: the words of the occurrence due at `at`, saved before they are sent,
 * so that every try of it sends the same ones. `posted`: the digest of the last rollup, which the next one leaves out.
 */
type Progress = { through?: string; posted?: string; pending?: { at: string; text: string; through: string } }

export type RollupWords = { text: string } | { nothing: true }

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** The words of scheduled rollups, by schedule. Whether one may be posted, and posting it, is `ChannelSchedules`' part. */
export class ScheduledRollups {
  private readonly over = new AbortController()

  constructor(private readonly deps: ScheduledRollupsDeps) {}

  offers(route: ResponderModel): boolean {
    return this.deps.label(route) !== undefined
  }

  /** Mousse is closing: no model is waited for. */
  stop(): void {
    this.over.abort()
  }

  /** What the occurrence due at `at` posts. Asked again for the same one, it answers with the same words. */
  async words(jobId: string, at: string, request: RollupRequest, names: { channel: string; owner: string }, still: () => boolean): Promise<RollupWords> {
    const progress = this.load(jobId)
    const { pending, posted } = progress
    if (pending?.at === at) return { text: pending.text }
    const label = this.deps.label(request)
    if (label === undefined) throw refusal('model_unavailable')
    // An earlier occurrence may have arrived without a word about it: its rollup is left out as well.
    const own = new Set([posted, pending && digest(pending.text)])
    const rollup = await this.deps.rollups.create(request, this.over.signal, {
      after: progress.through, own: (text) => own.has(digest(text)), still
    })
    if ('nothing' in rollup) return { nothing: true }
    const { messages, partial, through } = rollup
    const covered = `${partial ? 'the newest ' : ''}${messages} ${messages === 1 ? 'message' : 'messages'}`
    // It goes out under its owner's name, so it says first who wrote it.
    const text = `Scheduled summary of #${names.channel}: ${covered}. Written by ${label}, not by ${names.owner}.\n\n${rollup.text}`
    this.save(jobId, { ...progress, pending: { at, text, through } })
    return { text }
  }

  /** The Group has it: the next one goes on after what it covered. */
  sent(jobId: string, at: string): void {
    const { pending } = this.load(jobId)
    if (pending?.at === at) this.save(jobId, { through: pending.through, posted: digest(pending.text) })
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
