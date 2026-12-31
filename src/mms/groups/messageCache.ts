import { createHash } from 'node:crypto'
import { emptyCopy, groupList, isBehind, MAIN_LIST, packCopy, raised, trimmed, unpackCopy, withEvent, withMessages, withPage, withRead, type GroupCopy, type PackedGroupCopy } from '../../shared/groupCopy'
import type { GroupMessage, GroupMessageCalls, GroupMessagePage, GroupMessagesEvent } from '../../shared/groupMessages'
import type { GroupCachedPage, GroupCalls, GroupForgotten, GroupInfo, GroupMethod, GroupSummary } from '../../shared/groups'
import type { MessageVault } from './messageVault'
import { KeptPictures } from './pictures/keptPictures'
import { validKept, type AckedChannel } from './validation'

type Kept = {
  groupId: string
  channelId: string
  myMemberId: string
  /** The Group's retention, 0 for none. */
  days: number
  keptUntil: number
  members: GroupInfo['members']
  bots: GroupInfo['bots']
}
type Entry = Kept & { copy: GroupCopy }
/** One channel's file. */
export type KeptChannel = Kept & PackedGroupCopy & { v: 3 }
type Access = { memberId: string; channels: ReadonlySet<string>; info?: GroupInfo }

const DAY_MS = 24 * 3_600_000
/** A channel nobody opened for this long is forgotten. */
const KEEP_DAYS = 30
export const CACHED_CHANNELS = 40
export const CACHED_CHANNEL_BYTES = 256 * 1024
/** The newest messages kept of each list, and how many messages' replies beside the main list: those read last. */
export const CACHED_MESSAGES = 240
const CACHED_REPLIES = 8
/** So many pictures of people come with a channel: of those who wrote last. */
const FACES = 40
/** And not many more once they are this large, so the messages don't wait for them. */
const FACES_BYTES = 1024 * 1024
/** Live changes of a channel go to disk together. One that is lost comes again, from the place kept with the messages. */
const WRITE_MS = 1_000
const LOCAL = 'local'

const keyOf = (groupId: string, channelId: string) => `${groupId}.${channelId}`

/**
 * The recent messages of the channels a person opened, so a channel shows at once when it is opened again, also after
 * a restart. A copy only: the Group's server decides. Live changes keep it up to date, and after a restart they go on
 * from the place kept beside the messages.
 *
 * - It answers only for a Group and channel the server listed for this member since Mousse started, and forgets
 *   whatever the server refuses or no longer lists.
 * - A Group's id names the profile, server, Group and this device's enrollment. The files are one Plus account's (or
 *   nobody's), and signing in, out or into another account destroys them (`MessageVault.claim`).
 * - On disk it is encrypted with a key the OS vault protects (`MessageVault`). Without that it is kept in memory only.
 *   A file that cannot be read is deleted, and neither ever fails a Group read.
 */
export class GroupMessageCache {
  /** Least recently used first. */
  private entries?: Map<string, Entry>
  private readonly access = new Map<string, Access>()
  /** The Groups of a listing still being read, by the cursor of its next page. */
  private readonly listings = new Map<string, { started: number; seen: Set<string> }>()
  private started = 0
  /** How far the live updates of each watched channel have come. A page from before that is not kept. */
  private readonly live = new Map<string, { place: string; clock?: string }>()
  private readonly unwritten = new Set<string>()
  private writing?: NodeJS.Timeout
  /** `undefined`: signed in, but the account is not known yet, so nothing on disk is read or written. */
  private account: string | undefined = LOCAL
  /** Mousse ID said who is signed in. Until then another account's files are left alone, and not read. */
  private certain = false
  /** Grows whenever access or the account is lost, so an answer to an earlier call never gives it back. */
  epoch = 0
  /** Told of everything no longer kept here, so no window shows a message whose time nobody watches. */
  onForgotten: (what: GroupForgotten) => void = () => {}
  /** Told of every Group the server lists for this member. */
  onListed: (groupId: string) => void = () => {}

