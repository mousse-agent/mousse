import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { CREATOR_POWERS, CREATOR_TURNS, decideReporting, managersOf, reportingBounds, seatOf, type GroupReportingCalls, type ReportingAsk, type ReportingAuthority, type ReportingBounds, type ReportingCopy, type ReportingLimits, type ReportingLines as Lines, type ReportingPermit, type ReportingQuestion, type ReportingSeat } from '../../../shared/groupReporting'
import type { ChannelInfo, GroupInfo } from '../../../shared/groups'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'
import type { CreatorProof } from '../creator/GroupCreators'
import type { GroupService } from '../GroupService'
import type { ReportingOnServer } from './ReportingOnServer'
import { cleanCopy, cleanSeats, ID, ReportingStore, type KeptCopies, type KeptLines } from './reportingStore'

export interface ReportingLinesDeps {
  groups: Pick<GroupService, 'call'>
  /** A folder of its own. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  codec: () => SecretCodec
  /** Whether that bot made the Group and has its owner's say there (`GroupCreators.check`). A throw is no yes. */
  creator?: (groupId: string, botId: string) => Promise<CreatorProof | undefined>
  /** The bots this computer runs in that Group, also offline. */
  here: (groupId: string) => string[]
  /** What the Group's server holds the bots to (`ReportingOnServer`). Throws while that can't be read. */
  server?: Pick<ReportingOnServer, 'limits' | 'state' | 'reset'>
  /** The lines of that Group are others now: what bots do under the old ones ends. `here`: they were changed on this computer. */
  changed?: (groupId: string, here: boolean) => void
}

export type ReportingChange = {
  groupId: string
  memberId: string
  account: string
  /** Stands for this one change: repeated after a lost answer, it is made once. */
  opId: string
  /** The version the owner was shown. 0: there were none. */
  expectedVersion: number
  /** All of them. None takes the lines away. */
  seats: ReportingSeat[]
}

/** Reads of a Group that changes meanwhile. */
const READS = 3

/**
 * The reporting lines of this person's bots in each Group, kept on this computer.
 *
 * - Only `save` adds to them, and only while the owner's yes to exactly these seats holds. It is on no protocol method and
 *   in no tool, so a bot can't give itself or another one anything. The owner's window can take them away (`remove`).
 * - Every seat is a bot of this owner that is in its channel now, read from the Group when the lines are saved and again
 *   for each decision.
 * - A Group without lines, or a bot without a seat, has no authority here.
 * - What another of the owner's computers keeps comes in as a copy (`learned`). It only holds bots back: `permit` never
 *   looks at it, so a bot has powers only where its owner approved them on the computer that runs it.
 * - The bot that made the Group for its owner has their say (`creator`) in a turn that their own words began, whatever its
 *   seat. It is asked for each decision, kept nowhere here and passes to no other bot. When it ends, the seat counts.
 * - A bot that loses its seat stays held (`ReportingLines.held`): no change here, and no removal, lets one do more.
 */
export class ReportingLines implements ReportingAuthority {
  private readonly store: ReportingStore
  /** What the disk says, by account and Group. */
  private readonly known = new Map<string, KeptLines | undefined>()
  private readonly copies = new Map<string, KeptCopies | undefined>()

  constructor(private readonly deps: ReportingLinesDeps) {
    this.store = new ReportingStore(deps.root, deps.profileId, deps.codec)
  }

  /** The lines now. Undefined when there are none. Throws while they can't be read: that is not the same. */
  of(groupId: string): Lines | undefined {
    const kept = this.kept(this.mine(), groupId)
    return kept?.seats.length ? structuredClone(linesOf(kept)) : undefined
  }

