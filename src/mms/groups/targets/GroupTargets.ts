import type { ChannelInfo, GroupInfo } from '../../../shared/groups'
import {
  GROUP_ITEM_STATES, isGroupItemDue, isGroupItemNote, isGroupItemNumber, isGroupItemTitle, isGroupItemUnit, MAX_GROUP_ITEMS,
  type GroupItem, type GroupItemActor, type GroupItemAsk, type GroupItemChange, type GroupItemEdit, type GroupItemMeasure, type GroupItemNew,
  type GroupItemPage, type GroupItemQuery, type GroupItemTurn, type GroupItemView, type GroupTargetsPort
} from '../../../shared/groupTargets'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'
import type { CreatorProof } from '../creator/GroupCreators'
import type { GroupService } from '../GroupService'
import { digest, TargetsStore, type KeptItem, type KeptTargets } from './targetsStore'

/** `ReportingLines.permit`: whether a bot may do this to one that reports to it, or (`handoff`) that has the same manager. */
export type ManagesPort = (ask: { groupId: string; by: string; power: 'targets' | 'delegate' | 'handoff'; to: string }) => Promise<{
  decision: { do: 'go' } | { do: 'escalate'; to: string | 'owner' } | { do: 'refuse'; code: string }
  still(): boolean
}>

export interface GroupTargetsDeps {
  groups: Pick<GroupService, 'call'>
  /** A folder of its own. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  codec: () => SecretCodec
  /** The one channel a bot of this computer answers in. */
  home: (groupId: string, botId: string) => string | undefined
  manages: ManagesPort
  /** `GroupCreators.check`: whether that bot made the Group and has its owner's say there. Asked only for a turn that is proven to be the owner's, or to go on with what they began. */
  creator?: (groupId: string, botId: string) => Promise<CreatorProof | undefined>
  now?: () => number
}

/** What the owner approved on a setup's card, with the IDs its keys stand for. */
export type TargetsSetup = {
  account: string
  groupId: string
  memberId: string
  opId: string
  /** `under`: the key of another item here. */
  items: { key: string; kind: GroupItem['kind']; botId: string; channelId: string; title: string; under?: string; due?: string; measure?: GroupItemMeasure }[]
  /** `home`: the channel that bot answers in. */
  views: (GroupItemView & { home: string })[]
}

type Seat = { botId: string; channelId: string }

/** Reads of a Group that changes meanwhile. */
const READS = 3
const ID = /^[a-f0-9]{32}$/

/**
 * The targets and tasks of this person's bots in each Group, kept on this computer.
 *
 * - They begin with the owner's yes to a setup (`setUp`). Before that no bot has any here.
 * - A bot reads the items of the channel it answers in, as everyone there may hear them. Those of another channel it reads
 *   only through a view, and only `setUp` makes one. No tool or protocol method reaches `setUp`. Whatever lets it read those,
 *   it gets them only where its answer is held to the readers it was checked for (`GroupItemTurn.carries`).
 * - A bot moves its own items and adds tasks for itself. For another bot, the reporting lines decide (`manages`).
 * - The bot that made the Group for its owner (`creator`) reads, adds and changes those of all their bots there, without a
 *   view or a reporting line, but only in a turn that the owner's own words began, or that is proven to go on with the
 *   result of work it gave for them. What another bot asks it gives nothing. It does all this as itself, never as them.
 * - Its place in the Group is read again for each call. Everything that decides is looked at once more in the same step
 *   that writes, so nothing goes on under an account, a line or an item that changed meanwhile.
 */
export class GroupTargets implements GroupTargetsPort {
  private readonly store: TargetsStore
  private readonly listeners = new Set<(change: GroupItemChange) => void>()

  constructor(private readonly deps: GroupTargetsDeps) {
    this.store = new TargetsStore(deps.root, deps.profileId, deps.codec)
  }

  async read(by: string, { groupId, itemId }: { groupId: string; itemId: string }, turn?: GroupItemTurn): Promise<GroupItem> {
    const reader = await this.reader(by, groupId, turn)
    const kept = reader.kept()
    return reader.shown(kept, reader.find(kept, itemId))
  }

