import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ReportingLimits } from '../../../shared/groupReporting'
import { refusal } from '../bots/responderWire'
import type { GroupService } from '../GroupService'
import { cleanIds, ID, type KeptOnServer, type ReportingStore } from './reportingStore'

export interface ReportingOnServerDeps {
  groups: Pick<GroupService, 'call' | 'managed' | 'listed'>
  store: Pick<ReportingStore, 'loadServer' | 'saveServer'>
  profileId: string
  /** Whose Groups the client holds now. Undefined while that can't be told. */
  owner(): string | undefined
  /** What the lines kept on this computer let each bot ask, and nobody for one that lost its place. */
  wanted(groupId: string): { version: number; limits: ReportingLimits }
  /**
   * The bot that made the Group and has its owner's say there now. It gets no limit meanwhile, and the server is told
   * nothing of it. Rejects while that can't be told: nothing is sent then.
   */
  creator?(groupId: string): Promise<string | undefined>
  /** The server holds the bots of that Group to something else now. */
  changed(groupId: string): void
}

const READ = 'groups.bots.limits.read'
const SET = 'groups.bots.limits.set'
/** Changes by the owner's other computers that come between a read and its write. */
const TRIES = 4
/** As many bots as one request takes, and as many IDs in all: it is one signed command of 16 KiB. */
const AT_ONCE = 64
const IDS_AT_ONCE = 800
/** The server took nothing of the request, and never will. */
const REFUSED = new Set<unknown>(['access_denied', 'invalid_request', 'limit'])
type Sent = NonNullable<NonNullable<KeptOnServer['pending']>['sent']>
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort()

/**
 * The limits that a Group's server keeps for the owner's bots: which other bots each may start by a mention. It holds the
 * bots of every computer and every version of Mousse to them, also on a server of one's own.
 *
 * - A limit only takes away. The server gives no bot a power, and what it says is only ever narrowed further here.
 * - What the owner approved or removed on this computer is sent until the server confirmed that version of the lines, once. After that a change
 *   by another of their computers stands: an old computer never puts back what it once sent.
 * - A limit is widened only from what the owner had before them. When it is another one by then, both together count, and
 *   the owner can approve it again.
 * - The bot that made the Group has no limit while it has its owner's say. Once that ended, the one of its seat is missing
 *   on the server, and is sent like any other that is.
 * - A server that lost a limit is told it again. Nothing asks on a timer: each word that the Group or its rights changed,
 *   or can be reached again, tries what is left.
 */
export class ReportingOnServer {
  private readonly kept = new Map<string, KeptOnServer | undefined>()
  private readonly work = new Map<string, Promise<void>>()
  /** By account and Group, whether its server keeps limits. Asked with every try. */
  private readonly offers = new Map<string, boolean>()

  constructor(private readonly deps: ReportingOnServerDeps) {}

  /** What the server last said. Throws while that can't be read here. */
  limits(groupId: string): ReportingLimits | undefined {
    return this.of(this.mine(), groupId)?.limits
  }

  /** Whether the server knows all of it. Undefined when it does, or while that was never asked. */
  state(groupId: string): 'waiting' | 'older' | undefined {
    const account = this.mine()
    const offered = this.offers.get(keyOf(account, groupId))
    if (offered === false) return 'older'
    const kept = this.of(account, groupId)
    return kept?.pending || this.deps.wanted(groupId).version !== (kept?.done ?? 0) ? 'waiting' : undefined
  }

  /**
   * The owner approved or removed lines on this computer, and they are kept. Never throws: when this can't be kept too, or
   * Mousse stops right here, the version of the lines still says that the server has to be told, which can only narrow then.
   */
  approved(groupId: string): void {
    try {
      const account = this.mine()
      const now = this.of(account, groupId)
      this.keep({ ...(now ?? this.empty(account, groupId)), pending: { from: now?.limits ?? {} } })
    } catch (error) {
      console.warn('[groups] what a bot may ask can only be narrowed on the server', { code: codeOf(error) })
    }
    void this.refresh(groupId)
  }

  /** The say of the bot that made the Group ended: what is told now can only narrow. Never throws, like `approved`. */
  ended(groupId: string): void {
    try {
      const account = this.mine()
      const now = this.of(account, groupId)
      if (!now?.pending) this.keep({ ...(now ?? this.empty(account, groupId)), pending: { from: {} } })
    } catch (error) {
      console.warn('[groups] the server is told of the end of a say later', { code: codeOf(error) })
    }
    void this.refresh(groupId)
  }

