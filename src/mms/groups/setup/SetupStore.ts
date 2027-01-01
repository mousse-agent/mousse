import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { GroupSetupState } from '../../../shared/groupSetup'
import type { SetupOffers } from './section'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

/** One write as it was sent, so that a repeat after a lost answer or a restart sends the very same one. */
export type SentWrite = { attempt: number; input: unknown }
export type KeptSetup = {
  v: 1
  profile: string
  account: string
  setupId: string
  mousseBotId: string
  /** The plan as the bot proposed it. It is read again each time, so what is shown is always what would run. */
  asked: unknown
  /** The Group's name, and those of its existing channels by key, as the Group had them when this was proposed. */
  groupName: string
  names: Record<string, string>
  /** The plan's bots, by key, that were in that Group already when this was proposed, in the channel the plan names. */
  there: string[]
  createdAt: number
  /** What could be done when its card was written. What can be done later was not on it, so a yes never covers that. Missing: from before this was kept. */
  offers?: Partial<SetupOffers>
  /** What the bot that made the Group was given, once that step is done. Later cards say the same of it, whatever works by then. */
  gave?: { reads: boolean; work: boolean }
  state: GroupSetupState
  /** The digest its owner said yes to. */
  approved?: string
  made: { groupId?: string; memberId?: string; channels: Record<string, string>; bots: Record<string, string> }
  done: string[]
  sent: Record<string, SentWrite>
  /** The step it stopped at. `passing`: nobody refused it, so it may work later. */
  stopped?: { step: string; code: string; passing: boolean }
  /** How often the step it is at was tried without getting further. */
  tries: number
}

const FILE = /^[0-9a-f]{32}\.sealed$/
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const STATES: ReadonlySet<unknown> = new Set(['proposed', 'running', 'stopped', 'done', 'ended'])

const valid = (value: unknown): value is KeptSetup => {
  const kept = value as KeptSetup | null
  return !!kept && kept.v === 1 && [kept.profile, kept.account, kept.setupId, kept.mousseBotId, kept.groupName].every((text) => typeof text === 'string') &&
    STATES.has(kept.state) && !!kept.made?.channels && !!kept.made.bots && Array.isArray(kept.done) && !!kept.sent && !!kept.names && Array.isArray(kept.there) &&
    Number.isFinite(kept.createdAt) && Number.isSafeInteger(kept.tries)
}

/**
 * The setups of this profile, each in a file of its own that only the OS vault opens: a plan can name people and private
 * channels. Without a vault nothing is written, so nothing is set up either.
 */
export class SetupStore {
  constructor(
    private readonly root: string,
    private readonly profile: string,
    private readonly codec: () => SecretCodec
  ) {}

  /** Throws when the folder or the vault can't be read: that is not the same as no setups. */
  load(account: string): KeptSetup[] {
    let names: string[]
    try {
      names = fs.readdirSync(this.root).filter((name) => FILE.test(name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw refusal('storage_unavailable')
    }
    if (!names.length) return []
    const codec = this.vault()
    return names.flatMap((name) => {
      try {
        const [sum, text] = JSON.parse(codec.decrypt(fs.readFileSync(join(this.root, name))) ?? '[]') as string[]
        const kept: unknown = typeof text === 'string' && digest(text) === sum ? JSON.parse(text) : undefined
        if (valid(kept) && kept.profile === this.profile && this.nameOf(kept.setupId) === name) return kept.account === account ? [kept] : []
      } catch {
        // Said below. The file stays where it is.
      }
      console.warn('[groups] a setup kept on this computer can not be read now')
      return []
    })
  }

  save(kept: KeptSetup): void {
    const codec = this.vault()
    try {
      const text = JSON.stringify(kept)
      const sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(join(this.root, this.nameOf(kept.setupId)), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn('[groups] a setup could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
  }

  delete(setupId: string): void {
    try {
      fs.rmSync(join(this.root, this.nameOf(setupId)), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refusal('storage_unavailable')
    }
  }

  private nameOf(setupId: string): string {
    return `${digest(JSON.stringify([this.profile, setupId])).slice(0, 32)}.sealed`
  }

  private vault(): SecretCodec {
    let codec: SecretCodec | undefined
    try {
      codec = this.codec()
    } catch {
      // Answered below, as without one.
    }
    if (!codec?.osProtected?.()) throw refusal('unprotected')
    return codec
  }
}