  /** What holds the bots of that Group to their lines. Undefined where none were ever set. Throws like `of`. */
  bounds(groupId: string): ReportingBounds | undefined {
    const account = this.mine()
    const kept = this.kept(account, groupId)
    const copies = this.copied(account, groupId)
    const limits = this.deps.server?.limits(groupId) ?? {}
    if (!kept && !copies && !Object.keys(limits).length) return undefined
    const version = createHash('sha256').update(JSON.stringify([kept?.version ?? 0, copies?.copies ?? {}, limits])).digest('hex')
    return reportingBounds(kept && linesOf(kept), Object.values(copies?.copies ?? {}), version, limits)
  }

  /** What the server is to hold the bots to that were given a place, or lost one, on this computer. */
  wanted(groupId: string): { version: number; limits: ReportingLimits } {
    const kept = this.kept(this.mine(), groupId)
    if (!kept) return { version: 0, limits: {} }
    const { mayAsk } = reportingBounds(linesOf(kept))
    const bots = [...kept.seats.map(({ botId }) => botId), ...(kept.held ?? [])]
    return { version: kept.version, limits: Object.fromEntries(bots.map((botId) => [botId, [...(mayAsk(botId) ?? [])].sort()])) }
  }

  /** What another of the owner's computers is told: only what was set here, never what it learned itself. */
  told(groupId: string): ReportingCopy {
    const kept = this.kept(this.mine(), groupId)
    return structuredClone({ seats: kept?.seats ?? [], held: kept?.held ?? [] })
  }

  /**
   * What that computer keeps of the Group now. A bot that it named before and leaves out stays held: a computer that was
   * set up anew, or is not the owner's any more, frees no bot.
   */
  learned(account: string, groupId: string, device: string, said: unknown): void {
    const copy = cleanCopy(said)
    if (!copy || !device || this.mine() !== account) throw refusal('cannot_check')
    const kept = this.copied(account, groupId)
    const old = kept?.copies[device]
    const next: ReportingCopy = { seats: copy.seats, held: heldAfter({ seats: old?.seats ?? [], held: [...(old?.held ?? []), ...copy.held] }, copy.seats) }
    if (isDeepStrictEqual(next, old) || (!old && !next.seats.length && !next.held.length)) return
    this.writeCopies({ v: 1, profile: this.deps.profileId, account, groupId, copies: { ...kept?.copies, [device]: next } })
    this.deps.changed?.(groupId, false)
  }

  /** The version a change must name. It goes on after the lines were taken away. */
  version(groupId: string): number {
    return this.kept(this.mine(), groupId)?.version ?? 0
  }