  /** What was kept here can't be opened. The server still holds the bots, and is read again. */
  reset(groupId: string): void {
    const account = this.mine()
    try {
      this.of(account, groupId)
    } catch {
      this.keep(this.empty(account, groupId))
      void this.refresh(groupId)
    }
  }

  /** One after the other for each Group. Never rejects: what could not be done waits for the next word. */
  refresh(groupId: string): Promise<void> {
    const next = (this.work.get(groupId) ?? Promise.resolve()).then(() => this.reconcile(groupId)).catch((error: unknown) => {
      console.warn('[groups] the limits of bots are not with the server yet', { code: codeOf(error) })
    })
    this.work.set(groupId, next)
    return next
  }

  left(groupId: string): void {
    for (const [key, kept] of this.kept) if (kept?.groupId === groupId) this.kept.delete(key)
  }

  private async reconcile(groupId: string): Promise<void> {
    const account = this.deps.owner()
    if (!account) return
    const still = () => this.deps.owner() === account
    if (!(await this.offered(account, groupId, still))) return
    // One more for each request it takes, and never without end.
    const all = Object.values(this.deps.wanted(groupId).limits)
    let left = TRIES + Math.ceil(all.length / AT_ONCE) + Math.ceil(all.reduce((sum, may) => sum + may.length + 1, 0) / (IDS_AT_ONCE / 2))
    for (; left; left--) {
      const { version } = this.deps.wanted(groupId)
      const sent = this.of(account, groupId)?.pending?.sent
      // One that may have arrived is settled first, exactly as it was: only that tells whether it was done.
      const settled = sent && (await this.set(groupId, sent, still))
      if (sent && settled !== undefined) this.unsent(account, groupId, sent, settled)
      const said = await this.read(groupId, still)
      const kept = this.heard(account, groupId, said)
      const bots = await this.due(groupId, kept, still)
      // The owner changed the lines meanwhile: what was worked out is not what they want any more.
      if (this.deps.wanted(groupId).version !== version) continue
      if (!bots.length) {
        const { pending, ...rest } = kept
        if (pending || (rest.done ?? 0) !== version) this.keep({ ...rest, done: version })
        return
      }
      const input = { expectedVersion: said.version, bots: fitting(bots) }
      // Everything else is with the server. This one bot may ask more others than a request can name.
      if (!input.bots.length) throw refusal('limit')
      const opId = randomBytes(16).toString('hex')
      // Kept before it is sent. After a lost answer it is this same one again, never a new one that could undo a removal.
      this.keep({ ...kept, pending: { from: kept.pending?.from ?? {}, sent: { opId, ...input } } })
    }
    throw refusal('busy')
  }

  /** What the server has to be told: less than it has, or more only where the owner approved that from what it has. */
  private async due(groupId: string, { limits, pending, done = 0 }: KeptOnServer, still: () => boolean): Promise<{ botId: string; mayAsk: string[] }[]> {
    const { version, limits: wanted } = this.deps.wanted(groupId)
    const open = Object.entries(wanted).filter(([botId]) => !limits[botId] || pending || done !== version)
    if (!open.length) return []
    const creator = await this.deps.creator?.(groupId)
    if (!still()) throw refusal('withdrawn')
    const info = await this.deps.groups.call('groups.info', { groupId })
    if (!still()) throw refusal('withdrawn')
    const there = new Set(info.bots.map(({ botId }) => botId))
    // One that is off would have the whole request refused. It needs no limit any more, whatever the server still keeps for
    // it: `inactive` says that its device was revoked, which is for good. The server turns on only a bot that was never on,
    // so none comes back under its ID, and one that is off is started by nobody and starts nobody.
    const own = new Set(info.bots.filter(({ ownerMemberId, inactive }) => ownerMemberId === info.myMemberId && !inactive).map(({ botId }) => botId))
    return open.flatMap(([botId, all]) => {
      if (!own.has(botId) || botId === creator) return []
      const now = limits[botId]
      const want = sorted(all.filter((id) => there.has(id)))
      const from = pending?.from[botId]
      const mayAsk = !now || (from && isDeepStrictEqual(sorted(from), sorted(now))) ? want : want.filter((id) => now.includes(id))
      return now && isDeepStrictEqual(mayAsk, sorted(now)) ? [] : [{ botId, mayAsk }]
    })
  }

