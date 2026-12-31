import { createHash } from 'node:crypto'
import type { HandoffRoute, HandoffSeat } from '../../../shared/groupHandoffs'
import { GROUP_SEND_PASSING, isGroupMessageText, type ChannelInfo, type GroupInfo } from '../../../shared/groups'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'
import type { GroupService } from '../GroupService'
import { HandoffStore, type Hand, type Item, type KeptHandoffs } from './handoffStore'
import { HANDOFFS_AT_ONCE, handoffNote, isHandoffText, markOf, nameOf, resultMessage, takeBlocks, workMessage } from './words'

/** What Reporting says of it (`ReportingLines.permit`). It only narrows what the owner allowed here. */
export type HandoffPermit = { decision: { do: 'go' } | { do: 'escalate'; to: string } | { do: 'refuse'; code: string }; still(): boolean }

export interface ChannelHandoffsDeps {
  groups: Pick<GroupService, 'call' | 'capabilities'>
  /** A folder of its own for what is allowed and under way. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). */
  owner: () => string | undefined
  /** `delegate`: to a bot that reports to it. `handoff`: to one with the same manager. A throw means it can't be told now. */
  permit: (ask: { groupId: string; by: string; power: 'delegate' | 'handoff'; to: string }) => Promise<HandoffPermit>
  /** Whether that bot may read that channel now (Private channel access). A throw means it can't be told now. */
  mayRead: (ask: { account: string; groupId: string; botId: string; channelId: string }) => Promise<boolean>
  /** Whether this computer runs that bot in that channel: only then is its answer seen here. */
  runsHere: (groupId: string, seat: HandoffSeat) => boolean
  codec?: () => SecretCodec
  now?: () => number
}

/** A question as the bot that answers it has it. `fromBot`: another bot of its channel asked it. */
export type HandoffQuestion = {
  groupId: string
  channelId: string
  botId: string
  /** The bot's owner, and who wrote the question. */
  ownerId: string
  memberId: string
  messageId: string
  text: string
  fromBot?: string
}
export type AnsweredQuestion = Pick<HandoffQuestion, 'groupId' | 'botId' | 'messageId'> & { text?: string }

/** A CEO, a department and a project. */
const MOST_BOTS = 3
/** Without a word for that long, a bot is taken not to answer. */
const SILENT_MS = 60 * 60_000
/** IDs of posted messages kept for `isHandoff`. */
const MOST_POSTED = 500
/** An answer that was never posted. */
const HELD_MS = 24 * 60 * 60_000
const RETRY_MS = 3_000
const LONGEST_RETRY_MS = 5 * 60_000
const TRIES = 8
const READS = 3

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
const same = (a: HandoffSeat, b: HandoffSeat) => a.botId === b.botId && a.channelId === b.channelId

/** It may not go on, and asking again changes nothing. Its words are read in the channel that gave the work. */
class Refused extends Error {}

type Names = Pick<GroupInfo, 'members' | 'bots'>

/**
 * Work that a bot gives to a bot in another channel, and the result that comes back.
 *
 * - The owner agreed to each route. Reporting and channel access only narrow that. All are read again before each post,
 *   and one that is gone ends the work without a word crossing.
 * - Only what the owner asked begins it, themselves or by a schedule. What another person or another bot asks never does.
 * - It never goes in a circle: work has the bots it went through with it, goes to none of them again and through
 *   `MOST_BOTS` at most. A bot that reads its results gives away nothing more for them.
 * - Both messages are posted as the owner's and marked as a bot's words (`isHandoffText`). They give nobody a right.
 * - What is posted is kept first, under an ID made from the question, so a repeat after a lost answer posts nothing twice.
 */
export class ChannelHandoffs {
  private readonly store: HandoffStore
  /** Another one after each account change or stop: what began before it writes nothing after it. */
  private life = {}
  private started = false
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly pumping = new Map<string, Promise<void>>()
  /** By posting ID, how often the Group could not be reached. */
  private readonly tried = new Map<string, number>()

  constructor(private readonly deps: ChannelHandoffsDeps) {
    this.store = new HandoffStore(deps.root, deps.profileId, deps.codec ?? createSecretCodec)
  }

  // ---------- what the owner allows ----------