  /** The pictures of the people in these Groups. */
  readonly pictures?: KeptPictures

  constructor(
    private readonly vault: MessageVault,
    private readonly now: () => number = Date.now,
    pictures?: MessageVault
  ) {
    if (pictures) this.pictures = new KeptPictures(pictures, () => this.account)
  }

  /** The Plus account changed. `null`: signed out. `undefined`: signed in to an account not known yet. */
  setAccount(account: string | null | undefined): void {
    const next =
      account === undefined ? undefined : account === null ? LOCAL : createHash('sha256').update(account).digest('hex').slice(0, 32)
    if (next === this.account) {
      // Still the same: what is kept stays, and from now on nobody else's files do.
      this.certain = next !== undefined
      if (next !== undefined) this.claim(next)
      return
    }
    if (this.account !== LOCAL) this.access.clear()
    this.onForgotten({})
    this.epoch++
    this.account = next
    this.certain = next !== undefined
    this.entries = undefined
    this.unwritten.clear()
    this.listings.clear()
    this.pictures?.changed()
    if (next !== undefined) this.claim(next)
  }

  private claim(account: string) {
    this.vault.claim(account)
    this.pictures?.claim(account)
  }

  read(groupId: string, channelId: string): GroupCachedPage | null {
    const access = this.access.get(groupId)
    const entry = this.load().get(keyOf(groupId, channelId))
    if (!entry || !access?.channels.has(channelId)) return null
    if (entry.myMemberId !== access.memberId) {
      this.drop(groupId, channelId)
      return null
    }
    const left = this.expire(entry)
    if (!left) return null
    const { days: _days, keptUntil: _keptUntil, copy, ...page } = left
    const named = people(access.info ?? left, copy)
    const pictures = this.faces(groupId, named.members, copy)
    return structuredClone({ ...page, ...named, ...packCopy(copy), ...(pictures ? { pictures } : {}) })
  }

  /** The pictures kept of those who wrote last, so their messages show with them at once. */
  private faces(groupId: string, members: GroupInfo['members'], copy: GroupCopy): Record<string, string> | undefined {
    if (!this.pictures) return undefined
    const of = new Map(members.map((m) => [m.memberId, m.picture]))
    const found: Record<string, string> = {}
    let left = FACES
    let bytes = FACES_BYTES
    for (const message of [...groupList(copy)].reverse())
      for (const { memberId, botId } of [message, ...(message.replies?.writers ?? [])]) {
        const picture = botId === undefined ? of.get(memberId) : undefined
        of.delete(memberId)
        const data = picture && this.pictures.get(groupId, picture)
        if (!data) continue
        found[picture] = data
        if (!--left || (bytes -= data.length) < 0) return found
      }
    return left < FACES ? found : undefined
  }

  /** A picture kept of somebody in a Group that the server listed for this member since Mousse started. */
  picture(groupId: string, picture: string): string | undefined {
    return this.access.has(groupId) ? this.pictures?.get(groupId, picture) : undefined
  }

  keepPicture(groupId: string, picture: string, data: string): void {
    if (this.access.has(groupId)) this.pictures?.keep(groupId, picture, data)
  }

  /** From where the live updates of a Group's channels go on: what is kept of each has every change up to there. */
  places(groupId: string): Record<string, string> {
    return Object.fromEntries([...this.load().values()].flatMap(({ groupId: of, channelId, copy }) => (of === groupId && copy.place !== undefined ? [[channelId, copy.place]] : [])))
  }