  /** `approved`: whether the owner's yes to this very change still holds. */
  async save(change: ReportingChange, approved: () => boolean): Promise<Lines> {
    const { groupId, memberId, account, opId, expectedVersion } = change
    const seats = cleanSeats(change.seats)
    if (!seats || !ID.test(groupId) || !ID.test(memberId) || !opId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
      throw refusal('invalid_params')
    const request = createHash('sha256').update(JSON.stringify([memberId, seats])).digest('hex')
    const before = () => {
      if (this.mine() !== account) throw refusal('unavailable')
      const kept = this.kept(account, groupId)
      if (kept?.opId === opId) {
        if (kept.request !== request) throw refusal('id_conflict')
        return { done: linesOf(kept) }
      }
      if ((kept?.version ?? 0) !== expectedVersion) throw refusal('stale_revision')
      if (!approved()) throw refusal('unavailable')
      return undefined
    }
    const done = before()?.done
    if (done) return structuredClone(done)
    if (seats.length) {
      const working = await this.working({ groupId, memberId }, seats)
      if (!seats.every(({ botId }) => working.has(botId))) throw refusal('not_available')
      // Another change, sign-in or a withdrawn yes can have come while the Group was read.
      const made = before()?.done
      if (made) return structuredClone(made)
    }
    const next: KeptLines = { v: 1, profile: this.deps.profileId, account, groupId, memberId, version: expectedVersion + 1, seats, held: heldAfter(this.kept(account, groupId), seats), opId, request }
    this.write(next)
    return structuredClone(linesOf(next))
  }

  /** For the owner's window. Asks the Group nothing. */
  shown(groupId: string): GroupReportingCalls['groups.reporting.read'][1] {
    const account = this.deps.owner()
    if (!account) return {}
    try {
      const lines = this.of(groupId)
      const held = this.kept(account, groupId)?.held ?? []
      const copies = Object.values(this.copied(account, groupId)?.copies ?? {})
      const server = this.deps.server?.state(groupId)
      return {
        account, ...(lines ? { lines } : {}), ...(held.length ? { held: [...held] } : {}),
        ...(copies.some((copy) => copy.seats.length || copy.held.length) ? { elsewhere: true } : {}),
        ...(server && (lines || held.length) ? { server } : {})
      }
    } catch {
      return { account, unreadable: true }
    }
  }

  /**
   * The owner takes the lines away, also offline. It only narrows, so it needs no approval but their press. Lines that
   * can't be opened go too: while they are there, the owner's bots answer nobody. As nothing says which bots they named,
   * every one that runs here is held then.
   */
  remove({ groupId, account, version }: GroupReportingCalls['groups.reporting.remove'][0]): Record<string, never> {
    // Shown to one account, never taken from another.
    if (this.mine() !== account) throw refusal('stale_revision')
    let kept: KeptLines | undefined
    try {
      kept = this.kept(account, groupId)
      this.copied(account, groupId)
      this.deps.server?.limits(groupId)
    } catch (error) {
      if (version !== undefined) throw error
      const next = (kept?.version ?? 0) + 1
      const held = heldAfter({ seats: kept?.seats ?? [], held: [...(kept?.held ?? []), ...this.deps.here(groupId)] }, [])
      const whose = { v: 1 as const, profile: this.deps.profileId, account, groupId }
      // Held first: the copies go only once every bot here is.
      this.write({ ...whose, memberId: kept?.memberId ?? '', version: next, seats: [], held, opId: `removed-${next}`, request: '' })
      if (!this.readable(account, groupId)) {
        this.writeCopies({ ...whose, copies: {} })
        this.deps.changed?.(groupId, true)
      }
      this.deps.server?.reset(groupId)
      return {}
    }
    if (!kept?.seats.length) return {}
    if (kept.version !== version) throw refusal('stale_revision')
    this.write({ ...kept, version: kept.version + 1, seats: [], held: heldAfter(kept, []), opId: `removed-${kept.version + 1}`, request: '' })
    return {}
  }

  private write(next: KeptLines): void {
    this.store.save(next)
    this.known.set(keyOf(next.account, next.groupId), next)
    this.deps.changed?.(next.groupId, true)
  }

  private writeCopies(next: KeptCopies): void {
    this.store.saveCopies(next)
    this.copies.set(keyOf(next.account, next.groupId), next)
  }

  private readable(account: string, groupId: string): boolean {
    try {
      this.copied(account, groupId)
      return true
    } catch {
      return false
    }
  }

  /** Whether a bot may do this by itself now. Rejects when that can't be checked: nothing is done then. */
  async permit({ groupId, begun, ...ask }: ReportingQuestion): Promise<ReportingPermit> {
    const account = this.mine()
    const kept = this.kept(account, groupId)
    if (begun && CREATOR_TURNS.has(begun.by) && CREATOR_POWERS.has(ask.power)) {
      const say = await this.creatorSay(account, groupId, ask, begun.still)
      if (say) return { decision: { do: 'go' }, version: kept?.version ?? 0, still: say }
      if (this.mine() !== account || this.known.get(keyOf(account, groupId)) !== kept) throw refusal('stale_revision')
    }
    const still = () => this.deps.owner() === account && this.known.get(keyOf(account, groupId)) === kept
    const version = kept?.version ?? 0
    if (!kept || !seatOf(kept, ask.by)) return { decision: { do: 'refuse', code: 'no_seat' }, version, still }
    const seats = [ask.by, ask.to].flatMap((botId) => (botId && seatOf(kept, botId)) || [])
    const working = await this.working(kept, [...new Set([...seats, ...managersOf(kept, ask.by)])])
    if (!still()) throw refusal('stale_revision')
    return { decision: decideReporting(kept, ask, (botId) => working.has(botId)), version, still }
  }

  /** `still` while the bot has its owner's say for this. Undefined: it has not, or that can't be told, and its seat decides. */
  private async creatorSay(account: string, groupId: string, { by, power, to }: ReportingAsk, turn: () => boolean): Promise<(() => boolean) | undefined> {
    const proof = await this.deps.creator?.(groupId, by).catch(() => undefined)
    if (!proof) return undefined
    const still = () => this.deps.owner() === account && turn() && proof.still()
    if (power === 'schedule') return to === undefined && still() ? still : undefined
    if (to === undefined || to === by) return undefined
    const info: GroupInfo = await this.deps.groups.call('groups.info', { groupId })
    const theirs = info.bots.some((bot) => bot.botId === to && bot.ownerMemberId === info.myMemberId && !bot.inactive)
    return theirs && still() ? still : undefined
  }

  /** This profile left or deleted that Group: its lines go, whichever account's they are. */
  left(groupId: string): void {
    for (const known of [this.known, this.copies]) for (const [key, kept] of known) if (kept?.groupId === groupId) known.delete(key)
    this.store.deleteGroup(groupId)
  }

  /** Which of these bots are the owner's and in their channel, at one revision of the Group. */
  private async working({ groupId, memberId }: Pick<Lines, 'groupId' | 'memberId'>, seats: readonly ReportingSeat[]): Promise<Set<string>> {
    for (let n = 0; n < READS; n++) {
      const info: GroupInfo = await this.deps.groups.call('groups.info', { groupId })
      if (info.myMemberId !== memberId) throw refusal('access_denied')
      const channels = new Map<string, ChannelInfo | undefined>()
      for (const { channelId } of seats) {
        if (channels.has(channelId)) continue
        channels.set(channelId, await this.deps.groups.call('groups.channels.info', { groupId, channelId }).catch((error: unknown) => {
          // This one channel is closed to the owner. Anything else says nothing about it.
          if ((error as { code?: unknown } | null)?.code === 'access_denied') return undefined
          throw error
        }))
      }
      if ([...channels.values()].some((channel) => channel && channel.revision !== info.revision)) continue
      return new Set(seats.filter(({ botId, channelId }) => {
        const bot = info.bots.find((one) => one.botId === botId)
        const channel = channels.get(channelId)
        return !!bot && !bot.inactive && bot.ownerMemberId === memberId && !!channel && !channel.adminsOnly &&
          channel.memberIds.includes(memberId) && (channel.isGeneral || channel.botIds.includes(botId))
      }).map(({ botId }) => botId))
    }
    throw refusal('cannot_check')
  }

  private mine(): string {
    const account = this.deps.owner()
    if (!account) throw refusal('unavailable')
    return account
  }

  private kept(account: string, groupId: string): KeptLines | undefined {
    const key = keyOf(account, groupId)
    if (!this.known.has(key)) this.known.set(key, this.store.load(account, groupId))
    return this.known.get(key)
  }

  private copied(account: string, groupId: string): KeptCopies | undefined {
    const key = keyOf(account, groupId)
    if (!this.copies.has(key)) this.copies.set(key, this.store.loadCopies(account, groupId))
    return this.copies.get(key)
  }
}

const keyOf = (account: string, groupId: string) => JSON.stringify([account, groupId])
const linesOf = ({ groupId, memberId, version, seats, held }: KeptLines): Lines =>
  ({ groupId, memberId, version, seats, ...(held?.length ? { held } : {}) })
/** Every bot that had a place, or was held, and has none among these. */
const heldAfter = (before: Pick<Lines, 'seats' | 'held'> | undefined, seats: readonly ReportingSeat[]): string[] =>
  [...new Set([...(before?.held ?? []), ...(before?.seats ?? []).map(({ botId }) => botId)])].filter((botId) => !seats.some((seat) => seat.botId === botId))
