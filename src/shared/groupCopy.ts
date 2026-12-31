import { isExpired, type GroupMessage, type GroupMessagePage, type GroupMessagesEvent } from './groupMessages'

/** The name of a channel's main list. Any other list is the replies of the message it is named after. */
export const MAIN_LIST = ''

/** A stretch of a list held whole: every message of it from `from` to `to`. `live`: it ends at the newest and goes on by itself. */
export type GroupStretch = { from: string; to: string; live?: true; older?: true; maxRead?: string }

/**
 * What this computer holds of a channel: each message once, as it stands now, and which stretch of each list that is.
 * Used by the service, which keeps it for the next start, and by every window.
 */
export type GroupCopy = {
  /** How far the live updates have brought it: the place goes back to the server, the clock is compared here. */
  place?: string
  clock: string
  head: string
  floor?: string
  messages: ReadonlyMap<string, GroupMessage>
  lists: ReadonlyMap<string, GroupStretch>
  /** The latest live changes of messages it does not hold, for a page that was read before them. All after `since`. */
  passed: readonly GroupMessage[]
  since: string
  /** Live changes that others still belong to. */
  arriving?: readonly GroupMessage[]
  /** The messages under which replies are unread, also those not held here, the newest reply first. */
  repliesTo: readonly string[]
}

const PASSED = 64
const later = (a: string, b: string) => (BigInt(a) >= BigInt(b) ? a : b)
const after = (sequence: string) => String(BigInt(sequence) + 1n)

export const emptyCopy = (at: { place?: string; clock?: string; head?: string; floor?: string } = {}): GroupCopy => ({
  ...(at.place === undefined ? {} : { place: at.place }),
  clock: at.clock ?? '0',
  since: at.clock ?? '0',
  head: at.head ?? '0',
  ...(at.floor === undefined ? {} : { floor: at.floor }),
  messages: new Map(),
  lists: new Map(),
  passed: [],
  repliesTo: []
})

export const isInList = ({ parentId, alsoInChannel }: Pick<GroupMessage, 'parentId' | 'alsoInChannel'>, list: string) =>
  list === MAIN_LIST ? !parentId || !!alsoInChannel : parentId === list
const within = ({ sequence }: GroupMessage, { from, to, live }: GroupStretch) =>
  BigInt(sequence) >= BigInt(from) && (!!live || BigInt(sequence) <= BigInt(to))
const isHeld = (message: GroupMessage, lists: GroupCopy['lists']) =>
  [message.parentId, ...(isInList(message, MAIN_LIST) ? [MAIN_LIST] : [])].some((name) => {
    const stretch = name === undefined ? undefined : lists.get(name)
    return !!stretch && within(message, stretch)
  })

const drawn = new WeakMap<GroupCopy, Map<string, readonly GroupMessage[]>>()
/** The messages of a list in their order, the same array for the same copy. */
export function groupList(copy: GroupCopy, list: string = MAIN_LIST): readonly GroupMessage[] {
  let lists = drawn.get(copy)
  if (!lists) drawn.set(copy, (lists = new Map()))
  let messages = lists.get(list)
  if (!messages) {
    const stretch = copy.lists.get(list)
    messages = stretch
      ? [...copy.messages.values()].filter((m) => isInList(m, list) && within(m, stretch)).sort((a, b) => (BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1))
      : []
    lists.set(list, messages)
  }
  return messages
}

/** The newer state of a message wins, whole. At the same clock it is the same state, as read last. */
function put(messages: Map<string, GroupMessage>, incoming: Iterable<GroupMessage>) {
  for (let message of incoming) {
    const known = messages.get(message.messageId)
    if (known && BigInt(message.clock) < BigInt(known.clock)) continue
    // Reading moves no clock, and among the same replies it only makes fewer of them unread.
    if (known?.clock === message.clock && (known.replies?.unread ?? 0) < (message.replies?.unread ?? 0)) message = leftUnread(message, known.replies?.unread)
    // One that came live can lack what was read already, and one that is the same stays the very same row.
    if (known?.clock === message.clock && ((message.partial && !known.partial) || JSON.stringify(known) === JSON.stringify(message))) continue
    messages.set(message.messageId, message)
  }
}