  /** Live updates of these channels run, for those in `from` on from there. */
  began(groupId: string, channels: readonly AckedChannel[], from: Record<string, string>): void {
    for (const { channelId, place, floor, reset } of channels) {
      const id = keyOf(groupId, channelId)
      const goesOn = !reset && from[channelId] !== undefined
      this.live.set(id, { place: goesOn ? from[channelId] : place })
      const entry = this.load().get(id)
      if (goesOn && entry?.copy.place !== undefined) {
        const copy = raised(entry.copy, floor)
        if (copy !== entry.copy) this.keep(this.named({ ...entry, copy }), true)
        continue
      }
      // What was read before nobody watched: changes since then were not told.
      if (entry) this.drop(groupId, channelId)
      if (!reset) continue
      // The server went back to an earlier state. No answer from before that counts any more.
      this.epoch++
      this.onForgotten({ groupId, channelId })
    }
  }

  /** Nothing is told of this Group any more. What is kept goes on from its place later. */
  ended(groupId: string): void {
    for (const id of [...this.live.keys()]) if (id.startsWith(groupId + '.')) this.live.delete(id)
  }

  /** What was told live, before any window hears of it. */
  heard(event: GroupMessagesEvent): void {
    const id = keyOf(event.groupId, event.channelId)
    if (this.live.has(id)) this.live.set(id, { place: event.place, clock: event.reason === 'messages' ? event.clock : this.live.get(id)!.clock })
    const entry = this.load().get(id)
    if (!entry) return
    // What somebody removed goes from the disk at once.
    const gone = event.reason === 'reset' || (event.reason === 'messages' && event.messages.some((m) => m.removed || m.answer?.state === 'removed'))
    this.keep(this.named({ ...entry, copy: withEvent(entry.copy, event) }), gone)
  }

  /** What a call the server answered says about access and messages. `since`: the epoch when the call was made. */
  answered<M extends GroupMethod>(method: M, input: GroupCalls[M][0], reply: GroupCalls[M][1], since: number): void {
    if (method === 'groups.leave' || method === 'groups.delete') return this.forget((input as { groupId: string }).groupId)
    const of = input as { groupId: string; channelId: string }
    if (since !== this.epoch) {
      // A window may show this answer, and what is not kept here is never taken off its screen: it asks once more.
      if (method === 'groups.open' || method === 'groups.history') this.onForgotten({ groupId: of.groupId, channelId: of.channelId })
      return
    }
    switch (method as GroupMethod) {
      case 'groups.list':
        return this.listed((input as { cursor?: string }).cursor, reply as GroupCalls['groups.list'][1])
      case 'groups.info':
        return this.allow(reply as GroupInfo, reply as GroupInfo)
      case 'groups.open':
      case 'groups.history':
        return this.page(reply as GroupMessagePage, input as { before?: string; after?: string }, method === 'groups.open')
      case 'groups.messages.read':
        return this.change(of, (copy) => withRead(copy, reply as GroupMessageCalls['groups.messages.read'][1]))
      case 'groups.messages.get':
      case 'groups.messages.edit':
      case 'groups.messages.remove':
      case 'groups.messages.answer':
      case 'groups.react': {
        const { messages, message } = reply as { messages?: GroupMessage[]; message?: GroupMessage }
        const now = messages ?? (message ? [message] : [])
        return this.change(of, (copy) => withMessages(copy, now), now.some((m) => m.removed))
      }
    }
  }

  /** The server refused this call: what it was about is no longer this member's to see. */
  refused(method: GroupMethod, input: GroupCalls[GroupMethod][0]): void {
    if (method === 'groups.list') return this.clear()
    const { groupId, channelId } = input as { groupId?: string; channelId?: string }
    if (!groupId) return
    if (method === 'groups.info') return this.forget(groupId)
    if (channelId && ['groups.channels.info', 'groups.open', 'groups.history', 'groups.messages.get'].includes(method)) {
      this.epoch++
      this.drop(groupId, channelId)
      // Told once: a window that reads again after this is refused again.
      const access = this.access.get(groupId)
      if (!access?.channels.has(channelId)) return
      this.access.set(groupId, { ...access, channels: new Set([...access.channels].filter((id) => id !== channelId)) })
      this.onForgotten({ groupId, channelId })
    }
  }

