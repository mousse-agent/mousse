import { createStore } from 'zustand/vanilla'
import {
  cutBefore, emptyCopy, groupList, isBehind, MAIN_LIST, raised, trimmed, unpackCopy, withEvent, withMessages, withPage, withRead, type GroupCopy
} from '../../shared/groupCopy'
import { GROUP_MESSAGE_IDS, GROUP_SENT_IDS, isExpired, type GroupMessage, type GroupMessageCalls, type GroupMessagePage } from '../../shared/groupMessages'
import { GROUP_CACHED, type GroupCachedInput, type GroupCachedReply, type GroupForgotten, type GroupInfo, type GroupSummary, type GroupWatched, type GroupWatchEvent } from '../../shared/groups'
import { createGroupEarlier } from './groupEarlier'
import type { GroupOutbox } from './groupOutbox'
import type { GroupPictures } from './groupPictures'
import { readRetry, type ReadRetry } from './groupReads'
import { useGroupsStore, type GroupView } from './groupsStore'

type Calls = GroupMessageCalls & { [GROUP_CACHED]: [GroupCachedInput, GroupCachedReply] }
type MessagesEvent = Extract<GroupWatchEvent, { reason: 'messages' | 'reset' | 'read' }>
type People = Pick<GroupInfo, 'members' | 'bots'>
/** A channel as this window holds it, with the people and bots that wrote in it. `stale`: changes of it may have been missed, so its next page takes its place. */
export type ShownChannel = People & { copy: GroupCopy; stale?: true }

/** What a channel is read by: its view, or its row in the list before that. */
type Place = { group: Pick<GroupInfo, 'groupId' | 'myMemberId'>; channel: Pick<GroupView['channel'], 'channelId'> }
/** A page asked for before the channel had a view. `done`: it was answered, so a change that was missed says no more. */
type FirstPage = { page: Promise<GroupMessagePage>; since: string; done?: true }

/** Channels whose messages a window keeps, so switching back shows them at once. */
const SHOWN_CHANNELS = 20
/** What is kept of a channel that is not on screen: its newest messages, and the replies read last. */
const OFF_SCREEN = { messages: 240, replies: 8 }
/** A page that is older than what came live meanwhile is asked for again this often, then after a pause like one that failed. */
const TRIES = 3
/** From so many numbers before the message somebody reads their channel is read again, so there is some of it above. */
const ABOVE = 20n
/** How long a message of ours that came live waits for the receipt of its send, before the server is asked which it is. */
const RECEIPT_MS = 1_500

const state = useGroupsStore.getState
const failed = (code: string) => Object.assign(new Error(), { code })
/** The replies of a message are named by it, and the main list is not named. */
const inList = (list: string) => (list === MAIN_LIST ? {} : { parentId: list })
const scopeOf = (groupId = '', channelId = '') => JSON.stringify([groupId, channelId])
export const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/**
 * The messages of the channels shown lately, as their servers have them. A page brings them, live updates keep them, and
 * both replace a message whole (`groupCopy`). Live updates go on by themselves for every channel kept here, so one that
 * is opened again shows how it is now.
 */
