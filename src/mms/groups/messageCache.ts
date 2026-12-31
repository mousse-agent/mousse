import { createHash } from 'node:crypto'
import { GROUP_CACHED_MESSAGES, joinGroupHistory } from '../../shared/groupHistory'
import type { GroupCachedPage, GroupCalls, GroupForgotten, GroupInfo, GroupMethod, GroupPage, GroupSummary } from '../../shared/groups'
import type { MessageVault } from './messageVault'
import { validCached } from './validation'

/**
 * One channel's file. `meta`: read with message details, so bots' messages are told apart from their owners'. `days`:
 * the Group's retention, 0 for none. `seen`: when this computer first read the messages from each sequence on, the
 * earliest of them at `at` and the latest at `last`. Those before the first mark are past their time, or were removed.
 */
export type CachedChannel = GroupCachedPage & {
  v: 2
  meta: boolean
  days: number
  keptUntil: number
  seen: { from: string; at: number; last: number }[]
}
type Access = { memberId: string; channels: ReadonlySet<string>; info?: GroupInfo }

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** A channel nobody opened for this long is forgotten. */
const KEEP_DAYS = 30
export const CACHED_CHANNELS = 40
export const CACHED_CHANNEL_BYTES = 256 * 1024
const LOCAL = 'local'

const keyOf = (groupId: string, channelId: string) => `${groupId}.${channelId}`