  async list(by: string, { groupId, channelId, botId, after = 0 }: GroupItemQuery, turn?: GroupItemTurn): Promise<GroupItemPage> {
    const reader = await this.reader(by, groupId, turn)
    const kept = reader.kept()
    const unread = reader.elsewhere(kept) === 'closed'
    const items = kept.items.filter((item) => reader.reads(kept, item.channelId) && item.changedAt > after &&
      (channelId === undefined || item.channelId === channelId) && (botId === undefined || item.botId === botId))
    return { version: kept.version, items: items.map((item) => reader.shown(kept, item)), ...(unread ? { unread: true as const } : {}) }
  }

  async create(by: string, asked: GroupItemNew, turn?: GroupItemTurn): Promise<{ itemId: string } | GroupItemAsk> {
    const { opId, groupId, kind, botId, title, parentId, due, measure } = asked
    if (!opId || !ID.test(botId) || (kind !== 'target' && kind !== 'task') || !isGroupItemTitle(title) ||
        (due !== undefined && !isGroupItemDue(due)) || (measure !== undefined && !validMeasure(measure))) throw refusal('invalid_params')
    const itemId = digest(groupId, by, opId).slice(0, 32)
    const made = digest(kind, botId, title, parentId ?? null, due ?? null, measure ? [measure.goal, measure.now, measure.unit] : null)
    const reader = await this.reader(by, groupId, turn)
    const already = (kept: KeptTargets) => {
      const item = kept.items.find((one) => one.itemId === itemId)
      if (item && item.made !== made) throw refusal('id_conflict')
      return !!item
    }
    if (already(reader.kept())) return { itemId }
    let still = () => true
    if (reader.says()) {
      await this.theirs(groupId, reader.memberId, { botId, channelId: this.deps.home(groupId, botId) })
      still = reader.says
    } else if (botId === by) {
      // A bot's target is given to it. What it does for one is its own to plan.
      if (kind === 'target') throw refusal('access_denied')
    } else {
      const permit = await this.given(by, groupId, kind, botId)
      if ('ask' in permit) return permit
      still = permit.still
    }
    // Read here and not from the bot: an item is always in the channel its bot answers in.
    const channelId = this.deps.home(groupId, botId)
    if (!channelId) throw refusal('not_available')
    const kept = reader.kept()
    if (already(kept)) return { itemId }
    if (!still()) throw refusal('stale_revision')
    if (parentId !== undefined && reader.find(kept, parentId).kind === 'task' && kind === 'target') throw refusal('invalid_params')
    if (kept.items.length >= MAX_GROUP_ITEMS) throw refusal('limit')
    this.put(kept, [this.fresh(kept, { itemId, made, kind, botId, channelId, title, parentId, due, measure, by: { botId: by } })])
    return { itemId }
  }

  async change(by: string, edit: GroupItemEdit, turn?: GroupItemTurn): Promise<{ item: GroupItem } | GroupItemAsk> {
    const { opId, groupId, itemId, expectedRevision, state, note, now, title, due } = edit
    if (!opId || !Number.isSafeInteger(expectedRevision) || [state, note, now, title, due].every((one) => one === undefined) ||
        (state !== undefined && !GROUP_ITEM_STATES.includes(state)) || (note !== undefined && !isGroupItemNote(note)) ||
        (now !== undefined && !isGroupItemNumber(now)) || (title !== undefined && !isGroupItemTitle(title)) ||
        (due !== undefined && !isGroupItemDue(due))) throw refusal('invalid_params')
    const request = digest(by, expectedRevision, state ?? null, note ?? null, now ?? null, title ?? null, due ?? null)
    const reader = await this.reader(by, groupId, turn)
    const first = reader.find(reader.kept(), itemId)
    let still = () => true
    if (reader.says()) {
      await this.theirs(groupId, reader.memberId, first)
      still = reader.says
    } else if (first.botId !== by) {
      const permit = await this.managed(by, groupId, first.kind, first.botId)
      if ('ask' in permit) return permit
      still = permit.still
    } else if ((title !== undefined || due !== undefined) && !isBot(first.madeBy, by)) {
      // What it was asked for, and by when, is whoever gave it to decide.
      throw refusal('access_denied')
    }
    const kept = reader.kept()
    const item = reader.find(kept, itemId)
    if (item.last?.opId === opId) {
      if (item.last.request !== request) throw refusal('id_conflict')
      return { item: reader.shown(kept, item) }
    }
    if (!still() || item.revision !== expectedRevision) throw refusal('stale_revision')
    if (now !== undefined && !item.measure) throw refusal('invalid_params')
    const next: KeptItem = {
      ...item,
      ...(state === undefined ? {} : { state }),
      ...(note === undefined ? {} : { note: note || undefined }),
      ...(title === undefined ? {} : { title }),
      ...(due === undefined ? {} : { due }),
      ...(now === undefined ? {} : { measure: { ...item.measure!, now } }),
      revision: item.revision + 1,
      changedAt: kept.version + 1,
      changedBy: { botId: by },
      updatedAt: this.now(),
      last: { opId, request }
    }
    return { item: reader.shown(this.put(kept, [next]), next) }
  }