  /**
   * True: it is done, or was refused: what the owner approved for these bots is used up either way, so from here on they can
   * only be narrowed. False: it was too old, so it was never done and can be worked out anew.
   */
  private async set(groupId: string, sent: Sent, still: () => boolean): Promise<boolean> {
    try {
      const answer = await this.deps.groups.managed(SET, { groupId, ...sent }, { still })
      if (!still() || answer.groupId !== groupId) throw refusal('cannot_check')
      return true
    } catch (error) {
      if (codeOf(error) === 'stale_revision') return false
      if (still() && REFUSED.has(codeOf(error))) {
        console.warn('[groups] the server refused the limits of some bots', { code: codeOf(error) })
        return true
      }
      throw error
    }
  }

  private unsent(account: string, groupId: string, sent: Sent, done: boolean): void {
    const kept = this.of(account, groupId)
    // Another change took its place.
    if (kept?.pending?.sent?.opId !== sent.opId) return
    // Done: what the owner approved for these bots is used up. From here on they can only be narrowed.
    const from = Object.fromEntries(Object.entries(kept.pending.from).filter(([botId]) => !done || !sent.bots.some((bot) => bot.botId === botId)))
    this.keep({ ...kept, pending: { from } })
  }

  private async read(groupId: string, still: () => boolean): Promise<{ version: string; limits: ReportingLimits }> {
    const answer = await this.deps.groups.managed(READ, { groupId }, { still })
    if (!still()) throw refusal('withdrawn')
    const { version, bots } = answer as { version?: unknown; bots?: unknown }
    if (answer.groupId !== groupId || typeof version !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(version) || !Array.isArray(bots)) throw refusal('cannot_check')
    const limits: ReportingLimits = {}
    for (const bot of bots as { botId?: unknown; mayAsk?: unknown }[]) {
      if (typeof bot?.botId !== 'string' || !ID.test(bot.botId) || Object.hasOwn(limits, bot.botId) || !cleanIds(bot.mayAsk)) throw refusal('cannot_check')
      limits[bot.botId] = sorted(bot.mayAsk)
    }
    return { version, limits }
  }

  private heard(account: string, groupId: string, { version, limits }: { version: string; limits: ReportingLimits }): KeptOnServer {
    const kept = this.of(account, groupId)
    if (kept?.version === version && isDeepStrictEqual(kept.limits, limits)) return kept
    const next = { ...(kept ?? this.empty(account, groupId)), version, limits }
    this.keep(next)
    this.deps.changed(groupId)
    return next
  }

  private async offered(account: string, groupId: string, still: () => boolean): Promise<boolean> {
    const listed: readonly string[] = await this.deps.groups.listed()
    // Nothing listed means that the client did not start, which says nothing of the server.
    if (!listed.length) throw refusal('unavailable')
    let offered = false
    if (listed.includes(READ) && listed.includes(SET)) {
      const { methods } = await this.deps.groups.managed('groups.features', { groupId }, { still })
      if (!still() || !Array.isArray(methods)) throw refusal('cannot_check')
      offered = methods.includes(READ) && methods.includes(SET)
    }
    this.offers.set(keyOf(account, groupId), offered)
    return offered
  }

  private mine(): string {
    const account = this.deps.owner()
    if (!account) throw refusal('unavailable')
    return account
  }

  private empty(account: string, groupId: string): KeptOnServer {
    return { v: 1, profile: this.deps.profileId, account, groupId, version: '0', limits: {} }
  }

  private of(account: string, groupId: string): KeptOnServer | undefined {
    const key = keyOf(account, groupId)
    if (!this.kept.has(key)) this.kept.set(key, this.deps.store.loadServer(account, groupId))
    return this.kept.get(key)
  }

  private keep(next: KeptOnServer): void {
    this.deps.store.saveServer(next)
    this.kept.set(keyOf(next.account, next.groupId), next)
  }
}

/** The first of them that go in one request, the ones with the fewest IDs before the others. */
function fitting(bots: Sent['bots']): Sent['bots'] {
  let ids = 0
  return [...bots].sort((a, b) => a.mayAsk.length - b.mayAsk.length).slice(0, AT_ONCE).filter(({ mayAsk }) => (ids += mayAsk.length + 1) <= IDS_AT_ONCE)
}
const keyOf = (account: string, groupId: string) => JSON.stringify([account, groupId])