/** `repliesTo` once these messages changed: each says itself whether replies to it are unread. */
function waiting(repliesTo: readonly string[], changed: readonly GroupMessage[]): readonly string[] {
  for (const { messageId, replies } of changed) {
    if (!!replies?.unread === repliesTo.includes(messageId)) continue
    repliesTo = replies?.unread ? [messageId, ...repliesTo] : repliesTo.filter((id) => id !== messageId)
  }
  return repliesTo
}

const leftUnread = (message: GroupMessage, unread = 0): GroupMessage => {
  const { unread: _, ...replies } = message.replies!
  return { ...message, replies: { ...replies, ...(unread ? { unread } : {}) } }
}

/** Keeps what the lists hold, the messages their replies belong to, and nothing that expired. */
function pruned(copy: GroupCopy): GroupCopy {
  const { lists } = copy
  const floor = BigInt(copy.floor ?? '0')
  const held = [...copy.messages.values()].filter((m) => BigInt(m.sequence) > floor && isHeld(m, lists))
  const wanted = new Set([...lists.keys(), ...held.flatMap((m) => [m.messageId, ...(m.parentId ? [m.parentId] : [])])])
  return { ...copy, messages: new Map([...copy.messages].filter(([id, m]) => wanted.has(id) && BigInt(m.sequence) > floor)) }
}

/** Messages up to `floor` are gone for good. */
export function raised(copy: GroupCopy, floor: string | undefined): GroupCopy {
  if (floor === undefined || BigInt(floor) <= BigInt(copy.floor ?? '0')) return copy
  const first = after(floor)
  const lists = new Map(
    [...copy.lists].map(([name, stretch]) => {
      if (BigInt(stretch.from) > BigInt(floor)) return [name, stretch] as const
      const { older: _, ...left } = stretch
      return [name, { ...left, from: first, to: later(left.to, floor) }] as const
    })
  )
  const left = pruned({ ...copy, floor, head: later(copy.head, floor), lists })
  return { ...left, repliesTo: copy.repliesTo.filter((id) => left.messages.has(id) || !copy.messages.has(id)) }
}

/** Without the messages from `sequence` on, which are read again. */
export function cutBefore(copy: GroupCopy, sequence: string): GroupCopy {
  const head = String(BigInt(sequence) - 1n)
  const lists = [...copy.lists].flatMap(([name, { live: _, ...stretch }]) => (BigInt(stretch.from) > BigInt(head) ? [] : [[name, { ...stretch, to: head }] as const]))
  return pruned({ ...copy, head, lists: new Map(lists) })
}

const furthest = (a?: string, b?: string) => (a === undefined ? b : b === undefined ? a : later(a, b))

/**
 * Adds a page that was read for `asked`. A page of messages next to those held makes them one stretch. Any other takes
 * their place, as what lies between is not known. Undefined when the page is older than changes no longer at hand: it
 * is read again.
 */
