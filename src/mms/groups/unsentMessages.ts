import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { GROUP_SEND_NOT_TAKEN, GROUP_SEND_PASSING, type GroupSaveUnsent, type GroupUnsent, type GroupUnsentList, type KeptGroupSend } from '../../shared/groups'
import { atomicWriteFileSync, fsyncDirectorySync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { DomainRpcError } from '../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../providers/secretCodec'
import { validUnsent } from './validation'

/** `owner`: whose Groups these were (`ManagedHosted.groupsOwner`), and `profile`: the profile it was written in. */
type Saved = GroupUnsent & { v: 1; profile: string; owner: string }

const FILE = /^([0-9a-f]{32})\.sealed$/
const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const sameSend = (a: KeptGroupSend, b: KeptGroupSend) =>
  a.groupId === b.groupId && a.channelId === b.channelId && a.createdAt === b.createdAt && a.text === b.text && a.mentions.join() === b.mentions.join() &&
  a.parentId === b.parentId && a.alsoInChannel === b.alsoInChannel && a.everyone === b.everyone && (a.people ?? []).join() === (b.people ?? []).join() &&
  (a.files ?? []).map((f) => f.fileId).join() === (b.files ?? []).map((f) => f.fileId).join()

/**
 * The messages written here that no server confirmed yet, each in a file of its own until then, so that closing or
 * losing Mousse loses none.
 *
 * - A file holds the whole request, which never changes, and whose it is. It is written before the window clears its
 *   message box, as the OS vault encrypted it, and outlives this process. A power cut can still take the last ones: not
 *   every system says whether a folder reached the disk (`fsyncDirectorySync`). Without a vault (`osProtected`) nothing
 *   is written.
 * - Nothing here is deleted but a message that was confirmed, or that its owner removed. A file that can't be read
 *   (a locked keyring, a damaged file) stays where it is and is tried again. Unlike `MessageVault` there is no key that
 *   could be lost for all of them.
 * - Only the account it was written under is told of a message. For anyone else it stays, unmentioned.
 * - One window at a time has a message (`list` hands it over), so no other sends it, or sends it after a Remove.
 * - The messages of a channel go out in their order, whichever window has them: one waits until every earlier one was
 *   confirmed, given up or removed. A window gives up on its own after a while, and one that closes hands them over.
 * - A refusal is final (`answered`): the message is `failed` from then on, and only its owner has it sent again.
 */
export class UnsentMessages {
  private entries?: Map<string, Saved>
  /** The window (its connection) that has each message. */
  private readonly holders = new Map<string, string>()
  /** Those an attempt may have delivered without an answer: also any that a run before this one left waiting. */
  private readonly unclear = new Set<string>()
  /** Given up, but the disk still says that they wait. */
  private readonly unwritten = new Set<string>()
  /** Confirmed, but the system did not delete the file. */
  private readonly over = new Set<string>()

  /** The files of a message nobody waits for any more: it was confirmed or removed. */
  onFilesDone: (fileIds: string[]) => void = () => {}

  constructor(
    private readonly root: string,
    private readonly profile: string,
    /** Whose Groups the client holds now. Undefined while that is not known. */
    private readonly owner: () => string | undefined,
    private readonly codec: () => SecretCodec = createSecretCodec,
    private readonly now: () => number = Date.now
  ) {}

  /** The message is on this disk when this returns. The same one can be saved again, when the answer was lost. */
  save({ owner, ...message }: GroupSaveUnsent, window: string): { order: number } {
    this.mine(owner)
    const entries = this.load()
    const id = message.input.clientMessageId
    const before = entries.get(id)
    if (before) {
      if (before.owner !== owner || before.myMemberId !== message.myMemberId || !sameSend(before.input, message.input)) throw refusal('id_conflict')
      this.hold(id, window)
      return { order: before.order }
    }
    const order = this.next()
    this.write({ ...message, v: 1, profile: this.profile, owner, order, state: 'queued', maybe: false })
    this.hold(id, window)
    return { order }
  }

  /** What waits for this account and no other window has, oldest first. It is this window's from now on. */
  list(owner: string, window: string): GroupUnsentList {
    this.mine(owner)
    const messages = [...this.load().values()]
      .filter((entry) => entry.owner === owner && (this.holders.get(entry.input.clientMessageId) ?? window) === window)
      .sort((a, b) => a.order - b.order)
    for (const { input } of messages) this.hold(input.clientMessageId, window)
    return {
      messages: messages.map(({ v: _v, profile: _profile, owner: _owner, ...message }) => ({
        ...structuredClone(message),
        ...(this.unwritten.has(message.input.clientMessageId) ? { unwritten: true as const } : {})
      })),
      unreadable: this.unreadable
    }
  }

  /** The request of a message this window may send now. */
  request(id: string, window: string): KeptGroupSend {
    const entry = this.held(id, window)
    if (entry.state !== 'queued') throw refusal('held')
    const { groupId, channelId } = entry.input
    for (const other of this.entries!.values()) {
      if (other.order >= entry.order || other.state !== 'queued' || other.owner !== entry.owner) continue
      // Under another membership it is never sent here, so nothing waits for it.
      if (other.input.groupId === groupId && other.input.channelId === channelId && other.myMemberId === entry.myMemberId) throw refusal('busy')
    }
    return structuredClone(entry.input)
  }

  /** Whether it still is this window's to send: not removed, given up, confirmed or left with its account meanwhile. */
  still(id: string, window: string): boolean {
    const entry = this.entries?.get(id)
    return entry?.state === 'queued' && this.holders.get(id) === window && this.owner() === entry.owner
  }

  /**
   * An attempt failed with this. A refusal is kept before the window hears of it: Mousse can stop at any moment, and
   * would send the message by itself after that.
   */
  answered(id: string, code: string | undefined): void {
    const entry = this.entries?.get(id)
    // `withdrawn`: it was not sent, as it is not this window's or this account's any more.
    if (entry?.state !== 'queued' || code === 'withdrawn') return
    if (GROUP_SEND_PASSING.has(code)) {
      if (!GROUP_SEND_NOT_TAKEN.has(code)) this.unclear.add(id)
      return
    }
    try {
      // A conflict does not say that no earlier attempt arrived.
      this.giveUp(entry, code === 'id_conflict' || this.unclear.has(id))
    } catch {
      // It is given up here all the same. The window's own `mark` writes it again, and says when that fails too.
    }
  }

  /** It was given up until its owner decides (`failed`), or its owner sends it again, now as the newest one. */
  mark(id: string, state: 'queued' | 'failed', maybe: boolean, window: string): { order: number } {
    const entry = this.held(id, window)
    if (state === 'failed') {
      if (entry.state !== 'failed' || (maybe && !entry.maybe) || this.unwritten.has(id)) this.giveUp(entry, maybe)
      return { order: entry.order }
    }
    const order = this.next()
    this.write({ ...entry, state, maybe: maybe || entry.maybe, order })
    return { order }
  }

  /** Nothing sends it from now on, also when the disk does not take that. */
  private giveUp(entry: Saved, maybe: boolean): void {
    const id = entry.input.clientMessageId
    const next: Saved = { ...entry, state: 'failed', maybe: maybe || entry.maybe }
    this.entries!.set(id, next)
    this.unwritten.add(id)
    this.write(next)
  }

  /** Its owner took it back. Once this returns it is never sent again. */
  remove(id: string, window: string): void {
    this.held(id, window)
    const { files } = this.entries!.get(id)!.input
    if (!this.unlink(id)) throw refusal('storage_unavailable')
    this.drop(id)
    if (files) this.onFilesDone(files.map((file) => file.fileId))
  }

  /** The server has it: a receipt said so, or the client matched it to a message it read. */
  confirmed(groupId: string, channelId: string, id: string): void {
    const entry = this.entries?.get(id)
    if (!entry || entry.input.groupId !== groupId || entry.input.channelId !== channelId) return
    this.drop(id)
    // Left on the disk it is sent once more after a restart, and the client answers with the same receipt.
    if (!this.unlink(id)) this.over.add(id)
    else if (entry.input.files) this.onFilesDone(entry.input.files.map((file) => file.fileId))
  }

  /** Every file the kept messages name, of whichever account. Undefined while some of them can't be read. */
  files(): ReadonlySet<string> | undefined {
    try {
      const entries = this.load()
      return this.unreadable.length ? undefined : new Set([...entries.values()].flatMap(({ input }) => (input.files ?? []).map((file) => file.fileId)))
    } catch {
      return undefined
    }
  }

  /** The window closed: any other may have its messages. Whether one still waits to be sent, or to be kept as given up. */
  release(window: string): boolean {
    let waiting = false
    for (const [id, holder] of [...this.holders]) {
      if (holder !== window) continue
      this.holders.delete(id)
      waiting ||= this.entries?.get(id)?.state === 'queued' || this.unwritten.has(id)
    }
    return waiting
  }

  /** Files that did not open, by the ID of their message: whose they are is not known. */
  private unreadable: string[] = []

  /** The account can have changed since the window was told whose Groups these are. */
  private mine(owner: string): void {
    const now = this.owner()
    if (now === undefined) throw refusal('unavailable')
    if (now !== owner) throw refusal('stale_revision')
  }

  private held(id: string, window: string): Saved {
    const entry = this.load().get(id)
    if (!entry && this.unreadable.includes(id)) throw refusal('storage_unavailable')
    if (!entry || this.holders.get(id) !== window) throw refusal('not_found')
    this.mine(entry.owner)
    return entry
  }

  private hold(id: string, window: string): void {
    this.holders.set(id, window)
  }

  private drop(id: string): void {
    this.entries?.delete(id)
    this.holders.delete(id)
    this.unclear.delete(id)
    this.unwritten.delete(id)
  }

  /** After every other, also those that can't be read now. */
  private next(): number {
    // Not `Math.max(...orders)`: with no limit on how many wait, a spread can pass more arguments than a call takes.
    let next = this.now()
    for (const entry of this.load().values()) if (entry.order + 1 > next) next = entry.order + 1
    return next
  }

  private write(entry: Saved): void {
    const id = entry.input.clientMessageId
    const codec = this.vault()
    if (!codec) throw refusal('unprotected')
    const text = JSON.stringify(entry)
    let sealed: Buffer | null = null
    try {
      // The vault does not tell a damaged text from a whole one on every system: the digest does.
      sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(this.path(id), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn('[groups] an unsent message could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
    this.load().set(id, entry)
    this.unwritten.delete(id)
  }

  private vault(): SecretCodec | undefined {
    try {
      const codec = this.codec()
      return codec.osProtected?.() ? codec : undefined
    } catch {
      return undefined
    }
  }

  /** Reads the folder once, and what did not open then again each time. Throws when the folder can't be read. */
  private load(): Map<string, Saved> {
    if (this.entries && !this.unreadable.length) return this.entries
    let ids = this.unreadable
    if (!this.entries) {
      try {
        ids = fs.readdirSync(this.root).flatMap((name) => FILE.exec(name)?.[1] ?? [])
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refusal('storage_unavailable')
        ids = []
      }
    }
    const entries = this.entries ?? new Map<string, Saved>()
    const codec = ids.length ? this.vault() : undefined
    const unread = ids.filter((id) => {
      const entry = codec && this.read(codec, id)
      if (entry) entries.set(id, entry)
      if (entry?.state === 'queued') this.unclear.add(id)
      return !entry
    })
    if (!this.entries && unread.length) console.warn('[groups] some unsent messages can not be read now', { count: unread.length })
    this.unreadable = unread
    return (this.entries = entries)
  }

  private read(codec: SecretCodec, id: string): Saved | undefined {
    try {
      const [sum, text] = JSON.parse(codec.decrypt(fs.readFileSync(this.path(id))) ?? '[]') as string[]
      if (typeof text !== 'string' || digest(text) !== sum) return undefined
      const { v, profile, owner, ...message } = JSON.parse(text) as Saved
      const whole = v === 1 && profile === this.profile && typeof owner === 'string' && validUnsent(message) && message.input.clientMessageId === id
      return whole ? { v, profile, owner, ...message } : undefined
    } catch {
      return undefined
    }
  }

  /** Whether its file is gone. */
  private unlink(id: string): boolean {
    try {
      fs.rmSync(this.path(id), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
      return true
    } catch (error) {
      console.warn('[groups] an unsent message could not be deleted', { code: (error as NodeJS.ErrnoException).code })
      return false
    }
  }

  private path(id: string): string {
    return join(this.root, `${id}.sealed`)
  }
}