  forget(groupId: string): void {
    const had = this.access.delete(groupId)
    this.pictures?.only(groupId, new Set())
    for (const entry of [...this.load().values()]) if (entry.groupId === groupId) this.drop(groupId, entry.channelId)
    if (!had) return
    this.epoch++
    this.onForgotten({ groupId })
  }

  /** Something here went wrong: nothing kept is used any more, so none of it is left behind. */
  wipe(): void {
    this.access.clear()
    this.unwritten.clear()
    this.entries = new Map()
    this.vault.destroy()
    this.pictures?.wipe()
    this.onForgotten({})
  }

  private clear(): void {
    this.epoch++
    const had = this.access.size
    this.access.clear()
    this.pictures?.groups(new Set())
    for (const entry of [...this.load().values()]) this.drop(entry.groupId, entry.channelId)
    if (had) this.onForgotten({})
  }

  /** Deletes what is past its time, also of an account that did not sign in again. */
  sweep(): void {
    this.vault.retry()
    for (const entry of [...this.load().values()]) this.expire(entry)
    if (!this.stored) this.readVault()
  }

  private listed(cursor: string | undefined, page: GroupCalls['groups.list'][1]): void {
    // Windows can list at the same time and share a cursor: each goes on from its own copy.
    const before = cursor === undefined ? { started: ++this.started, seen: [] } : this.listings.get(cursor)
    const seen = before && new Set(before.seen)
    for (const group of page.groups) {
      // Offered to this account, but this device is not in it, or was refused.
      if (group.discovered || group.unreachable === 'access_denied') this.forget(group.groupId)
      else {
        // One that cannot be read for another reason says nothing about access.
        if (!group.unreachable) {
          this.allow(group)
          this.onListed(group.groupId)
        }
        seen?.add(group.groupId)
      }
    }
    if (!before || !seen) return
    if (page.next) {
      if (this.listings.size >= 64) this.listings.delete(this.listings.keys().next().value!)
      // Of two that reach the same cursor, the one that began later knows better who is gone.
      if ((this.listings.get(page.next)?.started ?? 0) <= before.started)
        this.listings.set(page.next, { started: before.started, seen })
      return
    }
    // The whole list was read: a Group missing from it is one this member left or was removed from.
    for (const groupId of [...this.access.keys()]) if (!seen.has(groupId)) this.forget(groupId)
    this.pictures?.groups(seen)
    for (const entry of [...this.load().values()])
      if (!seen.has(entry.groupId)) this.drop(entry.groupId, entry.channelId)
      else this.expire(entry)
  }

  private allow(group: GroupSummary, info?: GroupInfo): void {
    const channels = new Set(group.channels.map((c) => c.channelId))
    const had = this.access.get(group.groupId)
    const changed = had && had.memberId !== group.myMemberId
    const gone = had ? [...had.channels].filter((id) => !channels.has(id)) : []
    if (changed || gone.length) this.epoch++
    this.access.set(group.groupId, {
      memberId: group.myMemberId,
      channels,
      info: info ?? had?.info
    })
    if (info) this.pictures?.only(group.groupId, new Set(info.members.flatMap((m) => m.picture ?? [])))
    for (const entry of [...this.load().values()]) {
      if (entry.groupId !== group.groupId) continue
      if (!channels.has(entry.channelId) || entry.myMemberId !== group.myMemberId) this.drop(entry.groupId, entry.channelId)
      else if (info) {
        // Its messages can have come before this: how long they stay and who wrote them is known only now.
        const kept = { ...entry, days: info.retentionDays, ...people(info, entry.copy) }
        if (kept.days === entry.days && JSON.stringify([kept.members, kept.bots]) === JSON.stringify([entry.members, entry.bots])) continue
        this.keep(kept, true)
        this.expire(kept)
      }
    }
    if (changed) this.onForgotten({ groupId: group.groupId })
    else for (const channelId of gone) this.onForgotten({ groupId: group.groupId, channelId })
  }