export function createGroupHistory(port: {
  call<M extends keyof Calls>(method: M, input: Calls[M][0]): Promise<Calls[M][1]>
  key(view: GroupView): string
  channelKey(group: Place['group'], channelId: string): string
  /** The view is on screen, and this window may still ask for it. */
  current(view: GroupView): boolean
  /** Until MMS knows that the window shows again: it would refuse what is asked before. */
  shows(): Promise<unknown> | undefined
  outbox(): GroupOutbox
  /** The number of the message a reader who scrolled up is at, in the channel on screen. */
  reading(): string | undefined
  /** The view whose messages its server gave last: `read` says so, `isRead` asks. */
  read(view: GroupView): void
  isRead(view: GroupView): boolean
  /** The channel on screen is to be read again. */
  invalidate(): void
  /** Access to all Groups, to one or to a channel was lost: nothing else of it stays either. */
  lost(groupId?: string, channelId?: string): void
  forgetFiles(groupId?: string, channelId?: string): void
  pictures: Pick<GroupPictures, 'put' | 'forget'>
}) {
  const store = createStore(() => ({
    /** Least recently shown first. */
    channels: new Map<string, ShownChannel>(),
    /** The channel being opened, and how many of its messages were unread before that. `read`: its newest ones are here. */
    opened: undefined as { target: object | null; unread: number; read: boolean } | undefined
  }))
  const at = (id: string) => scopeOf(...(JSON.parse(id) as [string, string]))
  const onScreen = () => {
    const { view } = state()
    return view && port.current(view) ? view : undefined
  }

  // How far the messages of a channel are past their time, or were removed, since this window runs. Nothing lifts it: not
  // a channel that starts over or is opened again, and not a server that still has them, or has them back from a backup.
  const over = new Map<string, string>()
  function raise(scope: string, upTo = '0'): string | undefined {
    if (BigInt(upTo) > BigInt(over.get(scope) ?? '0')) over.set(scope, upTo)
    return over.get(scope)
  }
  function set(id: string, shown: ShownChannel | undefined, opened = false) {
    const channels = new Map(store.getState().channels)
    if (opened || !shown) channels.delete(id)
    if (shown) channels.set(id, { ...shown, copy: raised(shown.copy, raise(at(id), shown.copy.floor)) })
    while (channels.size > SHOWN_CHANNELS) channels.delete(channels.keys().next().value!)
    const view = onScreen()
    const shows = view && port.key(view)
    // The one on screen keeps all that was read. The others give back what was read of them page by page.
    for (const [other, kept] of channels) if (other !== id && other !== shows) channels.set(other, { ...kept, copy: trimmed(kept.copy, OFF_SCREEN) })
    store.setState({ channels })
  }
  function each(groupId: string, channelId: string, change: (shown: ShownChannel, id: string) => ShownChannel) {
    for (const [id, shown] of store.getState().channels) {
      if (at(id) !== scopeOf(groupId, channelId)) continue
      const next = change(shown, id)
      if (next !== shown) set(id, next)
    }
  }

  // Losses of access or of the account so far: of all Groups, of a Group, or of a channel.
  const losses = new Map<string, number>()
  function lose(groupId?: string, channelId?: string) {
    port.lost(groupId, channelId)
    port.forgetFiles(groupId, channelId)
    if (groupId === undefined) port.pictures.forget()
    earlier.forget((id) => {
      const [group, channel] = JSON.parse(id) as string[]
      return (groupId ?? group) === group && (channelId ?? channel) === channel
    })
    const scope = scopeOf(groupId, channelId)
    losses.set(scope, (losses.get(scope) ?? 0) + 1)
  }
  /** Changes when this channel is lost, so nothing asked for before that is shown. Losing another one changes nothing. */
  const holds = (groupId: string, channelId: string) =>
    [scopeOf(), scopeOf(groupId), scopeOf(groupId, channelId)].map((scope) => losses.get(scope) ?? 0).join()
  const holdsView = ({ group, channel }: Place) => holds(group.groupId, channel.channelId)
  function forget(about: (id: string) => boolean) {
    store.setState((s) => ({ channels: new Map([...s.channels].filter(([id]) => !about(id))) }))
  }

  // How far the live updates of each watched channel have come here, as long as none was missed.
  const lines = new Map<string, { place: string; clock: string }>()
  /**
   * The channels of a Group that are live from here on, each from its place. It is told in the same stream as the
   * changes, so a channel shown from another place missed some, and is read again.
   */
  function covered(groupId: string, channels: readonly GroupWatched[]) {
    ended(groupId, new Set(channels.map((c) => c.channelId)))
    const view = onScreen()
    const open = view && port.key(view)
    let again = false
    for (const { channelId, place, floor } of channels) {
      const scope = scopeOf(groupId, channelId)
      const goesOn = lines.get(scope)?.place === place
      if (!goesOn) lines.set(scope, { place, clock: '0' })
      each(groupId, channelId, ({ stale: was, ...shown }, id) => {
        const stale = was || !(goesOn ? shown.copy.place !== undefined : shown.copy.place === place)
        // One that waits for its page from this place already gets it.
        if (stale && id === open && !(was && goesOn)) again = true
        return { ...shown, copy: raised(shown.copy, floor), ...(stale ? { stale } : {}) }
      })
    }
    if (again) port.invalidate()
  }
  /** No live updates of a Group any more, but for the channels `left`. */
  function ended(groupId: string, left: ReadonlySet<string> = new Set()) {
    for (const scope of [...lines.keys()]) {
      const [group, channel] = JSON.parse(scope) as string[]
      if (group === groupId && !left.has(channel)) lines.delete(scope)
    }
  }

  // The last live word of channels where a message of ours came whose send got no answer yet. It would stand there twice.
  const unsettled = new Map<string, Extract<MessagesEvent, { reason: 'messages' }>>()
  const doubtful = (id: string, messages: readonly GroupMessage[]) => port.outbox().doubtful(id, messages, (JSON.parse(id) as string[])[2])
  /** Shows what waited for a send to be settled. `asked`: the server said which messages are ours. */
  function settle(id: string, asked = false) {
    const last = unsettled.get(id)
    const shown = store.getState().channels.get(id)
    if (!last || (!asked && shown && doubtful(id, shown.copy.arriving ?? []).length)) return
    unsettled.delete(id)
    if (shown) set(id, { ...shown, copy: withEvent(shown.copy, { ...last, messages: [] }) })
  }
  /** A change told live. */
  function heard(event: MessagesEvent) {
    const { groupId, channelId } = event
    const line = lines.get(scopeOf(groupId, channelId))
    if (!line) return
    line.place = event.place
    if (event.reason === 'messages') line.clock = event.clock
    if (event.reason === 'reset') raise(scopeOf(groupId, channelId), event.floor)
    each(groupId, channelId, (shown, id) => {
      if (event.reason !== 'messages') return { ...shown, copy: withEvent(shown.copy, event) }
      // Its next page has this.
      if (shown.stale || shown.copy.place === undefined) return shown
      let next: typeof event = event
      if (!event.more && doubtful(id, [...(shown.copy.arriving ?? []), ...event.messages]).length) {
        next = { ...event, more: true }
        if (!unsettled.has(id))
          setTimeout(() => {
            const view = onScreen()
            if (unsettled.has(id) && view && port.key(view) === id) port.invalidate()
          }, RECEIPT_MS)
        unsettled.set(id, event)
      } else if (!event.more) unsettled.delete(id)
      const copy = withEvent(shown.copy, next)
      port.outbox().read(id, copy.head)
      return { ...shown, copy }
    })
    const view = onScreen()
    if (view?.group.groupId !== groupId || view.channel.channelId !== channelId) return
    void seen(view)
    void complete(view)
  }

  /** What the person read of a channel, for its row in the list. `replies`: how many unread replies they read just now. */
  function mark(groupId: string, channelId: string, { unread, replies = 0, maxRead }: { unread?: number; replies?: number; maxRead?: string }) {
    const before = state().groups.find((g) => g.groupId === groupId)?.channels.find((c) => c.channelId === channelId)
    if (!before) return
    const now = {
      ...before,
      unread: unread ?? before.unread,
      unreadReplies: Math.max(0, before.unreadReplies - replies),
      ...(maxRead !== undefined && (before.maxRead === undefined || BigInt(maxRead) > BigInt(before.maxRead)) ? { maxRead } : {})
    }
    if (before.unread === now.unread && before.unreadReplies === now.unreadReplies && before.maxRead === now.maxRead) return
    useGroupsStore.setState((s) => ({
      groups: s.groups.map((g) => (g.groupId !== groupId ? g : { ...g, channels: g.channels.map((c) => (c.channelId === channelId ? now : c)) }))
    }))
  }
  /** The person read a list up to `maxRead`: here, and in the row of its channel. `unread`: what is left of it. */
  function read(view: GroupView, list: string, { maxRead, unread }: { maxRead: string; unread: number }, told = maxRead) {
    const { groupId } = view.group
    const { channelId } = view.channel
    if (list === MAIN_LIST) {
      each(groupId, channelId, (one) => ({ ...one, copy: withRead(one.copy, { maxRead }) }))
      return mark(groupId, channelId, { unread, maxRead: told })
    }
    const before = store.getState().channels.get(port.key(view))?.copy.messages.get(list)?.replies?.unread ?? 0
    each(groupId, channelId, (one) => ({ ...one, copy: withRead(one.copy, { parentId: list, maxRead, unread }) }))
    mark(groupId, channelId, { replies: before - unread })
  }

  /** The lists somebody can see now: of a channel, its own or the replies to one of its messages. */
  const onShow = new Set<{ id: string; list: string }>()
  function show(view: GroupView, list = MAIN_LIST) {
    const one = { id: port.key(view), list }
    onShow.add(one)
    void seen(view)
    return () => void onShow.delete(one)
  }
  /** Whether what comes into this list is read as it comes. */
  const sees = (view: GroupView, list: string) => !pageHidden() && [...onShow].some((one) => one.id === port.key(view) && one.list === list)
  const marking = new Set<string>()
  /** Messages of others that came live into a list on screen are read, once somebody can see the window. */
  async function seen(view: GroupView): Promise<void> {
    const id = port.key(view)
    await Promise.all([...onShow].filter((one) => one.id === id).map((one) => seenIn(view, one.list)))
  }
  async function seenIn(view: GroupView, list: string): Promise<void> {
    const { groupId, myMemberId } = view.group
    const { channelId } = view.channel
    const id = port.key(view)
    const shown = store.getState().channels.get(id)
    const stretch = shown?.copy.lists.get(list)
    const newest = shown && groupList(shown.copy, list).filter((m) => m.botId || m.memberId !== myMemberId).at(-1)?.sequence
    // Opening it says so itself, once.
    if (list === MAIN_LIST && store.getState().opened) return
    if (marking.has(id + list) || pageHidden() || !port.current(view) || !stretch?.live || shown?.stale || newest === undefined || BigInt(newest) <= BigInt(stretch.maxRead ?? '0')) return
    const since = holdsView(view)
    marking.add(id + list)
    try {
      const told = port.shows()
      if (told) await told
      const { maxRead, unread } = await port.call('groups.messages.read', { groupId, channelId, ...inList(list), sequence: newest })
      if (since !== holdsView(view)) return
      read(view, list, { maxRead: BigInt(maxRead) > BigInt(newest) ? maxRead : newest, unread }, maxRead)
    } catch {
      // It stays unread until the next message, or until the channel or the window shows again.
      return
    } finally {
      marking.delete(id + list)
    }
    // Another one came meanwhile, and it is still on screen.
    if (sees(view, list)) return seenIn(view, list)
  }
  /** Messages being read by their ID, in this state of theirs. */
  const completing = new Set<string>()
  /** A live message that did not fit shows as far as it came, and is read whole. */
  async function complete(view: GroupView) {
    const { groupId } = view.group
    const { channelId } = view.channel
    const stateOf = (m: GroupMessage) => m.messageId + m.clock
    const parts = [...(store.getState().channels.get(port.key(view))?.copy.messages.values() ?? [])].filter((m) => m.partial && !completing.has(stateOf(m))).slice(-GROUP_MESSAGE_IDS)
    if (!parts.length) return
    for (const part of parts) completing.add(stateOf(part))
    await take(groupId, channelId, () => port.call('groups.messages.get', { groupId, channelId, messageIds: parts.map((m) => m.messageId) }).then((reply) => reply.messages)).catch(() => undefined)
    for (const part of parts) completing.delete(stateOf(part))
  }
  /** Messages a call answered with, each as it stands now. */
  async function take(groupId: string, channelId: string, ask: () => Promise<readonly GroupMessage[]>) {
    const since = holds(groupId, channelId)
    const messages = await ask()
    if (since === holds(groupId, channelId)) put(groupId, channelId, messages)
  }
  const put = (groupId: string, channelId: string, messages: readonly GroupMessage[]) =>
    each(groupId, channelId, (shown) => ({ ...shown, copy: withMessages(shown.copy, messages) }))

  /** The number a reader who scrolled up is at, when that is among the older messages that this lacks. */
  function above(copy: GroupCopy): bigint | undefined {
    const at = port.reading()
    const part = copy.lists.get(MAIN_LIST)
    return at !== undefined && part?.older && BigInt(at) < BigInt(part.from) ? BigInt(at) : undefined
  }
  const restoring = new Map<string, Promise<void>>()
  /** Shows what this computer kept of a listed channel while its details and new messages are read. */
  function restore(group: GroupSummary, channelId: string): Promise<void> {
    const id = port.channelKey(group, channelId)
    if (store.getState().channels.has(id)) return Promise.resolve()
    const running = restoring.get(id) ?? fetchKept(group, channelId, id).finally(() => restoring.delete(id))
    restoring.set(id, running)
    return running
  }
  async function fetchKept({ groupId }: GroupSummary, channelId: string, id: string) {
    // A failure here is not one of the Group: its own reads say what is wrong.
    const since = holds(groupId, channelId)
    const page = await port.call(GROUP_CACHED, { groupId, channelId }).then((reply) => reply?.page, () => null)
    const s = state()
    const listed = s.groups.find((g) => g.groupId === groupId)
    if (
      !page ||
      since !== holds(groupId, channelId) ||
      s.target?.groupId !== groupId ||
      s.target.channelId !== channelId ||
      page.groupId !== groupId ||
      page.channelId !== channelId ||
      page.myMemberId !== listed?.myMemberId ||
      port.channelKey(listed, channelId) !== id ||
      !listed.channels.some((c) => c.channelId === channelId) ||
      store.getState().channels.has(id)
    )
      return
    const { groupId: _g, channelId: _c, myMemberId: _m, members, bots, pictures, ...packed } = page
    const kept = unpackCopy(packed)
    // A kept message is no proof that a send without an answer arrived, and beside that send it may be there twice. What
    // is kept is shown up to the first such message, and the server is asked for the rest.
    const [first] = doubtful(id, groupList(kept))
    const copy = first ? cutBefore(kept, first.sequence) : kept
    if (!groupList(copy).length && first) return
    // Who reads further up is not taken to the newest messages for a moment.
    if (above(copy) !== undefined) return
    const line = lines.get(scopeOf(groupId, channelId))
    // First, so the messages show with their faces at once.
    if (pictures) port.pictures.put(pictures)
    set(id, { copy, members, bots, ...(line && line.place !== copy.place ? { stale: true } : {}) }, true)
    port.outbox().read(id, copy.head)
  }

  /**
   * One page of a read that began at `since`. Once access or the account is lost that read shows nothing more and asks
   * for nothing more, whether its last request was answered or failed.
   *
   * The Group's client is asked which messages are sends of ours that got no answer. Those are confirmed before the page
   * is given back, so none is shown beside itself, and what it said goes no further.
   */
  async function ask<M extends 'groups.open' | 'groups.history'>(view: Place, method: M, input: Calls[M][0], since: string, wanted: () => boolean): Promise<GroupMessagePage> {
    const { groupId } = view.group
    const { channelId } = view.channel
    const id = port.channelKey(view.group, channelId)
    const outbox = port.outbox()
    const asked = new Set<string>()
    const unasked = () => outbox.unsure(id).filter((one) => !asked.has(one)).slice(0, GROUP_SENT_IDS)
    async function once(method: 'groups.open' | 'groups.history', input: Calls['groups.history'][0], clientMessageIds: string[]) {
      const stopped = () => !wanted() || since !== holdsView(view)
      if (stopped()) throw failed('offline')
      for (const one of clientMessageIds) asked.add(one)
      const page = await port.call(method, clientMessageIds.length ? { ...input, clientMessageIds } : input)
      if (stopped() || page.groupId !== groupId || page.channelId !== channelId) throw failed('offline')
      outbox.arrived(id, page.messages)
      return page
    }
    const page = await once(method, input, unasked())
    // More of them than one request may ask about, or one sent while it was on its way: these messages are looked at
    // again for the rest. That does not mark anything as read.
    for (let rest = unasked(); rest.length; rest = unasked()) {
      const again = doubtful(id, page.messages)
      if (!again.length) break
      const from = BigInt(again[0].sequence)
      for (let before = BigInt(again.at(-1)!.sequence) + 1n; before > from; ) {
        const { from: first, older } = await once('groups.history', { ...input, before: String(before) }, rest)
        if (!older) break
        before = BigInt(first)
      }
    }
    return { ...page, messages: page.messages.map(({ clientMessageId: _, ...message }) => message) }
  }
  /**
   * Reads a page of a list and shows it with the rest of its channel, and with the `people` and bots of the Group.
   * `anew`: in place of what is shown of the channel.
   */
  async function add(
    view: Place, method: 'groups.open' | 'groups.history', list: string, { anew, ...asked }: { before?: string; after?: string; anew?: true }, since: string,
    wanted: () => boolean, people: (page: GroupMessagePage) => People | Promise<People>
  ): Promise<GroupMessagePage> {
    const told = port.shows()
    if (told) await told
    // Opening marks as read, and nobody can see it: MMS answers the same for one that was on its way.
    if (method === 'groups.open' && pageHidden()) throw failed('withdrawn')
    const { group, channel } = view
    const id = port.channelKey(group, channel.channelId)
    const scope = at(id)
    for (let tries = 0; tries < TRIES; tries++) {
      const line = lines.get(scope)
      const read = await ask(view, method, { groupId: group.groupId, channelId: channel.channelId, ...inList(list), ...asked }, since, wanted)
      const { members, bots } = await people(read)
      if (!wanted() || since !== holdsView(view)) throw failed('offline')
      // The page a channel opens with names every message with unread replies, or there is none.
      const page = method === 'groups.open' && list === MAIN_LIST ? { ...read, repliesTo: read.repliesTo ?? [] } : read
      const shown = store.getState().channels.get(id)
      const newest = anew || (list === MAIN_LIST && asked.before === undefined && asked.after === undefined)
      // While nothing is told live, only a page can say that the server went back to an earlier state.
      const known = !anew && shown && !shown.stale && (line || !newest || !isBehind(shown.copy, page)) ? shown.copy : undefined
      // The channel starts over meanwhile, with its own newest page. This one belongs to what was there.
      if (!known && !newest && (shown || asked.before !== undefined)) return page
      // Its updates began while it was read: what changed between the two was not told.
      const missed = !known && line !== lines.get(scope)
      const copy = withPage(known ?? emptyCopy(missed ? {} : line), page, asked)
      if (!copy) continue
      // The reader is further up than this reaches: from there on all of it is read first, and nothing moves for them.
      const reading = newest && !anew ? above(copy) : undefined
      if (reading !== undefined) {
        const start = { after: String(reading > ABOVE ? reading - ABOVE : 0n), anew: true as const }
        for (let next = await add(view, 'groups.history', list, start, since, wanted, people); next.newer; )
          next = await add(view, 'groups.history', list, { after: next.to }, since, wanted, people)
        continue
      }
      set(id, { copy, members, bots, ...(missed ? { stale: true } : {}) }, asked.before === undefined)
      settle(id, true)
      if (missed) port.invalidate()
      return page
    }
    throw failed('unavailable')
  }

  // The list that could not be read, a channel's own and one of replies, until it is or another one is opened.
  const failing = new Map<'channel' | 'replies', { id: string; error: unknown; retry: ReadRetry }>()
  // The pages that were asked for before the views they are for.
  const firsts = new WeakMap<GroupView, FirstPage>()
  /**
   * Asks for the newest messages of the channel that is being opened, before anything else is asked about it, and shows
   * them once everybody who wrote them has a name: from what is shown of the Group, or from its `details`. `wanted`:
   * this opening goes on. Gives back what hands the page to the view it leads to, whose `open` says that it was read.
   */
  function first(group: GroupSummary, channelId: string, details: () => Promise<GroupInfo>, wanted: () => boolean): ((view: GroupView) => void) | undefined {
    const id = port.channelKey(group, channelId)
    const { target, view: on } = state()
    // It is on screen, and only read again.
    if (on && port.key(on) === id && store.getState().channels.has(id)) return undefined
    if (store.getState().opened?.target !== target)
      store.setState({ opened: { target, unread: group.channels.find((c) => c.channelId === channelId)?.unread ?? 0, read: false } })
    const last = failing.get('channel')
    // Nobody can see it, or its server asked to wait: `open` sees to that.
    if (pageHidden() || (last?.id === id + MAIN_LIST && last.retry.held())) return undefined
    const place = { group, channel: { channelId } }
    let view: GroupView | undefined
    const asked: FirstPage = {
      since: holdsView(place),
      page: add(place, 'groups.open', MAIN_LIST, {}, holdsView(place), () => (view ? port.current(view) : wanted()), async (page) => {
        await restore(group, channelId)
        return known(group.groupId, page) ?? details()
      })
    }
    asked.page.then(
      () => {
        asked.done = true
        store.setState(({ opened }) => (opened?.target === target ? { opened: { ...opened!, read: true } } : {}))
      },
      // The view it is for says so, or the Group's details do.
      () => undefined
    )
    return (its) => void firsts.set((view = its), asked)
  }
  /** The people and bots of a Group as they were shown last, when everybody who wrote a message of this page is among them. */
  function known(groupId: string, { messages, parents = [] }: GroupMessagePage) {
    const { view } = state()
    const shown = [...store.getState().channels].filter(([id]) => (JSON.parse(id) as string[])[0] === groupId).map(([, one]) => one)
    return [...(view?.group.groupId === groupId ? [view.group] : []), ...shown.reverse()].find(({ members, bots }) =>
      [...messages, ...parents].every((m) => isExpired(m) || (m.botId ? bots.some((b) => b.botId === m.botId) : members.some((one) => one.memberId === m.memberId)))
    )
  }
  const reads = (view: GroupView, method: 'groups.open' | 'groups.history', list: string, asked: { before?: string }, since: string) =>
    add(view, method, list, asked, since, () => port.current(view), () => view.group)
  /** The newest page of a list: the one this opening asked for first, or a new one. */
  async function newest(view: GroupView, list: string, since: string): Promise<GroupMessagePage> {
    const asked = list === MAIN_LIST ? firsts.get(view) : undefined
    if (asked) firsts.delete(view)
    const shown = () => store.getState().channels.get(port.key(view))
    // Only a new one has what was missed since it came.
    if (asked?.since !== since || (asked.done && (!shown() || shown()!.stale))) return reads(view, 'groups.open', list, {}, since)
    const page = await asked.page
    const { members, bots } = view.group
    const now = shown()
    if (now) set(port.key(view), { ...now, members, bots })
    return page
  }
  const earlier = createGroupEarlier({
    key: port.key,
    oldest(view, list) {
      const stretch = port.isRead(view) && port.current(view) ? store.getState().channels.get(port.key(view))?.copy.lists.get(list) : undefined
      return stretch?.older && stretch.from
    },
    current: port.current,
    holds: holdsView,
    read: (view, list, before, since) => reads(view, 'groups.history', list, { before }, since),
    refused(view) {
      // As for any refusal: nothing of it stays, and the channel's own read says what became of the access.
      port.forgetFiles(view.group.groupId, view.channel.channelId)
      forget((id) => id === port.key(view))
      port.invalidate()
    }
  })
  return {
    store,
    earlier,
    restore,
    first,
    covered,
    ended,
    heard,
    seen,
    show,
    sees,
    take,
    put,
    mark,
    /** A send was confirmed or taken back: what waited for that shows. */
    settled() {
      for (const id of [...unsettled.keys()]) settle(id)
    },
    /** Whether the channel on screen keeps itself up to date. */
    live: (id: string) => {
      const shown = store.getState().channels.get(id)
      return !!shown && !shown.stale && shown.copy.place !== undefined && lines.has(at(id))
    },
    /**
     * Shows the newest messages of a list. When that fails and can work later, it is asked to be read again by itself.
     * Until the wait its server asked for is over it fails without asking, unless the person did (`hurry`).
     */
    async open(view: GroupView, list = MAIN_LIST): Promise<GroupMessagePage> {
      const id = port.key(view) + list
      const kind = list === MAIN_LIST ? 'channel' : 'replies'
      const { group, channel } = view
      if (failing.get(kind) && failing.get(kind)!.id !== id) {
        failing.get(kind)!.retry.stop()
        failing.delete(kind)
      }
      const last = failing.get(kind)
      if (last?.retry.held()) throw last.error
      last?.retry.stop()
      let page: GroupMessagePage
      try {
        const since = holdsView(view)
        await restore(group, channel.channelId)
        page = await newest(view, list, since)
        port.outbox().read(port.key(view), page.head)
        const told = page.maxRead ?? '0'
        read(view, list, { maxRead: page.messages.at(-1)?.sequence ?? told, unread: 0 }, told)
        if (list === MAIN_LIST && port.current(view) && !port.isRead(view)) port.read(view)
        if (list === MAIN_LIST) store.setState({ opened: undefined })
        void seen(view)
        void complete(view)
      } catch (error) {
        if (!port.current(view)) throw error
        // Nothing waits there any more.
        if (kind === 'replies' && (error as { code?: unknown } | null)?.code === 'gone') read(view, list, { maxRead: '0', unread: 0 })
        const retry = failing.get(kind)?.retry ?? readRetry(port.invalidate)
        failing.set(kind, { id, error, retry })
        retry.failed(error)
        throw error
      }
      if (failing.get(kind)?.id === id) {
        failing.get(kind)!.retry.stop()
        failing.delete(kind)
      }
      return page
    },
    hurry() {
      for (const { retry } of failing.values()) retry.hurry()
    },
    lose,
    /** The server says these messages cannot be read: they are not shown beside that error. */
    forget(view: GroupView) {
      port.forgetFiles(view.group.groupId, view.channel.channelId)
      forget((id) => id === port.key(view))
    },
    /** Only these channels are listed now. */
    only(allowed: ReadonlySet<string>) {
      forget((id) => !allowed.has(id))
    },
    /** Access to all Groups, to one or to a channel was lost. `before`: only the messages before that number are gone. */
    forgotten({ groupId, channelId, before }: GroupForgotten) {
      lose(groupId, channelId)
      const about = (id: string) => {
        const [group, channel] = JSON.parse(id) as string[]
        return (groupId ?? group) === group && (channelId ?? channel) === channel
      }
      if (!before || !groupId || !channelId) return forget(about)
      raise(scopeOf(groupId, channelId), String(BigInt(before) - 1n))
      each(groupId, channelId, (shown) => ({ ...shown }))
      forget((id) => about(id) && !groupList(store.getState().channels.get(id)!.copy).length)
    }
  }
}
export type GroupHistory = ReturnType<typeof createGroupHistory>
