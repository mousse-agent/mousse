import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { GroupSaveUnsent, GroupUnsent, GroupUnsentList, KeptGroupSend } from '../../shared/groups'
import { atomicWriteFileSync, fsyncDirectorySync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { DomainRpcError } from '../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../providers/secretCodec'
import { validUnsent } from './validation'

/** `owner`: whose Groups these were (`ManagedHosted.groupsOwner`), and `profile`: the profile it was written in. */
type Saved = GroupUnsent & { v: 1; profile: string; owner: string }

const FILE = /^([0-9a-f]{32})\.sealed$/
/** How many messages of one account can wait. Each is one of the texts a Group takes. */
export const UNSENT_LIMIT = 100
/** How long an earlier message holds back the later ones of its channel after its window last did something for it. */
const TURN_MS = 30_000

const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const sameSend = (a: KeptGroupSend, b: KeptGroupSend) =>
  a.groupId === b.groupId && a.channelId === b.channelId && a.createdAt === b.createdAt && a.text === b.text && a.mentions.join() === b.mentions.join()

/**
 * The messages written here that no server confirmed yet, each in a file of its own until then, so that closing or
 * losing Mousse loses none.
 *
 * - A file holds the whole request, which never changes, and whose it is. It is written through to the disk before the
 *   window clears its message box, as the OS vault encrypted it. Without a vault (`osProtected`) nothing is written.
 * - Nothing here is deleted but a message that was confirmed, or that its owner removed. A file that can't be read
 *   (a locked keyring, a damaged file) stays where it is and is tried again. Unlike `MessageVault` there is no key that
 *   could be lost for all of them.
 * - Only the account it was written under is told of a message. For anyone else it stays, unmentioned.
 * - One window at a time has a message (`list` hands it over), so no other sends it, or sends it after a Remove.
 */
export class UnsentMessages {
  private entries?: Map<string, Saved>
  /** The window (its connection) that has each message. */
  private readonly holders = new Map<string, string>()
  private readonly active = new Map<string, number>()
  /** Confirmed, but the system did not delete the file. */
  private readonly over = new Set<string>()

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
    if ([...entries.values()].filter((entry) => entry.owner === owner).length >= UNSENT_LIMIT) throw refusal('limit')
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
      messages: messages.map(({ v: _v, profile: _profile, owner: _owner, ...message }) => structuredClone(message)),
      unreadable: this.unreadable
    }
  }

  /** The request of a message this window may send now. */
  request(id: string, window: string): KeptGroupSend {
    const entry = this.held(id, window)
    this.active.set(id, this.now())
    const { groupId, channelId } = entry.input
    for (const other of this.entries!.values()) {
      if (other.order >= entry.order || other.state !== 'queued' || other.owner !== entry.owner) continue
      if (other.input.groupId !== groupId || other.input.channelId !== channelId) continue
      // Another window has an earlier one of this channel on its way.
      if (this.now() - (this.active.get(other.input.clientMessageId) ?? -Infinity) < TURN_MS) throw refusal('busy')
    }
    return structuredClone(entry.input)
  }

  /** Whether it still is this window's to send: not removed, confirmed or left with its account meanwhile. */
  still(id: string, window: string): boolean {
    const entry = this.entries?.get(id)
    return !!entry && this.holders.get(id) === window && this.owner() === entry.owner
  }

  /** It was given up until its owner decides (`failed`), or its owner sends it again, now as the newest one. */
  mark(id: string, state: 'queued' | 'failed', maybe: boolean, window: string): { order: number } {
    const entry = this.held(id, window)
    const order = state === 'queued' ? this.next() : entry.order
    this.write({ ...entry, state, maybe: maybe || entry.maybe, order })
    this.active.set(id, this.now())
    return { order }
  }

  /** Its owner took it back. Once this returns it is never sent again. */
  remove(id: string, window: string): void {
    this.held(id, window)
    if (!this.unlink(id)) throw refusal('storage_unavailable')
    this.drop(id)
  }

  /** The server has it: a receipt said so, or the client matched it to a message it read. */
  confirmed(groupId: string, channelId: string, id: string): void {
    const entry = this.entries?.get(id)
    if (!entry || entry.input.groupId !== groupId || entry.input.channelId !== channelId) return
    this.drop(id)
    // Left on the disk it is sent once more after a restart, and the client answers with the same receipt.
    if (!this.unlink(id)) this.over.add(id)
  }

  /** The window closed: any other may have its messages. Whether one still waits to be sent. */
  release(window: string): boolean {
    let waiting = false
    for (const [id, holder] of [...this.holders]) {
      if (holder !== window) continue
      this.holders.delete(id)
      waiting ||= this.entries?.get(id)?.state === 'queued'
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
    this.active.set(id, this.now())
  }

  private drop(id: string): void {
    this.entries?.delete(id)
    this.holders.delete(id)
    this.active.delete(id)
  }

  /** After every other, also those that can't be read now. */
  private next(): number {
    return Math.max(this.now(), ...[...this.load().values()].map((entry) => entry.order + 1))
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

  /** Whether it is gone from the disk, also after a power cut. */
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
