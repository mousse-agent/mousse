import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, fsyncDirectorySync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { SecretCodec } from '../providers/secretCodec'

const FILE = /^([0-9a-f]{32})\.sealed$/
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
/** Only the fixed code leaves this process. */
export const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')

/** Refuses anyone but the account whose Groups the client holds `now`: it can have changed since the window was told. */
export function onlyOwner(now: string | undefined, asked: string): void {
  if (now === undefined) throw refusal('unavailable')
  if (now !== asked) throw refusal('stale_revision')
}

/**
 * What waits here for a Group's server, one thing in each file, so that closing or losing Mousse loses none of it.
 *
 * - A file is written as the OS vault encrypted it, and outlives this process. A power cut can still take the last ones:
 *   not every system says whether a folder reached the disk (`fsyncDirectorySync`). Without a vault (`osProtected`)
 *   nothing is written.
 * - A file that can't be read (a locked keyring, a damaged file) stays where it is and is tried again. Unlike
 *   `MessageVault` there is no key that could be lost for all of them.
 */
export class SealedFolder<T> {
  private entries?: Map<string, T>
  /** Files that did not open, by their ID: whose they are is not known. */
  unreadable: string[] = []

  constructor(
    private readonly root: string,
    /** For the log, which says nothing else of it: "unsent message". */
    private readonly what: string,
    /** What a file holds, or undefined when it is not one of these. */
    private readonly open: (value: unknown, id: string) => T | undefined,
    private readonly codec: () => SecretCodec
  ) {}

  /** What was read so far. */
  get known(): Map<string, T> | undefined {
    return this.entries
  }

  /** Reads the folder once, and what did not open then again each time. Throws when the folder can't be read. */
  load(): Map<string, T> {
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
    const entries = this.entries ?? new Map<string, T>()
    const codec = ids.length ? this.vault() : undefined
    const unread = ids.filter((id) => {
      const entry = codec && this.read(codec, id)
      if (entry) entries.set(id, entry)
      return !entry
    })
    if (!this.entries && unread.length) console.warn(`[groups] ${this.what}: some can not be read now`, { count: unread.length })
    this.unreadable = unread
    return (this.entries = entries)
  }

  /** It is on this disk when this returns. */
  write(id: string, entry: T): void {
    const codec = this.vault()
    if (!codec) throw refusal('unprotected')
    const text = JSON.stringify(entry)
    try {
      // The vault does not tell a damaged text from a whole one on every system: the digest does.
      const sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(this.path(id), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn(`[groups] ${this.what}: could not be saved`, { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
    this.load().set(id, entry)
  }

  /** Whether its file is gone. What was read of it stays until it is taken out of `known`. */
  unlink(id: string): boolean {
    try {
      fs.rmSync(this.path(id), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
      return true
    } catch (error) {
      console.warn(`[groups] ${this.what}: could not be deleted`, { code: (error as NodeJS.ErrnoException).code })
      return false
    }
  }

  private read(codec: SecretCodec, id: string): T | undefined {
    try {
      const [sum, text] = JSON.parse(codec.decrypt(fs.readFileSync(this.path(id))) ?? '[]') as string[]
      if (typeof text !== 'string' || digest(text) !== sum) return undefined
      return this.open(JSON.parse(text), id)
    } catch {
      return undefined
    }
  }

  private vault(): SecretCodec | undefined {
    try {
      const codec = this.codec()
      return codec.osProtected?.() ? codec : undefined
    } catch {
      return undefined
    }
  }

  private path(id: string): string {
    return join(this.root, `${id}.sealed`)
  }
}

/** One that comes after every other that `before` gives, also after a clock was set back. */
export function nextOrder(before: Iterable<{ order: number }>, now: number): number {
  // Not `Math.max(...orders)`: with no limit on how many wait, a spread can pass more arguments than a call takes.
  let next = now
  for (const { order } of before) if (order + 1 > next) next = order + 1
  return next
}