  /** The owner's yes to one route. Again, it changes nothing. */
  async allow({ account, groupId, memberId }: { account: string; groupId: string; memberId: string }, route: HandoffRoute, still: () => boolean): Promise<void> {
    if (route.from.botId === route.to.botId || route.from.channelId === route.to.channelId) throw refusal('invalid_params')
    if (!still() || this.owner() !== account) throw refusal('withdrawn')
    // Nothing waits from here to the write.
    const kept = this.store.load(account, groupId) ?? this.store.empty(account, groupId, memberId)
    if (kept.memberId !== memberId) {
      // The owner left and joined again: nothing they allowed before counts for the new membership.
      Object.assign(kept, { memberId, routes: [], hands: [] })
    }
    if (kept.routes.some((one) => same(one.from, route.from) && same(one.to, route.to))) return
    kept.routes.push(structuredClone(route))
    this.store.save(kept)
  }

  /** Takes a route away. Work under way on it ends at its next step. */
  disallow(groupId: string, route: HandoffRoute): void {
    this.edit(groupId, (kept) => {
      kept.routes = kept.routes.filter((one) => !(same(one.from, route.from) && same(one.to, route.to)))
    })
  }

  routes(groupId: string): HandoffRoute[] {
    const account = this.owner()
    return (account && this.store.load(account, groupId)?.routes) || []
  }

  // ---------- its bots' questions and answers ----------

  /**
   * Whether a message under the owner's name is a bot's words: by its mark, or as one that this computer posted. Whoever
   * decides what a turn may use asks this first. True as well while what is kept can't be read.
   */
  isHandoff({ groupId, messageId, text }: { groupId: string; messageId: string; text: string }): boolean {
    if (isHandoffText(text)) return true
    try {
      return this.of(groupId)?.posted.includes(messageId) === true
    } catch {
      return true
    }
  }

  /** What a bot is told before it answers. Never throws: without it the bot answers and gives nothing away. */
  note(question: HandoffQuestion, info: Names): string {
    try {
      const kept = this.of(question.groupId)
      if (!kept) return ''
      this.arrived(question)
      return handoffNote(this.targets(kept, question).map(({ botId }) => ({ botId, name: nameOf(info, botId) })))
    } catch (error) {
      console.warn('[groups] a bot answers without its handoffs', { code: codeOf(error) })
      return ''
    }
  }

  /** Takes the work out of an answer and keeps it until the answer is posted. Gives the answer as people read it. */
  take(question: HandoffQuestion, reply: string, info: Names): string {
    const items: Item[] = []
    let kept: KeptHandoffs | undefined
    try {
      kept = this.of(question.groupId)
    } catch {
      // Without what is kept nothing is given away, and the answer says so.
    }
    const targets = kept ? this.targets(kept, question) : []
    const id = digest('handoff', question.groupId, question.botId, question.messageId)
    const said = takeBlocks(reply, ({ to, text }) => {
      const name = nameOf(info, to)
      const target = targets.find((one) => one.botId === to)
      if (!target) return `(Not given to ${name}: it can't take work from here.)`
      if (!isGroupMessageText(text)) return `(Not given to ${name}: it had no words.)`
      if (items.some((item) => item.to.botId === to)) return `(Not given to ${name} twice.)`
      if (items.length >= HANDOFFS_AT_ONCE) return `(Not given to ${name}: ${HANDOFFS_AT_ONCE} at once is the most.)`
      items.push({ id: digest('item', id, to), to: target, text, state: 'waiting' })
      return `(Work for ${name}.)`
    })
    if (!items.length) return said
    try {
      const { path, parent } = this.begun(kept!, question)!
      this.edit(question.groupId, (now) => {
        // Asked once more after a cut: what it gave away the first time, if that went out, stands.
        if (now.hands.some((hand) => hand.id === id && hand.state !== 'held')) return
        now.hands = now.hands.filter((hand) => hand.id !== id)
        now.hands.push({
          id, from: { botId: question.botId, channelId: question.channelId }, messageId: question.messageId,
          path, ...(parent ? { parent } : {}), state: 'held', items, createdAt: this.now()
        })
      })
      return said
    } catch (error) {
      console.warn('[groups] work for another channel could not be kept', { code: codeOf(error) })
      return takeBlocks(reply, ({ to }) => `(Not given to ${nameOf(info, to)}: it could not be saved.)`)
    }
  }

