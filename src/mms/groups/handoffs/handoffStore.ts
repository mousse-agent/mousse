import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { HandoffSeat, KeptHandoffRoute } from '../../../shared/groupHandoffs'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

/**
 * What a bot that made the Group goes on with by itself: whose word began it, noted then and never guessed later. `round`:
 * how often it went on since. `ended`: somebody else signed in since, so it is over also once its owner is back. Work
 * without one goes no further than its result.
 */
export type Chain = { by: 'owner' | { id: string; revision: string }; at: number; round: number; ended?: true }

/**
 * Where a message that Mousse posts for a bot comes from. Written before the message is sent, and never changed after but
 * for what is only known later: the reporting lines it went out under and the ID the Group gave it.
 */
export type Origin = {
  /** Of the work, or of the results. */
  id: string
  kind: 'work' | 'result'
  account: string
  groupId: string
  /** Whose words these are. Of results: every bot that was given the work. */
  from: HandoffSeat[]
  to: HandoffSeat
  /** The bots the work went through, the one that gave it last. */
  path: string[]
  /** The owner's message, or that of a schedule of theirs, which it all began with. */
  began: { messageId: string }
  /** The route the owner agreed to. Of results: those they came back on. */
  routes: string[]
  /** The bot that made the Group wrote and sent it on its owner's say (`GroupCreators`), under this version of that. */
  creator?: number
  /** Of that work: whether it answered its owner, or went on with a result (`GroupTurnBegun`). */
  begun?: 'owner' | 'continued'
  /** Of results: that bot may go on with them. */
  chain?: Chain
  /** The version of the reporting lines. */
  reporting?: number
  /** The digest of the exact words, once they are written. */
  words?: string
  messageId?: string
}

/**
 * The task that stands for the work among the shared ones: one for each, made under its ID by the same bot each time, and
 * only once the Group has the message. Work that is dropped before then leaves no task, and no word anywhere.
 * `want`: what it should say by now, and `said` what it says. It is dropped here once it says how the work ended, and
 * kept till then: `missing` has the code that the last try ended with.
 */
export type TaskLink = { id: string; title: string; want: 'working' | 'done' | 'blocked'; note?: string; itemId?: string; said?: 'working'; missing?: string }

/**
 * Work for one bot. `asking`: whoever may allow it is asked. `waiting`: to be posted. `sent`: its answer is awaited.
 * `settled`: it has a result or a reason.
 */
export type Item = {
  id: string
  to: HandoffSeat
  /** Written for that channel alone (`ChannelHandoffs.write`). Absent until then, and gone once it is settled. */
  text?: string
  /** What its task is called once the Group has the message. */
  title?: string
  state: 'asking' | 'waiting' | 'sent' | 'settled'
  /** `to`: a manager by its bot ID, or the owner. It counts for this version of the reporting lines alone. */
  ask?: { to: string; version: number; digest: string; since: number }
  yes?: { by: string; version: number }
  /** Written by the bot that made the Group. It goes only while that bot still is that, under this same version. */
  creator?: number
  /** The message exactly as it is posted, kept before it is sent, so a repeat is the same one. */
  post?: string
  postedAt?: number
  /** The message in the target's channel, once its bot read it. */
  messageId?: string
  /** When something was last heard of it. */
  since?: number
  result?: string
  why?: string
}
/**
 * All that one answer of a bot gave away. `held`: the answer is not posted yet. `open`: results are awaited. `returning`:
 * they are to be posted. `returned`: the bot's own answer to them is awaited, for the work this was a part of (`parent`).
 */