  /** A page of a channel. Only its newest one begins a copy. */
  private page(page: GroupMessagePage, asked: { before?: string; after?: string }, newest: boolean): void {
    // Which send a message was is an answer to the window that asked, and is not kept.
    const read = { ...page, messages: page.messages.map(({ clientMessageId: _, ...message }) => message) }
    const { groupId, channelId } = page
    const access = this.access.get(groupId)
    if (!access?.channels.has(channelId)) return
    const id = keyOf(groupId, channelId)
    const stored = this.load().get(id)
    const known = stored?.myMemberId === access.memberId ? this.expire(stored) : undefined
    if (!known && (!newest || page.parentId !== undefined)) return
    // While nobody watches, only a page can say that the server went back to an earlier state.
    const before = !known ? emptyCopy(this.live.get(id)) : newest && !this.live.has(id) && isBehind(known.copy, page) ? emptyCopy({ floor: known.copy.floor }) : known.copy
    const after = withPage(before, read, asked)
    if (!after) return
    // A page around an old message is somebody's look back: what is kept stays the newest part.
    const list = page.parentId ?? MAIN_LIST
    const copy = before.lists.get(list)?.live && !after.lists.get(list)?.live ? withMessages(before, read.messages) : after
    // The server removed more. This answer reaches one window, and another may still show those.
    if (known && copy.floor !== before.floor) this.onForgotten({ groupId, channelId, before: String(BigInt(copy.floor!) + 1n) })
    const entries = this.load()
    entries.delete(id)
    for (const entry of [...entries.values()].slice(0, Math.max(0, entries.size + 1 - CACHED_CHANNELS))) {
      this.drop(entry.groupId, entry.channelId)
      this.onForgotten({ groupId: entry.groupId, channelId: entry.channelId })
    }
    const next = this.named({
      groupId, channelId, copy, myMemberId: access.memberId, days: access.info?.retentionDays ?? known?.days ?? 0,
      keptUntil: this.now() + KEEP_DAYS * DAY_MS, members: known?.members ?? [], bots: known?.bots ?? []
    })
    // Most reads find nothing new: write again only for a change, or once a day to keep it.
    if (known && next.keptUntil - known.keptUntil < DAY_MS && packed({ ...known, keptUntil: 0 }) === packed({ ...next, keptUntil: 0 })) return void entries.set(id, known)
    this.keep(next, true)
  }

  private change({ groupId, channelId }: { groupId: string; channelId: string }, to: (copy: GroupCopy) => GroupCopy, now = false): void {
    const entry = this.load().get(keyOf(groupId, channelId))
    if (entry) this.keep({ ...entry, copy: to(entry.copy) }, now)
  }

  /** With the people and bots its messages name, of those this computer knows. */
  private named(entry: Entry): Entry {
    const copy = trimmed(entry.copy, { messages: CACHED_MESSAGES, replies: CACHED_REPLIES, bytes: CACHED_CHANNEL_BYTES })
    return { ...entry, copy, ...people(this.access.get(entry.groupId)?.info ?? entry, copy) }
  }

  /** `now`: it goes to disk at once, and not with the changes of the next moment. */
  private keep(entry: Entry, now = false): void {
    const id = keyOf(entry.groupId, entry.channelId)
    this.load().set(id, entry)
    // Without an OS vault, or for an account not known yet, it is kept in memory alone, under the same limits.
    if (!this.account) return
    if (now) {
      this.unwritten.delete(id)
      this.vault.write(this.account, id, packed(entry))
      return
    }
    this.unwritten.add(id)
    this.writing ??= setTimeout(() => this.flush(), WRITE_MS)
    this.writing.unref?.()
  }

  /** Writes what waits for it now, as Mousse is about to stop. */
  flush(): void {
    clearTimeout(this.writing)
    this.writing = undefined
    for (const id of [...this.unwritten]) {
      const entry = this.entries?.get(id)
      if (entry) this.keep(entry, true)
    }
    this.unwritten.clear()
    this.pictures?.flush()
  }