  /**
   * The bot is done with a question. `posted`: the messages of its answer that the channel has, none when it was passed
   * over or could not answer. `whole`: all of them. May be called again for the same question.
   */
  done(question: AnsweredQuestion, posted: readonly string[], whole = posted.length > 0): void {
    const { groupId, messageId, botId } = question
    try {
      if (!this.of(groupId)) return
      if (question.text !== undefined) this.arrived({ ...question, text: question.text })
      this.edit(groupId, (kept) => {
        const now = this.now()
        const held = kept.hands.find((hand) => hand.state === 'held' && hand.messageId === messageId && hand.from.botId === botId)
        if (held && whole) held.state = 'open'
        else if (held) kept.hands = kept.hands.filter((hand) => hand !== held)
        const result = posted.length ? { text: posted.join('\n\n') } : { why: 'it did not answer' }
        for (const hand of kept.hands) {
          for (const item of hand.items) {
            if (item.state !== 'sent' || item.messageId !== messageId || item.to.botId !== botId) continue
            item.since = now
            // It gave a part of the work away: its answer to those results is the result.
            if (!kept.hands.some((child) => child.parent === item.id)) settle(item, result)
          }
        }
        const answered = kept.hands.find((hand) => hand.state === 'returned' && hand.back?.messageId === messageId && hand.from.botId === botId)
        if (answered) this.close(kept, answered, result)
      })
    } catch (error) {
      console.warn('[groups] the end of work between channels could not be kept', { code: codeOf(error) })
    }
    void this.kick(groupId)
  }

  // ---------- its course ----------

  /**
   * At startup and after an account change. A bot that was asked before then may never see the question again (a personal
   * bot starts at the newest message), so what was awaited comes back as not answered instead of staying open.
   */
  start(): void {
    this.stop()
    this.started = true
    const account = this.owner()
    if (!account) return
    for (const { groupId } of this.store.all(account)) {
      try {
        this.edit(groupId, (kept) => {
          for (const hand of kept.hands) {
            for (const item of hand.items) {
              if (item.state === 'sent' && !kept.hands.some((child) => child.parent === item.id && child.state !== 'held')) settle(item, { why: 'Mousse was restarted' })
            }
          }
          for (const hand of kept.hands.filter((one) => one.state === 'returned')) this.close(kept, hand, { why: 'Mousse was restarted' })
        })
      } catch {
        continue
      }
      void this.kick(groupId)
    }
  }