export function withPage(copy: GroupCopy, page: GroupMessagePage, asked: { before?: string; after?: string } = {}): GroupCopy | undefined {
  if (BigInt(page.clock) < BigInt(copy.since)) return undefined
  const name = page.parentId ?? MAIN_LIST
  const head = later(copy.head, page.head)
  const known = copy.lists.get(name)
  const maxRead = furthest(known?.maxRead, page.maxRead)
  const floor = later(copy.floor ?? '0', page.floor ?? '0')
  // Nothing of the list is between the page and the number it was asked for. What it still has of expired messages is gone.
  const from = later(asked.after === undefined || BigInt(page.from) <= BigInt(asked.after) ? page.from : after(asked.after), after(floor))
  const live = !page.newer && (asked.before === undefined || BigInt(asked.before) > BigInt(page.head))
  const to = live ? page.head : asked.before === undefined ? page.to : later(page.to, String(BigInt(asked.before) - 1n))
  const older = page.older && BigInt(page.from) > BigInt(floor)
  let stretch: GroupStretch = { from, to, ...(live ? { live } : {}), ...(older ? { older } : {}) }
  const touches = known && BigInt(from) <= BigInt(known.to) + 1n && BigInt(known.from) <= BigInt(to) + 1n
  if (touches) {
    const first = BigInt(from) <= BigInt(known.from) ? stretch : known
    stretch = { from: first.from, to: later(to, known.to), ...(live || known.live ? { live: true } : {}), ...(first.older ? { older: true } : {}) }
  }
  const read = [...page.messages, ...(page.parent ? [page.parent] : []), ...(page.parents ?? [])].filter((m): m is GroupMessage => !isExpired(m) && BigInt(m.sequence) > BigInt(floor))
  // The list starts elsewhere since this was asked for.
  if (known && !touches && (asked.before !== undefined || asked.after !== undefined)) return raised(withMessages(copy, read), page.floor)
  const lists = new Map(copy.lists)
  // The list read last is the last one.
  lists.delete(name)
  lists.set(name, { ...stretch, ...(maxRead === undefined ? {} : { maxRead }) })
  const messages = new Map(copy.messages)
  // The page has every message of its part. One held there that it does not have is not at this server any more.
  const told = new Set(page.messages.map((m) => m.messageId))
  for (const [id, m] of messages)
    if (!told.has(id) && isInList(m, name) && within(m, { from: page.from, to: page.to }) && BigInt(m.clock) <= BigInt(page.clock)) messages.delete(id)
  put(messages, read)
  // What changed between the page and now came live, and was not held then.
  put(messages, copy.passed.filter((m) => BigInt(m.sequence) > BigInt(floor) && (messages.has(m.messageId) || isHeld(m, lists))))
  const repliesTo = page.repliesTo ? waiting(page.repliesTo, [...copy.passed, ...messages.values()].filter((m) => BigInt(m.clock) > BigInt(page.clock))) : copy.repliesTo
  const next = { ...copy, head, lists, messages, repliesTo }
  return raised(known && !touches ? pruned(next) : next, page.floor)
}

/** Whether a newest page is from before what a copy has. */
export const isBehind = (copy: GroupCopy, page: GroupMessagePage) => BigInt(page.head) < BigInt(copy.head)

/** The messages of a page, a reply or an answer, each in its newest state. Those not held are left out. */
export function withMessages(copy: GroupCopy, incoming: readonly GroupMessage[]): GroupCopy {
  const messages = new Map(copy.messages)
  put(messages, incoming.filter((m) => messages.has(m.messageId) || isHeld(m, copy.lists)))
  return { ...copy, messages }
}

export function withEvent(copy: GroupCopy, event: GroupMessagesEvent): GroupCopy {
  // Not past what is still arriving: after a restart that has to come again.
  const place = copy.arriving ? copy.place : event.place
  if (event.reason === 'reset') return { ...raised(copy, event.floor), place }
  if (event.reason === 'read') {
    // A page brought a later state of the message, which counts this reading already.
    const { unread, ...read } = event
    const ahead = copy.clock !== '0' && BigInt(copy.messages.get(read.parentId ?? '')?.clock ?? '0') > BigInt(copy.clock)
    const now = (messages: readonly GroupMessage[]) => messages.map((m) => (m.replies && m.messageId === read.parentId ? leftUnread(m, unread) : m))
    return { ...withRead(copy, ahead ? read : event), place, passed: now(copy.passed), ...(copy.arriving ? { arriving: now(copy.arriving) } : {}) }
  }
  const floor = BigInt(copy.floor ?? '0')
  const all = [...(copy.arriving ?? []), ...event.messages].filter((m) => BigInt(m.sequence) > floor)
  if (event.more) return { ...copy, arriving: all }
  const { arriving: _, ...rest } = copy
  // Nothing shows this channel yet: its first page brings all of it.
  if (!copy.lists.size) return { ...rest, place: event.place, clock: event.clock, since: event.clock, head: all.reduce((head, m) => later(head, m.sequence), copy.head) }
  const repliesTo = waiting(copy.repliesTo, all)
  const messages = new Map(copy.messages)
  const held = new Set(all.filter((m) => messages.has(m.messageId) || isHeld(m, copy.lists)).flatMap((m) => [m.messageId, ...(m.parentId ? [m.parentId] : [])]))
  put(messages, all.filter((m) => held.has(m.messageId)))
  const others = [...copy.passed, ...all.filter((m) => !held.has(m.messageId))]
  const gone = others.slice(0, -PASSED)
  const head = all.reduce((head, m) => later(head, m.sequence), copy.head)
  return {
    ...rest,
    place: event.place,
    clock: later(copy.clock, event.clock),
    head,
    lists: new Map([...copy.lists].map(([name, stretch]) => [name, stretch.live && stretch.to !== head ? { ...stretch, to: later(stretch.to, head) } : stretch])),
    messages,
    repliesTo,
    passed: others.slice(-PASSED),
    since: gone.reduce((since, m) => later(since, m.clock), copy.since)
  }
}