  /** What of a channel is still within its time, and that alone is kept: `undefined` when nothing is. */
  private expire(entry: Entry): Entry | undefined {
    const now = this.now()
    const left = within(entry, now)
    if (left === entry) return left
    const { groupId, channelId } = entry
    if (!left) {
      this.drop(groupId, channelId)
      // Nothing of it is watched any more, so all of it goes. What is within its time is read again.
      this.onForgotten({ groupId, channelId })
      return undefined
    }
    this.keep(left, true)
    this.onForgotten({ groupId, channelId, before: String(BigInt(left.copy.floor!) + 1n) })
    return left
  }

  private drop(groupId: string, channelId: string): void {
    const id = keyOf(groupId, channelId)
    this.load().delete(id)
    this.unwritten.delete(id)
    if (this.stored) this.vault.delete(id)
  }

  /** Whether the files on disk are the ones of this account. */
  private get stored(): boolean {
    return this.account !== undefined && this.vault.holds(this.account)
  }

  /** What is kept for this account, read from disk once: at most `CACHED_CHANNELS` files, each bounded. */
  private load(): Map<string, Entry> {
    if (!this.entries) this.entries = new Map((this.stored ? this.readVault() : []).map((entry) => [keyOf(entry.groupId, entry.channelId), entry]))
    return this.entries
  }

  /** The files that are whole and still within their time. Any other is deleted, and one partly past its time is cut. */
  private readVault(): Entry[] {
    return this.vault.readAll().flatMap(({ id, text }) => {
      const entry = parsed(text)
      const left = entry && id === keyOf(entry.groupId, entry.channelId) ? within(entry, this.now()) : undefined
      if (!left) this.vault.delete(id)
      else if (left !== entry) this.vault.rewrite(id, packed(left))
      return left ?? []
    })
  }
}

const packed = ({ copy, ...entry }: Entry) => JSON.stringify({ v: 3, ...entry, ...packCopy(copy) } satisfies KeptChannel)
function parsed(text: string): Entry | undefined {
  try {
    const file: unknown = JSON.parse(text)
    if (!validKept(file)) return undefined
    const { groupId, channelId, myMemberId, days, keptUntil, members, bots } = file
    return { groupId, channelId, myMemberId, days, keptUntil, members, bots, copy: unpackCopy(file) }
  } catch {
    return undefined
  }
}

/** The messages the server took less than the Group's retention ago. It takes numbers in the order it takes messages. */
function within(entry: Entry, now: number): Entry | undefined {
  if (entry.keptUntil <= now) return undefined
  if (!entry.days) return entry
  const last = now - entry.days * DAY_MS
  const past = [...entry.copy.messages.values()].filter((m) => m.committed <= last).map((m) => BigInt(m.sequence))
  if (!past.length) return entry
  const copy = raised(entry.copy, String(past.reduce((a, b) => (a > b ? a : b))))
  return groupList(copy).length ? { ...entry, copy, ...people(entry, copy) } : undefined
}

/** Only the people and bots the messages name: the rest of the roster is not kept. */
function people(from: Pick<GroupInfo, 'members' | 'bots'>, { messages }: GroupCopy) {
  const members = new Set<string>()
  const bots = new Set<string>()
  const name = (message: GroupMessage) => {
    for (const { memberId, botId } of [message, ...(message.replies?.writers ?? [])]) {
      members.add(memberId)
      if (botId) bots.add(botId)
    }
    for (const id of [...(message.people ?? []), ...(message.removed ? [message.removed.by] : []), ...(message.answer?.by ? [message.answer.by] : []), ...(message.reactions ?? []).flatMap((r) => r.memberIds)]) members.add(id)
    for (const id of message.mentions ?? []) bots.add(id)
    if (message.answer?.message) name(message.answer.message)
  }
  for (const message of messages.values()) name(message)
  return {
    members: from.members.filter((m) => members.has(m.memberId)),
    bots: from.bots.filter((b) => bots.has(b.botId))
  }
}