  stop(): void {
    this.started = false
    this.life = {}
    this.tried.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  /** This profile left or deleted that Group. */
  left(groupId: string): void {
    this.store.deleteGroup(groupId)
  }

  /** Whatever can go on in that Group does. One pass at a time. */
  kick(groupId: string): Promise<void> {
    const { life } = this
    const next = (this.pumping.get(groupId) ?? Promise.resolve()).then(() => this.pump(groupId, life)).catch((error) => {
      console.warn('[groups] work between channels stopped', { code: codeOf(error) })
    })
    this.pumping.set(groupId, next)
    void next.finally(() => {
      if (this.pumping.get(groupId) === next) this.pumping.delete(groupId)
    })
    return next
  }

  private async pump(groupId: string, life: object): Promise<void> {
    const account = this.owner()
    const still = () => this.started && this.life === life && !!account && this.owner() === account
    if (!still()) return
    let again = 0
    /** Tried in this pass already. */
    const waited = new Set<string>()
    for (;;) {
      const kept = this.expire(groupId)
      if (!kept) return
      const work = kept.hands.flatMap((hand) => (hand.state === 'open' ? hand.items : []).filter((item) => item.state === 'waiting' && !waited.has(item.id)).map((item) => ({ hand, item })))[0]
      const back = kept.hands.find((hand) => hand.state === 'returning' && !waited.has(hand.back!.id))
      if (!work && !back) break
      const postId = work ? work.item.id : back!.back!.id
      try {
        if (work) await this.sendWork(kept, work.hand, work.item, still)
        else await this.sendBack(kept, back!, still)
        this.tried.delete(postId)
      } catch (error) {
        if (!still()) return
        const code = codeOf(error)
        const times = (this.tried.get(postId) ?? 0) + 1
        const passing = !(error instanceof Refused) && (GROUP_SEND_PASSING.has(code) || code === 'cannot_check' || code === 'stale_generation' || code === 'withdrawn')
        if (passing && times < TRIES) {
          this.tried.set(postId, times)
          waited.add(postId)
          again = Math.max(again, times)
          continue
        }
        this.tried.delete(postId)
        const why = error instanceof Refused ? error.message : passing ? 'the Group could not be reached' : 'the Group did not take it'
        if (!(error instanceof Refused)) console.warn('[groups] work between channels was refused', { code })
        this.edit(groupId, (now) => {
          const hand = now.hands.find((one) => one.id === (work?.hand ?? back!).id)
          if (!hand) return
          const item = work && hand.items.find((one) => one.id === work.item.id)
          if (item) settle(item, { why })
          // Nothing of the results is said where they may not be read.
          else if (hand.state === 'returning') this.close(now, hand, { why })
        })
      }
    }
    if (still()) this.wake(groupId, again)
  }

  private async sendWork(kept: KeptHandoffs, hand: Hand, item: Item, still: () => boolean): Promise<void> {
    if (!this.deps.runsHere(kept.groupId, item.to)) throw new Refused('it is not running on this computer')
    const { info, permitted } = await this.checked(kept, hand.from, item.to, item.to.channelId, still)
    this.edit(kept.groupId, (now) => {
      const one = itemOf(now, item.id)
      if (one) one.post ??= workMessage(info, hand.from.botId, item.to.botId, item.text, item.id), one.postedAt ??= this.now()
    })
    const saved = itemOf(this.of(kept.groupId), item.id)
    if (!saved?.post) throw refusal('withdrawn')
    // It is awaited before it is sent: the bot can read it before the Group's answer is here.
    this.edit(kept.groupId, (now) => {
      const one = itemOf(now, item.id)
      if (one?.state === 'waiting') one.state = 'sent', one.since = this.now()
    })
    try {
      await this.post(kept.groupId, item.to, item.id, saved.post, saved.postedAt!, permitted)
    } catch (error) {
      this.edit(kept.groupId, (now) => {
        const one = itemOf(now, item.id)
        // Read by the bot meanwhile: it did arrive.
        if (one?.state === 'sent' && !one.messageId) one.state = 'waiting'
      })
      if (itemOf(this.of(kept.groupId), item.id)?.state === 'waiting') throw error
    }
  }

  private async sendBack(kept: KeptHandoffs, hand: Hand, still: () => boolean): Promise<void> {
    const back = hand.back!
    // Read last of all, and enough by itself when there is no result to show.
    const permits: (() => boolean)[] = []
    const withheld = new Map<string, string>()
    for (const item of hand.items) {
      if (item.result === undefined) continue
      try {
        permits.push((await this.checked(kept, hand.from, item.to, hand.from.channelId, still)).permitted)
      } catch (error) {
        // The words were kept with this result in them, and may be there already: nothing else can go under that ID.
        if (!(error instanceof Refused) || back.post) throw error
        withheld.set(item.id, error.message)
      }
    }
    const { info, permitted } = await this.checked(kept, hand.from, hand.from, hand.from.channelId, still, true)
    permits.push(permitted)
    this.edit(kept.groupId, (now) => {
      const one = now.hands.find(({ id }) => id === hand.id)
      if (one?.state !== 'returning') return
      // Gone for good, so a repeat neither shows it nor stops at it.
      for (const item of one.items) if (withheld.has(item.id)) item.result = undefined, item.why = withheld.get(item.id)
      one.back!.post ??= resultMessage(info, hand.from.botId, one.items.map((item) => ({ botId: item.to.botId, text: item.result, why: item.why })), back.id)
      one.back!.postedAt ??= this.now()
      one.back!.since = this.now()
      one.state = 'returned'
    })
    const saved = this.of(kept.groupId)?.hands.find(({ id }) => id === hand.id)
    if (saved?.state !== 'returned') throw refusal('withdrawn')
    try {
      await this.post(kept.groupId, hand.from, back.id, saved.back!.post!, saved.back!.postedAt!, () => permits.every((permitted) => permitted()))
    } catch (error) {
      const after = this.edit(kept.groupId, (now) => {
        const one = now.hands.find(({ id }) => id === hand.id)
        // Read by the bot meanwhile: it did arrive.
        if (one?.state === 'returned' && !one.back!.messageId) one.state = 'returning'
      })
      if (after?.hands.some(({ id, state }) => id === hand.id && state === 'returning')) throw error
      return
    }
    // Nobody waits for what the bot makes of it.
    if (!hand.parent) this.edit(kept.groupId, (now) => void (now.hands = now.hands.filter(({ id }) => id !== hand.id)))
  }

  /**
   * Whether words may go from one bot's channel to the other's now. Who may do it is asked first and the Group's own list
   * read last, so a change in between shows in one of them. `failedOnly`: no words of the other bot are in it, only that
   * there is no result, so it only takes the place of the bot that gave the work.
   */
  private async checked(kept: KeptHandoffs, from: HandoffSeat, to: HandoffSeat, into: string, still: () => boolean, failedOnly = false): Promise<{ info: GroupInfo; permitted: () => boolean }> {
    const { account, groupId, memberId } = kept
    const allowed = () => this.of(groupId)?.routes.some((route) => same(route.from, from) && same(route.to, to)) === true
    let reporting: HandoffPermit | undefined
    if (!failedOnly) {
      if (!allowed()) throw new Refused('its owner took that away')
      const ask = { groupId, by: from.botId, to: to.botId }
      reporting = await this.deps.permit({ ...ask, power: 'delegate' })
      if (reporting.decision.do === 'refuse' && reporting.decision.code === 'not_in_line') reporting = await this.deps.permit({ ...ask, power: 'handoff' })
      if (reporting.decision.do === 'escalate') throw new Refused('that needs a yes from its manager or owner')
      if (reporting.decision.do !== 'go') throw new Refused('the reporting lines do not allow it')
    }
    const seats = failedOnly ? [from] : [from, to]
    for (const seat of seats) {
      if (!(await this.deps.mayRead({ account, groupId, ...seat }))) throw new Refused('a bot lost its channel')
    }
    const { groups } = this.deps
    for (let read = 0; read < READS; read++) {
      const info = await groups.call('groups.info', { groupId }, undefined, false, { still })
      const channels = new Map<string, ChannelInfo>()
      for (const { channelId } of seats) {
        try {
          channels.set(channelId, await groups.call('groups.channels.info', { groupId, channelId }, undefined, false, { still }))
        } catch (error) {
          if (codeOf(error) === 'access_denied' || codeOf(error) === 'not_found') throw new Refused('a channel is gone')
          throw error
        }
      }
      if ([...channels.values()].some((channel) => channel.revision !== info.revision)) continue
      if (info.myMemberId !== memberId) throw new Refused('its owner left the Group')
      for (const { botId, channelId } of seats) {
        const bot = info.bots.find((one) => one.botId === botId)
        const channel = channels.get(channelId)!
        if (!bot || bot.ownerMemberId !== memberId || bot.inactive || !channel.memberIds.includes(memberId) ||
            !(channel.isGeneral || channel.botIds.includes(botId))) throw new Refused('a bot lost its channel')
        // The bot there could not answer.
        if (channelId === into && channel.adminsOnly) throw new Refused('only admins can post there')
      }
      const permitted = () => still() && (failedOnly || (allowed() && reporting!.still()))
      if (!permitted()) throw refusal('withdrawn')
      return { info, permitted }
    }
    throw refusal('unavailable')
  }

  private async post(groupId: string, { botId, channelId }: HandoffSeat, id: string, text: string, createdAt: number, still: () => boolean): Promise<void> {
    const { groups } = this.deps
    const recoverable = (await groups.capabilities()).includes('groups.send.recoverable')
    // After an account change the Groups are sent to only by who listed them since.
    const { signal } = new AbortController()
    await groups.call('groups.list', {}, signal, true, { still })
    const { messageId } = await groups.call('groups.send', {
      groupId, channelId, clientMessageId: id, text, mentions: [botId], ...(recoverable ? { createdAt } : {})
    }, signal, true, { still })
    this.edit(groupId, (kept) => remember(kept, messageId))
  }

  // ---------- what is kept ----------

  /** Notes which message in the channel is the work or the results this computer sent. Its words must be exactly those. */
  private arrived({ groupId, botId, messageId, text }: Pick<HandoffQuestion, 'groupId' | 'botId' | 'messageId' | 'text'>): void {
    const mark = markOf(text)
    if (!mark) return
    this.edit(groupId, (kept) => {
      const now = this.now()
      const ours = mark.kind === 'work' ? itemOf(kept, mark.id)?.post : kept.hands.find((hand) => hand.back?.id === mark.id)?.back?.post
      if (ours === text) remember(kept, messageId)
      if (mark.kind === 'work') {
        const item = itemOf(kept, mark.id)
        if (item?.state === 'sent' && item.to.botId === botId && item.post === text && !item.messageId) item.messageId = messageId, item.since = now
      } else {
        const back = kept.hands.find((hand) => hand.state === 'returned' && hand.back!.id === mark.id && hand.from.botId === botId)?.back
        if (back?.post === text && !back.messageId) back.messageId = messageId, back.since = now
      }
    })
  }

  /** Where the work of a question comes from. Undefined: nothing may be given away for it. */
  private begun(kept: KeptHandoffs, { memberId, ownerId, fromBot, botId, messageId, text }: HandoffQuestion): Pick<Hand, 'path' | 'parent'> | undefined {
    if (fromBot || memberId !== ownerId || kept.memberId !== ownerId) return undefined
    const mark = markOf(text)
    if (!mark) return { path: [botId] }
    if (mark.kind === 'result') return undefined
    const hand = kept.hands.find((one) => one.items.some((item) => item.id === mark.id))
    const item = itemOf(kept, mark.id)
    if (!hand || item?.state !== 'sent' || item.messageId !== messageId || item.to.botId !== botId) return undefined
    return { path: [...hand.path, botId], parent: item.id }
  }

  private targets(kept: KeptHandoffs, question: HandoffQuestion): HandoffSeat[] {
    const begun = this.begun(kept, question)
    if (!begun || begun.path.length >= MOST_BOTS) return []
    return kept.routes
      .filter(({ from, to }) => same(from, question) && !begun.path.includes(to.botId) && this.deps.runsHere(kept.groupId, to))
      .map(({ to }) => ({ ...to }))
  }

  /** The bot answered its results, or never will. What it said is the result of the work they were a part of. */
  private close(kept: KeptHandoffs, hand: Hand, result: { text: string } | { why: string }): void {
    kept.hands = kept.hands.filter((one) => one !== hand)
    const parent = hand.parent && itemOf(kept, hand.parent)
    if (parent && parent.state === 'sent') settle(parent, result)
  }

  /** Ends what was silent for too long. Results are complete once all work of an answer is settled. */
  private expire(groupId: string): KeptHandoffs | undefined {
    if (!this.of(groupId)?.hands.length) return undefined
    return this.edit(groupId, (kept) => {
      const now = this.now()
      kept.hands = kept.hands.filter((hand) => hand.state !== 'held' || now - hand.createdAt < HELD_MS)
      for (const hand of [...kept.hands]) {
        if (hand.state === 'returned' && now - hand.back!.since! >= SILENT_MS) this.close(kept, hand, { why: 'it did not answer in time' })
      }
      for (const hand of kept.hands) {
        for (const item of hand.items) {
          if (item.state === 'sent' && now - item.since! >= SILENT_MS && !kept.hands.some((child) => child.parent === item.id)) settle(item, { why: 'it did not answer in time' })
        }
        if (hand.state === 'open' && hand.items.every((item) => item.state === 'settled')) hand.state = 'returning', hand.back = { id: digest('result', hand.id) }
      }
    })
  }

  /** Once more when the next wait is over: a post to repeat, or a bot that stays silent. */
  private wake(groupId: string, tries: number): void {
    clearTimeout(this.timers.get(groupId))
    this.timers.delete(groupId)
    const waits = (this.of(groupId)?.hands ?? []).flatMap((hand) => [
      ...(hand.state === 'returned' ? [hand.back!.since!] : []),
      ...hand.items.flatMap((item) => (item.state === 'sent' ? [item.since!] : []))
    ])
    const silent = waits.length ? Math.max(RETRY_MS, Math.min(...waits) + SILENT_MS - this.now()) : Infinity
    const wait = Math.min(silent, tries ? Math.min(RETRY_MS * 2 ** (tries - 1), LONGEST_RETRY_MS) : Infinity)
    if (wait === Infinity) return
    const timer = setTimeout(() => void this.kick(groupId), wait)
    timer.unref?.()
    this.timers.set(groupId, timer)
  }

  private of(groupId: string): KeptHandoffs | undefined {
    const account = this.owner()
    return account ? this.store.load(account, groupId) : undefined
  }

  /** Reads, changes and writes at once, so nothing that waited writes over what came meanwhile. */
  private edit(groupId: string, change: (kept: KeptHandoffs) => void): KeptHandoffs | undefined {
    const kept = this.of(groupId)
    if (!kept) return undefined
    const before = JSON.stringify(kept)
    change(kept)
    if (JSON.stringify(kept) !== before) this.store.save(kept)
    return kept
  }

  private owner(): string | undefined {
    try {
      return this.deps.owner()
    } catch {
      return undefined
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}

const itemOf = (kept: KeptHandoffs | undefined, id: string) => kept?.hands.flatMap((hand) => hand.items).find((item) => item.id === id)
function remember(kept: KeptHandoffs, messageId: string): void {
  if (!kept.posted.includes(messageId)) kept.posted = [...kept.posted, messageId].slice(-MOST_POSTED)
}
function settle(item: Item, result: { text: string } | { why: string }): void {
  item.state = 'settled'
  if ('text' in result) item.result = result.text
  else item.why = result.why
}
