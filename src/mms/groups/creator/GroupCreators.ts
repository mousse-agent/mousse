import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { GroupCreatorShown } from '../../../shared/groupCreator'
import type { GroupInfo } from '../../../shared/groups'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

export interface GroupCreatorsDeps {
  profileId: string
  /** A folder of its own. */
  root: string
  codec: () => SecretCodec
  /** Whose Groups the client holds now. Undefined while that can't be told. */
  owner: () => string | undefined
  groups: { call(method: 'groups.info', input: { groupId: string }): Promise<GroupInfo> }
  /** Which personal bot this computer runs as that bot of that Group. */
  personal: (groupId: string, botId: string) => string | undefined
  changed: (groupId: string) => void
  /** Whether bots can read other channels in that Group now. Rejects while that can't be told; `waits`: a setup's step goes on once it can. */
  reading?: (groupId: string, waits?: boolean) => Promise<boolean>
  /** Whether bots can give work to other channels here now (`HANDOFFS_ON`). */
  working?: boolean
}
type Creator = { botId: string; mousseBotId: string; memberId: string; since: number; reads?: true; work?: true }
/** `used`: the setup steps that gave it. One that runs again brings back nothing that was ended since. */
type Kept = { v: 1; profile: string; account: string; groupId: string; version: number; creator?: Creator; used: string[] }
/** Whether a bot has it, as checked now. `still` says at any later moment whether that holds: look right before an effect. */
export type CreatorProof = { version: number; still(): boolean; /** Its owner's yes covered reading every channel they can. */ reads?: true }
/** The same, and its owner's yes covered giving work to their bots in other channels too. */
export type CreatorWorkProof = CreatorProof & { work: true }

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Which bot made each Group of this account, with its owner's yes on the setup's card.
 *
 * - Only an approved setup that made the Group gives it, to the bot that proposed that setup, under the ID it got there.
 *   A later card of that bot can add reading to it (`giveReads`), and nothing else.
 *   No bot, tool, window or other computer can give it, and a Group that was there before has none.
 * - It holds only while the person who agreed owns the Group, and the bot is theirs, active and run by this computer.
 * - It is that bot's alone. It passes to no bot it gives work to, and to nobody who asks it something.
 */
export class GroupCreators {
  /** Counts what changed here, so a proof from before it says no. */
  private turn = 0

  constructor(private readonly deps: GroupCreatorsDeps) {}

  /**
   * Whether that bot made that Group and still has its owner's say there. Undefined: it has not. Throws while it can't be
   * told, which is never a yes. Ask only for a turn that the owner's own words began.
   */
  async check(groupId: string, botId: string): Promise<CreatorProof | undefined> {
    const account = this.mine()
    const turn = this.turn
    const kept = this.load(account, groupId)
    const creator = kept?.creator
    if (!creator || creator.botId !== botId) return undefined
    const holds = () => this.turn === turn && this.deps.owner() === account && this.deps.personal(groupId, botId) === creator.mousseBotId
    if (!holds()) return undefined
    const info = await this.deps.groups.call('groups.info', { groupId })
    if (info.groupId !== groupId || info.role !== 'owner' || info.myMemberId !== creator.memberId) return undefined
    if (!info.bots.some((bot) => bot.botId === botId && bot.ownerMemberId === creator.memberId && !bot.inactive)) return undefined
    if (!holds()) return undefined
    return { version: kept.version, still: holds, ...(creator.reads ? { reads: true as const } : {}) }
  }

  /**
   * The same for giving work to other channels, which needs a yes that said so. One from before that was kept apart, or from
   * while no bot could, is none: its owner is asked anew.
   */
  async toGiveWork(groupId: string, botId: string): Promise<CreatorWorkProof | undefined> {
    const proof = await this.check(groupId, botId)
    return proof?.still() && this.load(this.mine(), groupId)?.creator?.work ? { ...proof, work: true } : undefined
  }

  /** Whether that setup step was carried out, also when nobody heard of it and when it was ended since. Throws while it can't be read. */
  carriedOut(account: string, groupId: string, opId: string): boolean {
    return !!this.load(account, groupId)?.used.includes(opId)
  }

  /**
   * `check` for the personal bot that asks for more: whether it is the one that made that Group. A change here meanwhile, also of
   * another Group, says nothing about it, so then it is looked at again. Undefined is a clear no.
   */
  async made(groupId: string, mousseBotId: string): Promise<CreatorProof | undefined> {
    for (let left = 3; left; left--) {
      const turn = this.turn
      const creator = this.load(this.mine(), groupId)?.creator
      if (creator?.mousseBotId !== mousseBotId) return undefined
      const proof = await this.check(groupId, creator.botId)
      if (this.turn === turn) return proof
    }
    throw refusal('cannot_check')
  }

