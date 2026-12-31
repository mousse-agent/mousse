import { createHash } from 'node:crypto'
import { decideReporting, managersOf, reportingBounds, seatOf, type GroupReportingCalls, type ReportingAsk, type ReportingAuthority, type ReportingBounds, type ReportingLines as Lines, type ReportingPermit, type ReportingSeat } from '../../../shared/groupReporting'
import type { ChannelInfo, GroupInfo } from '../../../shared/groups'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'
import type { GroupService } from '../GroupService'
import { cleanSeats, ID, ReportingStore, type KeptLines } from './reportingStore'

export interface ReportingLinesDeps {
  groups: Pick<GroupService, 'call'>
  /** A folder of its own. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  codec: () => SecretCodec
  /** The bots this computer runs in that Group, also offline. */
  here: (groupId: string) => string[]
  /** The lines of that Group are others now: what bots do under the old ones ends. */
  changed?: (groupId: string) => void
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
 * - A bot that loses its seat stays held (`ReportingLines.held`): no change here, and no removal, lets one do more.
 */
export class ReportingLines implements ReportingAuthority {
  private readonly store: ReportingStore
  /** What the disk says, by account and Group. */
  private readonly known = new Map<string, KeptLines | undefined>()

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
    const kept = this.kept(this.mine(), groupId)
    return kept && reportingBounds(linesOf(kept))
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
      return { account, ...(lines ? { lines } : {}), ...(held.length ? { held: [...held] } : {}) }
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
    } catch (error) {
      if (version !== undefined) throw error
      this.write({ v: 1, profile: this.deps.profileId, account, groupId, memberId: '', version: 1, seats: [], held: this.deps.here(groupId), opId: 'removed-1', request: '' })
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
    this.deps.changed?.(next.groupId)
  }

  /** Whether a bot may do this by itself now. Rejects when that can't be checked: nothing is done then. */
  async permit({ groupId, ...ask }: ReportingAsk & { groupId: string }): Promise<ReportingPermit> {
    const account = this.mine()
    const kept = this.kept(account, groupId)
    const still = () => this.deps.owner() === account && this.known.get(keyOf(account, groupId)) === kept
    const version = kept?.version ?? 0
    if (!kept || !seatOf(kept, ask.by)) return { decision: { do: 'refuse', code: 'no_seat' }, version, still }
    const seats = [ask.by, ask.to].flatMap((botId) => (botId && seatOf(kept, botId)) || [])
    const working = await this.working(kept, [...new Set([...seats, ...managersOf(kept, ask.by)])])
    if (!still()) throw refusal('stale_revision')
    return { decision: decideReporting(kept, ask, (botId) => working.has(botId)), version, still }
  }

  /** This profile left or deleted that Group: its lines go, whichever account's they are. */
  left(groupId: string): void {
    for (const [key, kept] of this.known) if (kept?.groupId === groupId) this.known.delete(key)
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
}

const keyOf = (account: string, groupId: string) => JSON.stringify([account, groupId])
const linesOf = ({ groupId, memberId, version, seats, held }: KeptLines): Lines =>
  ({ groupId, memberId, version, seats, ...(held?.length ? { held } : {}) })
/** Every bot that had a place, or was held, and has none among these. */
const heldAfter = (before: KeptLines | undefined, seats: readonly ReportingSeat[]): string[] =>
  [...new Set([...(before?.held ?? []), ...(before?.seats ?? []).map(({ botId }) => botId)])].filter((botId) => !seats.some((seat) => seat.botId === botId))