export type Hand = {
  id: string
  from: HandoffSeat
  /** The question it was given away in. Neither its words nor those of the answer are kept. */
  messageId: string
  /** While `held`: the digest of the answer that gave it away, as people read it. Only when that very one is posted does it open. */
  answer?: string
  /** The bots the work went through, this one last. */
  path: string[]
  began: { messageId: string }
  chain?: Chain
  parent?: string
  state: 'held' | 'open' | 'returning' | 'returned'
  items: Item[]
  createdAt: number
  back?: { id: string; post?: string; postedAt?: number; messageId?: string; since?: number
    /** The Group's name, when the bot may not go on with these by itself any more and its owner is to hear of it. */
    limit?: string }
}
export type KeptHandoffs = { v: 1; profile: string; account: string; groupId: string; memberId: string; hands: Hand[]
  routes: KeptHandoffRoute[]
  /** The setup steps that allowed a route. One that runs again brings back nothing its owner took away since. */
  allowed: string[]
  /** The newest ones. A message with a mark and no origin here is nobody's. */
  origins: Origin[]
  tasks: TaskLink[] }

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const FILE = /^[0-9a-f]{32}\.sealed$/

/** What the owner allowed and what is under way, a file for each account and Group that only the OS vault opens. */
export class HandoffStore {
  constructor(private readonly root: string, private readonly profile: string, private readonly codec: () => SecretCodec) {}

  /** Undefined when there is none. Throws when there is one that can't be read now: that is not the same as none. */
  load(account: string, groupId: string): KeptHandoffs | undefined {
    const path = join(this.root, this.nameOf(account, groupId))
    if (!fs.existsSync(path)) return undefined
    const kept = this.read(path)
    if (kept?.account !== account || kept.groupId !== groupId) throw refusal('storage_unavailable')
    return kept
  }

  /** Every Group of the account. One that can't be read is passed over, and stays. */
  all(account: string): KeptHandoffs[] {
    return this.names().flatMap((name) => {
      const kept = this.read(join(this.root, name))
      return kept?.account === account ? [kept] : []
    })
  }

  /** What other accounts have here, as far as it can be read. */
  others(account: string): KeptHandoffs[] {
    return this.names().flatMap((name) => {
      const kept = this.read(join(this.root, name))
      return kept && kept.account !== account ? [kept] : []
    })
  }

  save(kept: KeptHandoffs): void {
    const codec = this.vault()
    if (!codec) throw refusal('unprotected')
    try {
      const text = JSON.stringify(kept)
      const sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(join(this.root, this.nameOf(kept.account, kept.groupId)), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn('[groups] handoffs could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
  }

  /** One that can't be opened goes too. */
  delete(account: string, groupId: string): void {
    fs.rmSync(join(this.root, this.nameOf(account, groupId)), { force: true, maxRetries: 3, retryDelay: 20 })
  }

  /** This profile left the Group: whichever account's they are. */
  deleteGroup(groupId: string): void {
    for (const name of this.names()) {
      const path = join(this.root, name)
      if (this.read(path)?.groupId !== groupId) continue
      fs.rmSync(path, { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
    }
  }

  empty(account: string, groupId: string, memberId: string): KeptHandoffs {
    return { v: 1, profile: this.profile, account, groupId, memberId, routes: [], allowed: [], hands: [], origins: [], tasks: [] }
  }

  private nameOf(account: string, groupId: string): string {
    return `${digest(JSON.stringify([this.profile, account, groupId])).slice(0, 32)}.sealed`
  }

  private read(path: string): KeptHandoffs | undefined {
    try {
      const [sum, text] = JSON.parse(this.vault()?.decrypt(fs.readFileSync(path)) ?? '[]') as string[]
      if (typeof text !== 'string' || digest(text) !== sum) return undefined
      const kept = JSON.parse(text) as KeptHandoffs
      return kept.v === 1 && kept.profile === this.profile &&
        [kept.routes, kept.allowed, kept.hands, kept.origins, kept.tasks].every(Array.isArray) ? kept : undefined
    } catch {
      return undefined
    }
  }

  private names(): string[] {
    try {
      return fs.readdirSync(this.root).filter((name) => FILE.test(name))
    } catch {
      return []
    }
  }

  private vault(): SecretCodec | undefined {
    try {
      const codec = this.codec()
      return codec.osProtected?.() ? codec : undefined
    } catch {
      return undefined
    }
  }
}