/**
 * The recent messages of the channels a person opened, so a channel shows at once when it is opened again, also after
 * a restart. A copy only: the Group's server decides, and every read is still made and joined to it.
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
  private entries?: Map<string, CachedChannel>
  private readonly access = new Map<string, Access>()
  /** The Groups of a listing still being read, by the cursor of its next page. */
  private readonly listings = new Map<string, { started: number; seen: Set<string> }>()
  private started = 0
  /** How far the messages of a channel are past their time, or were removed: no answer brings those back. */
  private readonly over = new Map<string, bigint>()
  /** `undefined`: signed in, but the account is not known yet, so nothing on disk is read or written. */
  private account: string | undefined = LOCAL
  /** Mousse ID said who is signed in. Until then another account's files are left alone, and not read. */
  private certain = false
  /** Grows whenever access or the account is lost, so an answer to an earlier call never gives it back. */
  epoch = 0
  /** Told of everything no longer kept here, so no window shows a message whose time nobody watches. */
  onForgotten: (what: GroupForgotten) => void = () => {}

  constructor(
    private readonly vault: MessageVault,
    private readonly now: () => number = Date.now
  ) {}

  /** The Plus account changed. `null`: signed out. `undefined`: signed in to an account not known yet. */
  setAccount(account: string | null | undefined): void {
    const next =
      account === undefined ? undefined : account === null ? LOCAL : createHash('sha256').update(account).digest('hex').slice(0, 32)
    if (next === this.account) {
      // Still the same: what is kept stays, and from now on nobody else's files do.
      this.certain = next !== undefined
      if (next !== undefined) this.vault.claim(next)
      return
    }
    if (this.account !== LOCAL) this.access.clear()
    this.onForgotten({})
    this.epoch++
    this.account = next
    this.certain = next !== undefined
    this.entries = undefined
    this.listings.clear()
    if (next !== undefined) this.vault.claim(next)
  }

  read(groupId: string, channelId: string, meta: boolean): GroupCachedPage | null {
    const access = this.access.get(groupId)
    const entry = this.load().get(keyOf(groupId, channelId))
    if (!entry || !access?.channels.has(channelId) || entry.meta !== meta) return null
    if (entry.myMemberId !== access.memberId) {
      this.drop(groupId, channelId)
      return null
    }
    const left = this.expire(entry)
    // The copy here can go before it is certain that every message is past its time. Then a window has to ask for the
    // latest ones, and not only for what comes after them: none are left only when the server removed them all.
    if (!left || (!left.messages.length && left.floor !== left.head)) return null
    const { v: _v, meta: _meta, days: _days, keptUntil: _keptUntil, seen: _seen, ...page } = left
    return structuredClone({ ...page, ...people(access.info ?? left, left.messages) })
  }

  /** What a call the server answered says about access and messages. `since`: the epoch when the call was made. */
  answered<M extends GroupMethod>(method: M, input: GroupCalls[M][0], reply: GroupCalls[M][1], since: number): void {
    if (method === 'groups.leave' || method === 'groups.delete') return this.forget((input as { groupId: string }).groupId)
    if (since !== this.epoch) {
      // A window may show this answer, and what is not kept here is never taken off its screen: it asks once more.
      if (method === 'groups.open' || method === 'groups.history') {
        const { groupId, channelId } = reply as GroupPage
        this.onForgotten({ groupId, channelId })
      }
      return
    }
    switch (method as GroupMethod) {
      case 'groups.list':
        return this.listed((input as { cursor?: string }).cursor, reply as GroupCalls['groups.list'][1])
      case 'groups.info':
        return this.allow(reply as GroupInfo, reply as GroupInfo)
      case 'groups.open':
      case 'groups.history':
        return this.keep(reply as GroupPage, !!(input as { includeMeta?: true }).includeMeta, method === 'groups.history')
    }
  }

  /** The server refused this call: what it was about is no longer this member's to see. */
  refused(method: GroupMethod, input: GroupCalls[GroupMethod][0]): void {
    if (method === 'groups.list') return this.clear()
    const { groupId, channelId } = input as { groupId?: string; channelId?: string }
    if (!groupId) return
    if (method === 'groups.info') return this.forget(groupId)
    if (channelId && ['groups.channels.info', 'groups.open', 'groups.history'].includes(method)) {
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
    for (const entry of [...this.load().values()]) if (entry.groupId === groupId) this.drop(groupId, entry.channelId)
    if (!had) return
    this.epoch++
    this.onForgotten({ groupId })
  }

  /** Something here went wrong: nothing kept is used any more, so none of it is left behind. */
  wipe(): void {
    this.access.clear()
    this.entries = new Map()
    this.vault.destroy()
    this.onForgotten({})
  }

  private clear(): void {
    this.epoch++
    const had = this.access.size
    this.access.clear()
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
        if (!group.unreachable) this.allow(group)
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
    for (const entry of [...this.load().values()]) {
      if (entry.groupId !== group.groupId) continue
      if (!channels.has(entry.channelId) || entry.myMemberId !== group.myMemberId) this.drop(entry.groupId, entry.channelId)
      else if (info && info.retentionDays !== entry.days) {
        const kept = { ...entry, days: info.retentionDays }
        this.save(kept)
        this.expire(kept)
      }
    }
    if (changed) this.onForgotten({ groupId: group.groupId })
    else for (const channelId of gone) this.onForgotten({ groupId: group.groupId, channelId })
  }

  private keep(read: GroupPage, meta: boolean, older: boolean): void {
    // Which send a message was is an answer to the window that asked, and is not kept.
    const page = { ...read, messages: read.messages.map(({ clientMessageId: _, ...message }) => message) }
    const { groupId, channelId } = page
    const access = this.access.get(groupId)
    if (!access?.channels.has(channelId)) return
    const id = keyOf(groupId, channelId)
    const stored = this.load().get(id)
    const known = stored && this.expire(stored)
    const same = known && known.meta === meta && known.myMemberId === access.memberId ? known : undefined
    if (older && !same) return
    // What retention removed only grows, whichever page says it, also one that comes late.
    const raised = BigInt(page.floor ?? '0') > BigInt(same?.floor ?? '0')
    const removed = raised ? page.floor : same?.floor
    const joined = same && (older ? (same.messages.length ? joinGroupHistory(page, { ...same, floor: removed }) : null) : joinGroupHistory(same, page))
    // An older page alone would leave out what came after it: then only what it says was removed counts.
    if (older && !joined && !raised) return
    const history = joined ?? (older ? same! : page)
    const gone = this.raise(id, BigInt(removed ?? '0'))
    // A server that went back can end before that.
    const floor = removed && BigInt(removed) > BigInt(history.head) ? history.head : removed
    const messages = fitted(history.messages.filter((m) => BigInt(m.sequence) > gone))
    const now = this.now()
    const whole: CachedChannel = {
      v: 2,
      groupId,
      channelId,
      myMemberId: access.memberId,
      meta,
      days: access.info?.retentionDays ?? same?.days ?? 0,
      keptUntil: now + KEEP_DAYS * DAY_MS,
      seen: seenAfter(seenSince(same, history.head, now, !!same && (!older || !!joined) && startedAnew(same, page)), gone),
      head: history.head,
      ...(floor ? { floor } : {}),
      ...people(access.info ?? same, messages),
      messages
    }
    // An older page can bring messages whose copy here already went.
    const next = within(whole, now) ?? whole
    // The server removed more. This answer reaches one window; another may still show those, also when they are not kept
    // here any more.
    if (same && raised) this.onForgotten({ groupId, channelId, before: String(BigInt(removed!) + 1n) })
    const entries = this.load()
    entries.delete(keyOf(groupId, channelId))
    for (const entry of [...entries.values()].slice(0, Math.max(0, entries.size + 1 - CACHED_CHANNELS))) {
      this.drop(entry.groupId, entry.channelId)
      this.onForgotten({ groupId: entry.groupId, channelId: entry.channelId })
    }
    // Most reads find nothing new: write again only for a change, or once a day to keep it.
    if (same && next.keptUntil - same.keptUntil < DAY_MS && unchanged(same, next)) {
      entries.set(keyOf(groupId, channelId), same)
      return
    }
    this.save(next)
  }

  private save(entry: CachedChannel): void {
    const id = keyOf(entry.groupId, entry.channelId)
    this.load().set(id, entry)
    // Without an OS vault, or for an account not known yet, it is kept in memory alone, under the same limits.
    if (this.account) this.vault.write(this.account, id, JSON.stringify(entry))
  }

  /**
   * What of a channel is still within its time, and that alone is kept: `undefined` when nothing is. The windows are told
   * only of messages that are certainly past it: they can show ones not kept here, and the copy here goes when in doubt.
   */
  private expire(entry: CachedChannel): CachedChannel | undefined {
    const now = this.now()
    const left = within(entry, now)
    if (left === entry) return left
    const { groupId, channelId } = entry
    if (left) this.save(left)
    else this.drop(groupId, channelId)
    const before = pastBefore(entry, now)
    if (before !== undefined) this.raise(keyOf(groupId, channelId), BigInt(before) - 1n)
    if (before !== undefined) this.onForgotten({ groupId, channelId, before })
    // Nothing of it is watched any more, so all of it goes, also what a window has from after the last message here, as
    // of a server that went back since. What is within its time is read again.
    if (!left) this.onForgotten({ groupId, channelId })
    return left
  }

  /** Messages up to this sequence are gone for good. Answers how far that is now. */
  private raise(id: string, upTo: bigint): bigint {
    const known = this.over.get(id) ?? 0n
    if (upTo <= known) return known
    this.over.set(id, upTo)
    return upTo
  }

  private drop(groupId: string, channelId: string): void {
    this.load().delete(keyOf(groupId, channelId))
    if (this.stored) this.vault.delete(keyOf(groupId, channelId))
  }

  /** Whether the files on disk are the ones of this account. */
  private get stored(): boolean {
    return this.account !== undefined && this.vault.holds(this.account)
  }

  /** What is kept for this account, read from disk once: at most `CACHED_CHANNELS` files, each bounded. */
  private load(): Map<string, CachedChannel> {
    if (this.entries) return this.entries
    const entries = (this.entries = new Map<string, CachedChannel>())
    if (this.stored)
      for (const entry of this.readVault()) {
        const id = keyOf(entry.groupId, entry.channelId)
        entries.set(id, entry)
        this.raise(id, BigInt(entry.seen[0].from) - 1n)
      }
    return entries
  }

  /** The files that are whole and still within their time. Any other is deleted, and one partly past its time is cut. */
  private readVault(): CachedChannel[] {
    return this.vault.readAll().flatMap(({ id, text }) => {
      const entry = parsed(text)
      const left = validCached(entry) && id === keyOf(entry.groupId, entry.channelId) ? within(entry, this.now()) : undefined
      if (!left) this.vault.delete(id)
      else if (left !== entry) this.vault.rewrite(id, JSON.stringify(left))
      return left ?? []
    })
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const isPast = (entry: CachedChannel, read: number, now: number) => !!entry.days && read + entry.days * DAY_MS <= now
const allPast = (entry: CachedChannel, now: number) => entry.seen.every((mark) => isPast(entry, mark.last, now))

/** The first sequence that may still be within its time: every message before it was read longer ago than that. */
function pastBefore(entry: CachedChannel, now: number): string | undefined {
  const first = entry.seen.findIndex((mark) => !isPast(entry, mark.last, now))
  return first < 0 ? String(BigInt(entry.head) + 1n) : first ? entry.seen[first].from : undefined
}

/**
 * The messages this computer first read less than the Group's retention ago, and the marks of all that may be. The
 * server sends no message times, so one already old when first read is known to be past its time only by the next read
 * (`floor`). Where a mark stands for messages read at several times, its copies go with the first of them.
 */
function within(entry: CachedChannel, now: number): CachedChannel | undefined {
  if (entry.keptUntil <= now || allPast(entry, now)) return undefined
  const mark = entry.seen.findIndex(({ last }) => !isPast(entry, last, now))
  const from = entry.seen.find(({ at }) => !isPast(entry, at, now))?.from
  const messages = from === undefined ? [] : entry.messages.filter((m) => BigInt(m.sequence) >= BigInt(from))
  if (!mark && messages.length === entry.messages.length) return entry
  return { ...entry, ...people(entry, messages), seen: entry.seen.slice(mark), messages }
}

/** Kept low, so the marks never outgrow the messages. */
const SEEN_MARKS = 256

/**
 * Marks messages after the ones kept before as read now, to the hour. Older pages are as old as what follows them. The
 * marks of messages no longer kept stay until their time is over: a window may still show those. `anew`: the server may
 * have given numbers from before to other messages, which are read now.
 */
function seenSince(before: CachedChannel | undefined, head: string, now: number, anew: boolean) {
  if (!before) return [{ from: '0', at: now, last: now }]
  // The first one stays also when the server went back to before it: it says what is gone.
  const marks = before.seen
    .filter((mark, i) => !i || BigInt(mark.from) <= BigInt(head))
    .map((mark) => (anew ? { ...mark, last: now } : mark))
  if (BigInt(head) > BigInt(before.head)) {
    const newest = marks.at(-1)!
    const from = BigInt(before.head) + 1n
    if (now - newest.at >= HOUR_MS && from > BigInt(newest.from)) marks.push({ from: String(from), at: now, last: now })
    else marks[marks.length - 1] = { ...newest, last: now }
  }
  // Two that were read closest to each other become one, so it stands for as short a time as can be.
  while (marks.length > SEEN_MARKS) {
    const span = (i: number) => marks[i + 1].last - marks[i].at
    let closest = 0
    for (let i = 1; i < marks.length - 1; i++) if (span(i) < span(closest)) closest = i
    marks.splice(closest, 2, { ...marks[closest], last: marks[closest + 1].last })
  }
  return marks
}

/** The first mark begins after what is gone, so that is known again after a restart. */
function seenAfter(marks: CachedChannel['seen'], gone: bigint): CachedChannel['seen'] {
  let first = 0
  while (first + 1 < marks.length && BigInt(marks[first + 1].from) <= gone + 1n) first++
  const rest = marks.slice(first)
  return BigInt(rest[0].from) > gone || !gone ? rest : [{ ...rest[0], from: String(gone + 1n) }, ...rest.slice(1)]
}

/**
 * Whether the server may have gone on differently from an earlier state, as one restored from a backup. A message that
 * is still the same one shows that those before it are, too.
 */
function startedAnew(before: CachedChannel, page: GroupPage): boolean {
  const ids = new Map(before.messages.map((m) => [m.sequence, m.messageId]))
  if (page.messages.some((m) => ids.has(m.sequence) && ids.get(m.sequence) !== m.messageId)) return true
  const last = page.messages.at(-1)
  return BigInt(page.head) < BigInt(before.head) && (!last || ids.get(last.sequence) !== last.messageId)
}

/** Only the people and bots the messages name: the rest of the roster is not kept. */
function people(from: Pick<GroupInfo, 'members' | 'bots'> | undefined, messages: GroupPage['messages']) {
  const members = new Set(messages.map((m) => m.memberId))
  const bots = new Set(messages.flatMap((m) => [...(m.botId ? [m.botId] : []), ...(m.mentions ?? [])]))
  return {
    members: (from?.members ?? []).filter((m) => members.has(m.memberId)),
    bots: (from?.bots ?? []).filter((b) => bots.has(b.botId))
  }
}

/** The newest messages that fit one file, by count and by size. */
function fitted(all: GroupPage['messages']) {
  const messages = all.slice(-GROUP_CACHED_MESSAGES)
  let size = 0
  let from = messages.length
  while (from > 0) {
    size += Buffer.byteLength(JSON.stringify(messages[from - 1]))
    if (size > CACHED_CHANNEL_BYTES && from < messages.length) break
    from--
  }
  return messages.slice(from)
}

const unchanged = (before: CachedChannel, after: CachedChannel) =>
  JSON.stringify({ ...before, keptUntil: 0 }) === JSON.stringify({ ...after, keptUntil: 0 })