/** This person read a list up to `maxRead`, here or elsewhere. `unread`: what is left in the replies of a message. */
export function withRead(copy: GroupCopy, { parentId, maxRead, unread }: { parentId?: string; maxRead: string; unread?: number }): GroupCopy {
  const name = parentId ?? MAIN_LIST
  const stretch = copy.lists.get(name)
  const lists = stretch ? new Map(copy.lists).set(name, { ...stretch, maxRead: furthest(stretch.maxRead, maxRead)! }) : copy.lists
  const repliesTo = unread === 0 && copy.repliesTo.includes(name) ? copy.repliesTo.filter((id) => id !== name) : copy.repliesTo
  const parent = parentId === undefined ? undefined : copy.messages.get(parentId)
  if (!parent?.replies || unread === undefined || (parent.replies.unread ?? 0) === unread) return stretch || repliesTo !== copy.repliesTo ? { ...copy, lists, repliesTo } : copy
  return { ...copy, lists, repliesTo, messages: new Map(copy.messages).set(parent.messageId, leftUnread(parent, unread)) }
}

/**
 * The newest part of a copy: at most `messages` of its main list, those of the `replies` lists read last, and no more
 * than `bytes` in all.
 */
export function trimmed(copy: GroupCopy, most: { messages: number; replies: number; bytes?: number }): GroupCopy {
  const counted = new Set<string>()
  let left = most.bytes ?? Infinity
  const lists = new Map<string, GroupStretch>()
  const names = [...copy.lists.keys()].filter((name) => name !== MAIN_LIST).slice(most.replies ? -most.replies : copy.lists.size).reverse()
  let cut = copy.lists.size > names.length + (copy.lists.has(MAIN_LIST) ? 1 : 0)
  for (const name of [...(copy.lists.has(MAIN_LIST) ? [MAIN_LIST] : []), ...names]) {
    const stretch = copy.lists.get(name)!
    // One that ends before the newest message stands for a place somebody looked at once.
    if (!stretch.live) {
      cut = true
      continue
    }
    const all = groupList(copy, name)
    let first = all.length
    while (first > 0 && all.length - first < most.messages) {
      const message = all[first - 1]
      const size = most.bytes === undefined || counted.has(message.messageId) ? 0 : bytesOf(message)
      if (size > left && first < all.length) break
      left -= size
      counted.add(message.messageId)
      first--
    }
    if (first) cut = true
    lists.set(name, first ? { ...stretch, from: all[first].sequence, older: true } : stretch)
    if (left <= 0) break
  }
  if (!cut && lists.size === copy.lists.size) return copy
  // Main first above, so what a window reads last stays last.
  return pruned({ ...copy, lists: new Map([...copy.lists.keys()].flatMap((name) => (lists.has(name) ? [[name, lists.get(name)!] as const] : []))) })
}
const utf8 = new TextEncoder()
const bytesOf = (message: GroupMessage) => utf8.encode(JSON.stringify(message)).length

/** A copy as it goes to disk and to a window. What came live and is not whole yet comes again from `place`. */
export type PackedGroupCopy = Pick<GroupCopy, 'place' | 'clock' | 'head' | 'floor'> & {
  lists: Record<string, GroupStretch>
  messages: GroupMessage[]
}
export const packCopy = ({ place, clock, head, floor, lists, messages }: GroupCopy): PackedGroupCopy => ({
  ...(place === undefined ? {} : { place }),
  clock,
  head,
  ...(floor === undefined ? {} : { floor }),
  lists: Object.fromEntries(lists),
  messages: [...messages.values()]
})
export const unpackCopy = ({ lists, messages, ...at }: PackedGroupCopy): GroupCopy => ({
  ...emptyCopy(at),
  messages: new Map(messages.map((m) => [m.messageId, m])),
  lists: new Map(Object.entries(lists))
})
