import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { joinGroupHistory } from '../../shared/groupHistory'
import type { GroupCachedPage, GroupCalls, GroupForgotten, GroupInfo, GroupMethod, GroupPage, GroupSummary } from '../../shared/groups'
import { atomicWriteFileNoFsyncSync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { validCached } from './validation'

/**
 * One channel's file. `meta`: read with message details, so bots' messages are told apart from their owners'. `days`:
 * the Group's retention, 0 for none. `seen`: when this computer first read the messages from each sequence on.
 */
export type CachedChannel = GroupCachedPage & {
  v: 1
  meta: boolean
  days: number
  keptUntil: number
  seen: { from: string; at: number }[]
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
 * - A Group's id names the profile, server, Group and this device's enrollment. The folder also names the Plus account
 *   (or none), and signing in, out or into another account deletes the earlier folder.
 * - Only this computer's account can read the folder; without that nothing is kept. A file that cannot be read is
 *   deleted, and one that cannot be written is not kept: neither ever fails a Group read.
 */
export class GroupMessageCache {
  /** Least recently used first. */
  private entries?: Map<string, CachedChannel>
  private readonly access = new Map<string, Access>()
  /** The Groups of a listing still being read, by the cursor of its next page. */
  private readonly listings = new Map<string, { started: number; seen: Set<string> }>()
  private started = 0
  /** `undefined`: signed in, but the account is not known yet, so nothing is read or kept. */
  private folder: string | undefined = LOCAL
  /** Grows whenever access or the account is lost, so an answer to an earlier call never gives it back. */
  epoch = 0
  /** Files the system would not delete (another program held them): emptied where possible, and tried again. */
  private readonly undeleted = new Set<string>()

  /** Told of everything no longer kept here, so no window shows a message whose time nobody watches. */
  onForgotten: (what: GroupForgotten) => void = () => {}

  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now
  ) {}

  /** The Plus account changed. `null`: signed out. `undefined`: signed in to an account not known yet. */
  setAccount(account: string | null | undefined): void {
    const next =
      account === undefined ? undefined : account === null ? LOCAL : createHash('sha256').update(account).digest('hex').slice(0, 32)
    if (next === this.folder && next !== LOCAL) return
    if (this.folder !== LOCAL && next !== this.folder) this.access.clear()
    if (next !== this.folder) this.onForgotten({})
    this.epoch++
    this.folder = next
    this.entries = undefined
    this.listings.clear()
    if (!next) return
    for (const name of this.names(this.root)) if (name !== next) this.remove(join(this.root, name))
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
    if (!left) return null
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
    this.remove(this.root)
    this.onForgotten({})
  }

  private clear(): void {
    this.epoch++
    const had = this.access.size
    this.access.clear()
    for (const entry of [...this.load().values()]) this.drop(entry.groupId, entry.channelId)
    if (had) this.onForgotten({})
  }

  /** Deletes what is past its time, also in the folder of an account that did not sign in again. */
  sweep(): void {
    for (const path of [...this.undeleted]) this.remove(path)
    for (const entry of [...this.load().values()]) this.expire(entry)
    for (const account of this.names(this.root))
      if (account !== this.folder) for (const name of this.names(join(this.root, account))) this.usable(account, name)
  }

  private listed(cursor: string | undefined, page: GroupCalls['groups.list'][1]): void {
    // Windows can list at the same time and share a cursor: each goes on from its own copy.
    const before = cursor === undefined ? { started: ++this.started, seen: [] } : this.listings.get(cursor)
    const seen = before && new Set(before.seen)
    for (const group of page.groups) {
      // Offered to this account, but this device is not in it.
      if (group.discovered) this.forget(group.groupId)
      else {
        this.allow(group)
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

  private keep(page: GroupPage, meta: boolean, older: boolean): void {
    const { groupId, channelId } = page
    const access = this.access.get(groupId)
    if (!this.folder || !access?.channels.has(channelId)) return
    const known = this.load().get(keyOf(groupId, channelId))
    const same = known && known.meta === meta && known.myMemberId === access.memberId ? known : undefined
    // An older page alone would leave out what came after it.
    if (older && !same) return
    const joined = same && (older ? joinGroupHistory(page, same) : joinGroupHistory(same, page))
    if (older && !joined) return
    const history = joined ?? { head: page.head, ...(page.floor ? { floor: page.floor } : {}), messages: page.messages }
    const messages = fitted(history.messages)
    const now = this.now()
    const next: CachedChannel = {
      v: 1,
      groupId,
      channelId,
      myMemberId: access.memberId,
      meta,
      days: access.info?.retentionDays ?? same?.days ?? 0,
      keptUntil: now + KEEP_DAYS * DAY_MS,
      seen: seenSince(joined ? same : undefined, history.head, messages, now),
      head: history.head,
      ...(history.floor ? { floor: history.floor } : {}),
      ...people(access.info ?? same, messages),
      messages
    }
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
    const path = this.path(entry.groupId, entry.channelId)
    this.load().set(keyOf(entry.groupId, entry.channelId), entry)
    try {
      this.write(path, entry)
    } catch {
      this.drop(entry.groupId, entry.channelId)
    }
  }

  private write(path: string, entry: CachedChannel): void {
    ensurePrivateDirectory(this.root)
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    atomicWriteFileNoFsyncSync(path, JSON.stringify(entry), { mode: 0o600 })
    // The folder is in use again: a delete of it that failed earlier must not take what is new.
    this.undeleted.delete(path)
    this.undeleted.delete(dirname(path))
    this.undeleted.delete(this.root)
  }

  /** What of a channel is still within its time, and that alone is kept: `undefined` when nothing is. */
  private expire(entry: CachedChannel): CachedChannel | undefined {
    const left = within(entry, this.now())
    if (left === entry) return left
    if (left) this.save(left)
    else this.drop(entry.groupId, entry.channelId)
    const { groupId, channelId } = entry
    this.onForgotten({ groupId, channelId, ...(left ? { before: left.messages[0].sequence } : {}) })
    return left
  }

  private drop(groupId: string, channelId: string): void {
    this.load().delete(keyOf(groupId, channelId))
    if (this.folder) this.remove(this.path(groupId, channelId))
  }

  private path(groupId: string, channelId: string) {
    return join(this.root, this.folder!, `${keyOf(groupId, channelId)}.json`)
  }

  /** Reads this account's folder once: at most `CACHED_CHANNELS` files, each bounded. */
  private load(): Map<string, CachedChannel> {
    if (this.entries) return this.entries
    const entries = (this.entries = new Map<string, CachedChannel>())
    if (!this.folder) return entries
    const folder = join(this.root, this.folder)
    const found: { entry: CachedChannel; at: number }[] = []
    for (const name of this.names(folder)) {
      const file = this.usable(this.folder, name)
      if (file) found.push(file)
    }
    found.sort((a, b) => a.at - b.at)
    for (const { entry } of found) entries.set(keyOf(entry.groupId, entry.channelId), entry)
    return entries
  }

  /** A file that is whole and still within its time; any other is deleted. */
  private usable(account: string, name: string): { entry: CachedChannel; at: number } | undefined {
    const path = join(this.root, account, name)
    try {
      const { mtimeMs, size } = fs.statSync(path)
      const entry: unknown = size <= CACHED_CHANNEL_BYTES * 4 ? JSON.parse(fs.readFileSync(path, 'utf8')) : undefined
      const left =
        validCached(entry) && name === `${keyOf(entry.groupId, entry.channelId)}.json` ? within(entry, this.now()) : undefined
      if (left && left !== entry) this.write(path, left)
      if (left) return { entry: left, at: mtimeMs }
    } catch {
      // Deleted below, like any other file that cannot be used.
    }
    this.remove(path)
  }

  private names(folder: string, recursive = false): string[] {
    try {
      return fs.readdirSync(folder, { recursive }) as string[]
    } catch {
      return []
    }
  }

  private remove(path: string): void {
    try {
      fs.rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
      this.undeleted.delete(path)
    } catch (error) {
      this.undeleted.add(path)
      // An emptied file is never read back, whatever becomes of its name.
      for (const file of [path, ...this.names(path, true).map((name) => join(path, name))]) {
        try {
          fs.truncateSync(file)
        } catch {
          // Tried again by the next sweep.
        }
      }
      console.warn('[groups] could not delete kept messages', { code: (error as NodeJS.ErrnoException).code })
    }
  }
}

/**
 * The messages this computer first read less than the Group's retention ago. The server sends no message times, so one
 * already old when first read is known to be past its time only by the next read (`floor`).
 */
function within(entry: CachedChannel, now: number): CachedChannel | undefined {
  if (entry.keptUntil <= now) return undefined
  if (!entry.days) return entry
  const first = entry.seen.findIndex((mark) => mark.at + entry.days * DAY_MS > now)
  if (first < 0) return undefined
  if (first === 0) return entry
  const from = BigInt(entry.seen[first].from)
  const messages = entry.messages.filter((m) => BigInt(m.sequence) >= from)
  return messages.length ? { ...entry, ...people(entry, messages), seen: entry.seen.slice(first), messages } : undefined
}

/** Marks messages after the ones kept before as read now, to the hour. Older pages are as old as what follows them. */
function seenSince(before: CachedChannel | undefined, head: string, messages: GroupPage['messages'], now: number) {
  if (!before) return [{ from: '0', at: now }]
  const seen = [...before.seen]
  if (BigInt(head) > BigInt(before.head) && now - seen.at(-1)!.at >= HOUR_MS)
    seen.push({ from: String(BigInt(before.head) + 1n), at: now })
  // Only the marks of messages still kept.
  const start = BigInt(messages[0]?.sequence ?? head)
  const marks = seen.filter((mark, i) => BigInt(mark.from) <= BigInt(head) && !(seen[i + 1] && BigInt(seen[i + 1].from) <= start))
  // A server restored to before every message still marked: what it has is at least as old as those.
  return marks.length ? marks : [{ from: '0', at: seen[0].at }]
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

/** The newest messages that fit one file. */
function fitted(messages: GroupPage['messages']) {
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