  onChange(listener: (change: GroupItemChange) => void): () => void {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  /**
   * Keeps what the owner approved, all of it in one write. `approved`: whether that yes still holds. It adds to what is
   * there and changes none of it. Repeated with its `opId`, it does nothing more.
   */
  async setUp(setup: TargetsSetup, approved: () => boolean): Promise<void> {
    const { account, groupId, memberId, opId, items, views } = setup
    const keys = new Map(items.map((item) => [item.key, item]))
    const seats = [...items, ...views.map(({ botId, home }) => ({ botId, channelId: home }))]
    if (!ID.test(groupId) || !ID.test(memberId) || !opId || keys.size !== items.length ||
        !items.every((item) => ID.test(item.botId) && ID.test(item.channelId) && isGroupItemTitle(item.title) &&
          (item.under === undefined || keys.has(item.under)) && (item.due === undefined || isGroupItemDue(item.due)) &&
          (item.measure === undefined || validMeasure(item.measure))) ||
        !views.every((view) => ID.test(view.botId) && ID.test(view.channelId) && ID.test(view.home))) throw refusal('invalid_params')
    const request = digest(memberId, items.map((item) => [item.key, item.kind, item.botId, item.channelId, item.title, item.under ?? null, item.due ?? null, item.measure ? [item.measure.goal, item.measure.now, item.measure.unit] : null]),
      views.map(({ botId, home, channelId }) => [botId, home, channelId]))
    const none: KeptTargets = { v: 1, profile: this.deps.profileId, account, groupId, memberId, version: 0, items: [], views: [], setups: [] }
    const before = () => {
      if (this.mine() !== account) throw refusal('unavailable')
      const kept = this.store.load(account, groupId)
      // Someone who left and came back is another member: what was approved before was not approved for them.
      const mine = kept?.memberId === memberId ? kept : undefined
      const done = mine?.setups.find((one) => one.opId === opId)
      if (done && done.request !== request) throw refusal('id_conflict')
      return { done: !!done, kept: mine ?? none }
    }
    if (before().done) return
    const { bots, channels } = await this.working(groupId, memberId, seats, views.map(({ channelId }) => channelId))
    if (!seats.every(({ botId }) => bots.has(botId)) || !views.every(({ channelId }) => channels.has(channelId))) throw refusal('not_available')
    // Another setup, a change of account or a withdrawn yes can have come while the Group was read.
    const { done, kept } = before()
    if (done) return
    if (!approved()) throw refusal('not_confirmed')
    if (kept.items.length + items.length > MAX_GROUP_ITEMS) throw refusal('limit')
    const idOf = (key: string) => digest(groupId, 'setup', opId, key).slice(0, 32)
    const fresh = items.map(({ key, under, ...item }) =>
      this.fresh(kept, { ...item, itemId: idOf(key), made: digest(opId, key), ...(under === undefined ? {} : { parentId: idOf(under) }), by: 'owner' }))
    const added = views.filter((view) => !kept.views.some((one) => one.botId === view.botId && one.channelId === view.channelId)).map(({ botId, channelId }) => ({ botId, channelId }))
    this.put({ ...kept, views: [...kept.views, ...added], setups: [...kept.setups, { opId, request }] }, fresh)
  }

  /** Whether the owner approved any for this Group, so its bots get the tools. One that can't be read says so when used. */
  has(groupId: string): boolean {
    try {
      const account = this.deps.owner()
      return !!account && !!this.store.load(account, groupId)
    } catch {
      return true
    }
  }

  /**
   * Another one with every change of the views a bot has, and undefined without any. Words made from one go out only while it
   * is the same. Throws while that can't be told.
   */
  pin(groupId: string, botId: string): string | undefined {
    const account = this.mine()
    const kept = this.has(groupId) ? this.store.load(account, groupId) : undefined
    const channels = kept?.views.filter((view) => view.botId === botId).map(({ channelId }) => channelId).sort()
    return channels?.length ? digest(kept!.memberId, channels) : undefined
  }

  /** This profile left or deleted that Group: all of it goes, whichever account's it is. */
  left(groupId: string): void {
    this.store.deleteGroup(groupId)
  }

  /** What a bot may read now. `kept` reads the file anew, and with it the views, right before they are used. */
  private async reader(by: string, groupId: string, turn?: GroupItemTurn) {
    const account = this.mine()
    const kept = () => {
      if (this.mine() !== account) throw refusal('unavailable')
      const now = this.store.load(account, groupId)
      // Nothing was approved for this Group.
      if (!now) throw refusal('not_available')
      return now
    }
    const home = this.deps.home(groupId, by)
    if (!home) throw refusal('access_denied')
    const { memberId, views, items } = kept()
    const proof = forOwner(turn) ? await this.creatorOf(groupId, by) : undefined
    // Read at each use: the turn and the proof can end while a call runs.
    const says = () => proof?.still() === true && forOwner(turn)
    const viewed = [...views.filter(({ botId }) => botId === by), ...(proof ? items : [])].map(({ channelId }) => channelId)
    const { bots, channels } = await this.working(groupId, memberId, [{ botId: by, channelId: home }], viewed)
    if (!bots.has(by)) throw refusal('access_denied')
    const may = (now: KeptTargets, channelId: string) =>
      channels.has(channelId) && (says() || now.views.some((view) => view.botId === by && view.channelId === channelId))
    // Asked last, right before what it is asked for is given: from then on the answer is held to its readers.
    const carries = () => turn?.carries?.() === true
    const reads = (now: KeptTargets, channelId: string) => channelId === home || (may(now, channelId) && carries())
    return {
      kept,
      memberId,
      says,
      reads,
      /** Of all other channels at once, as a list also tells what is not there. `none`: it may read no other one. */
      elsewhere: (now: KeptTargets): 'none' | 'open' | 'closed' =>
        !says() && !viewed.some((channelId) => channelId !== home && may(now, channelId)) ? 'none' : carries() ? 'open' : 'closed',
      find: (now: KeptTargets, itemId: string): KeptItem => {
        const item = now.items.find((one) => one.itemId === itemId)
        // One it may not read and one that is not there sound the same.
        if (!item || !reads(now, item.channelId)) throw refusal('not_found')
        return item
      },
      shown: (now: KeptTargets, { made: _made, last: _last, parentId, ...item }: KeptItem): GroupItem => {
        const parent = parentId && now.items.find((one) => one.itemId === parentId)
        return structuredClone({ ...item, ...(parent && reads(now, parent.channelId) ? { parentId } : {}) })
      }
    }
  }

  /** No answer to it is never a yes: the bot then has what any other has. */
  private async creatorOf(groupId: string, by: string): Promise<CreatorProof | undefined> {
    try {
      return await this.deps.creator?.(groupId, by)
    } catch (error) {
      console.warn('[groups] whether a bot made its Group could not be told', { code: (error as { code?: unknown } | null)?.code ?? 'unknown' })
      return undefined
    }
  }

  /** The owner's say reaches their own bots alone, each while it works in its channel. */
  private async theirs(groupId: string, memberId: string, { botId, channelId }: { botId: string; channelId?: string }): Promise<void> {
    if (!channelId || !(await this.working(groupId, memberId, [{ botId, channelId }], [])).bots.has(botId)) throw refusal('not_available')
  }

  /** Whether a bot may give another one an item: a task also to one beside it, which it can't change afterwards. */
  private async given(by: string, groupId: string, kind: GroupItem['kind'], to: string): Promise<{ still(): boolean } | GroupItemAsk> {
    if (kind === 'target') return this.managed(by, groupId, kind, to)
    const { decision, still } = await this.deps.manages({ groupId, by, power: 'delegate', to })
    if (decision.do === 'refuse' && decision.code === 'not_in_line') return this.managed(by, groupId, kind, to, 'handoff')
    return this.settled(decision, still)
  }

  private async managed(by: string, groupId: string, kind: GroupItem['kind'], to: string, power: 'targets' | 'delegate' | 'handoff' = kind === 'target' ? 'targets' : 'delegate'): Promise<{ still(): boolean } | GroupItemAsk> {
    const { decision, still } = await this.deps.manages({ groupId, by, power, to })
    return this.settled(decision, still)
  }

  private settled(decision: Awaited<ReturnType<ManagesPort>>['decision'], still: () => boolean): { still(): boolean } | GroupItemAsk {
    if (decision.do === 'escalate') return { ask: decision.to }
    if (decision.do === 'refuse') throw refusal(decision.code === 'away' ? 'not_available' : 'access_denied')
    return { still }
  }

  private fresh(kept: KeptTargets, { by, ...item }: Pick<KeptItem, 'itemId' | 'made' | 'kind' | 'botId' | 'channelId' | 'title' | 'parentId' | 'due' | 'measure'> & { by: GroupItemActor }): KeptItem {
    const at = this.now()
    return { ...item, groupId: kept.groupId, state: 'open', revision: 1, changedAt: kept.version + 1, madeBy: by, changedBy: by, createdAt: at, updatedAt: at }
  }

  /** Writes the next version, and tells of it once it is on the disk. */
  private put(kept: KeptTargets, changed: KeptItem[]): KeptTargets {
    const before = new Map(kept.items.map((item) => [item.itemId, item]))
    const now = new Map(changed.map((item) => [item.itemId, item]))
    const next = {
      ...kept,
      version: kept.version + 1,
      items: [...kept.items.map((item) => now.get(item.itemId) ?? item), ...changed.filter(({ itemId }) => !before.has(itemId))]
    }
    this.store.save(next)
    for (const { made: _made, last: _last, ...item } of changed) {
      const was = before.get(item.itemId)?.state
      for (const listener of this.listeners) {
        try {
          listener(structuredClone({ version: next.version, item, ...(was ? { before: was } : {}) }))
        } catch (error) {
          console.warn('[groups] a change of a target could not be passed on', { error: (error as Error)?.name })
        }
      }
    }
    return next
  }

  /** Which of these bots are the owner's and in their channel, and which channels the owner is in, at one revision. */
  private async working(groupId: string, memberId: string, seats: readonly Seat[], viewed: readonly string[]) {
    for (let n = 0; n < READS; n++) {
      const info: GroupInfo = await this.deps.groups.call('groups.info', { groupId })
      if (info.myMemberId !== memberId) throw refusal('access_denied')
      const read = new Map<string, ChannelInfo | undefined>()
      for (const channelId of new Set([...seats.map((seat) => seat.channelId), ...viewed])) {
        read.set(channelId, await this.deps.groups.call('groups.channels.info', { groupId, channelId }).catch((error: unknown) => {
          // This one channel is closed to the owner. Anything else says nothing about it.
          if ((error as { code?: unknown } | null)?.code === 'access_denied') return undefined
          throw error
        }))
      }
      if ([...read.values()].some((channel) => channel && channel.revision !== info.revision)) continue
      const open = (channelId: string) => {
        const channel = read.get(channelId)
        return channel?.memberIds.includes(memberId) ? channel : undefined
      }
      return {
        bots: new Set(seats.filter(({ botId, channelId }) => {
          const bot = info.bots.find((one) => one.botId === botId)
          const channel = open(channelId)
          return !!bot && !bot.inactive && bot.ownerMemberId === memberId && !!channel && (channel.isGeneral || channel.botIds.includes(botId))
        }).map(({ botId }) => botId)),
        channels: new Set(viewed.filter(open))
      }
    }
    throw refusal('cannot_check')
  }

  private mine(): string {
    const account = this.deps.owner()
    if (!account) throw refusal('unavailable')
    return account
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}

/** Whether the turn is the owner's, or goes on with what they began. A new way for one to begin gives nothing until it is named here. */
const forOwner = (turn?: GroupItemTurn) => (turn?.begun?.by === 'owner' || turn?.begun?.by === 'continued') && turn.begun.still() === true
const isBot = (actor: GroupItemActor, botId: string) => actor !== 'owner' && actor.botId === botId
const validMeasure = ({ goal, now, unit }: GroupItemMeasure) => isGroupItemNumber(goal) && isGroupItemNumber(now) && isGroupItemUnit(unit)