  /**
   * The step of an approved later card: it reads every channel too. Only the bot that still has its owner's say gets it, and
   * only where that works now. The same step again changes nothing, also after its say was ended. It never gives work.
   */
  async giveReads({ account, groupId, mousseBotId, opId }: { account: string; groupId: string; mousseBotId: string; opId: string }, still: () => boolean): Promise<void> {
    const load = () => {
      if (!still() || this.mine() !== account) throw refusal('withdrawn')
      return this.load(account, groupId)
    }
    if (load()?.used.includes(opId)) return
    if (!(await this.deps.reading?.(groupId, true))) throw refusal('not_available')
    const proof = await this.made(groupId, mousseBotId)
    if (!proof) throw refusal('access_denied')
    const kept = load()
    if (!proof.still() || !kept?.creator) throw refusal('withdrawn')
    // Given by another card meanwhile: there is nothing left to give.
    if (!kept.creator.reads) this.save({ ...kept, version: kept.version + 1, creator: { ...kept.creator, reads: true }, used: [...kept.used, opId] })
  }

  /** Whether it is kept as that bot, for what a turn is offered. It allows nothing: `check` does. */
  is(groupId: string, botId: string): boolean {
    const account = this.deps.owner()
    try {
      return account !== undefined && this.load(account, groupId)?.creator?.botId === botId
    } catch {
      return false
    }
  }

  /** The step of an approved setup that made this Group. The same step again changes nothing, also after it was ended. */
  give(input: { account: string; groupId: string; memberId: string; botId: string; mousseBotId: string; opId: string; /** The card said that it reads every channel. */ reads?: boolean; /** And that it gives work to other channels. */ work?: boolean }, still: () => boolean, now = Date.now()): void {
    const { account, groupId, memberId, botId, mousseBotId, opId } = input
    if (!still() || this.mine() !== account) throw refusal('withdrawn')
    const kept = this.load(account, groupId) ?? { v: 1, profile: this.deps.profileId, account, groupId, version: 0, used: [] }
    if (kept.used.includes(opId)) return
    // A Group is made once, so it has one of these at most.
    if (kept.used.length) throw refusal('access_denied')
    this.save({ ...kept, version: kept.version + 1, creator: { botId, mousseBotId, memberId, since: now, ...(input.reads ? { reads: true as const } : {}), ...(input.work ? { work: true as const } : {}) }, used: [opId] })
  }

  get working(): boolean {
    return this.deps.working === true
  }

  /** Not known counts as no. */
  async reading(groupId: string): Promise<boolean> {
    return (await this.deps.reading?.(groupId).catch(() => false)) ?? false
  }

  shown(groupId: string): GroupCreatorShown {
    const account = this.mine()
    try {
      const creator = this.load(account, groupId)?.creator
      return { account, ...(creator ? { creator: { botId: creator.botId, since: creator.since, ...(creator.reads ? { reads: true as const } : {}), ...(creator.work ? { work: true as const } : {}) } } : {}) }
    } catch {
      return { account, unreadable: true }
    }
  }

  /** The owner takes it away. What can't be read is taken away too: its place is kept, so nothing gives it again. */
  end({ groupId, account, botId }: { groupId: string; account: string; botId?: string }): void {
    if (this.mine() !== account) throw refusal('stale_revision')
    let kept: Kept | undefined
    try {
      kept = this.load(account, groupId)
    } catch {
      if (botId !== undefined) throw refusal('storage_unavailable')
      kept = { v: 1, profile: this.deps.profileId, account, groupId, version: 1, used: ['unreadable'] }
    }
    if (!kept) return
    if (kept.creator && kept.creator.botId !== botId) throw refusal('stale_revision')
    const { creator: _, ...rest } = kept
    this.save({ ...rest, version: kept.version + 1 })
  }

  /** The profile left or deleted that Group. */
  left(groupId: string): void {
    const account = this.deps.owner()
    this.turn++
    if (account === undefined) return
    try {
      fs.rmSync(this.fileOf(account, groupId), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.deps.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[groups] who made a Group could not be forgotten')
    }
  }

  private mine(): string {
    const account = this.deps.owner()
    if (account === undefined) throw refusal('unavailable')
    return account
  }

  private fileOf(account: string, groupId: string): string {
    return join(this.deps.root, `${digest(JSON.stringify([this.deps.profileId, account, groupId])).slice(0, 32)}.sealed`)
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

  /** Throws when what is there can't be read: that is not the same as nothing. */
  private load(account: string, groupId: string): Kept | undefined {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(this.fileOf(account, groupId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw refusal('storage_unavailable')
    }
    try {
      const [sum, text] = JSON.parse(this.vault().decrypt(sealed) ?? '[]') as string[]
      const kept = typeof text === 'string' && digest(text) === sum ? JSON.parse(text) as Kept : undefined
      if (kept?.v === 1 && kept.profile === this.deps.profileId && kept.account === account && kept.groupId === groupId &&
          Number.isSafeInteger(kept.version) && Array.isArray(kept.used)) return kept
    } catch {
      // Answered below.
    }
    throw refusal('storage_unavailable')
  }

  private save(kept: Kept): void {
    const codec = this.vault()
    // Whatever becomes of the write, nobody goes on with a proof from before it.
    this.turn++
    try {
      const text = JSON.stringify(kept)
      const sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.deps.root)
      atomicWriteFileSync(this.fileOf(kept.account, kept.groupId), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn('[groups] who made a Group could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
    this.deps.changed(kept.groupId)
  }
}
