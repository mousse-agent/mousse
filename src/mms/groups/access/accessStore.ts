import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { BotReads } from '../../../shared/groupAccess'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

/** `since`: another one with each approval, so that one given again after it was taken away is not the same one. */
export type Approved = BotReads & { memberId: string; since: number }
export type Approvals = {
  v: 1
  account: string
  groupId: string
  count: number
  bots: Approved[]
  /** Every approval that was carried out. Repeated, it changes nothing, also after the owner took it away. */
  done: { opId: string; request: string }[]
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)
const id = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const all = (value: unknown, rule: (one: any) => boolean) => Array.isArray(value) && value.every((one) => !!one && rule(one))

function valid(value: any, account: string, groupId: string): value is Approvals {
  return value?.v === 1 && value.account === account && value.groupId === groupId && Number.isSafeInteger(value.count) &&
    all(value.bots, (bot) => id(bot.botId) && id(bot.channelId) && id(bot.memberId) && Number.isSafeInteger(bot.since) &&
      all(bot.reads, (read) => id(read.channelId) && all(read.also, id))) &&
    all(value.done, (one) => typeof one.opId === 'string' && typeof one.request === 'string')
}

/**
 * What the owner let their bots read, a file for each Group and account that only the OS vault opens. One that can't be
 * read throws: it is neither no approval nor any.
 */
export class AccessStore {
  /** As on disk, and what was taken away and could not be written yet. */
  private readonly known = new Map<string, Approvals>()

  constructor(private readonly root: string, private readonly codec: () => SecretCodec) {}

  load(account: string, groupId: string): Approvals {
    const name = this.nameOf(account, groupId)
    const known = this.known.get(name)
    if (known) return known
    const read = this.read(name, account, groupId)
    this.known.set(name, read)
    return read
  }

  save(next: Approvals): void {
    const sealed = this.vault().encrypt(JSON.stringify(next))
    if (!sealed) throw refusal('unprotected')
    const name = this.nameOf(next.account, next.groupId)
    try {
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(join(this.root, name), sealed, { mode: 0o600 })
    } catch {
      throw refusal('storage_unavailable')
    }
    this.known.set(name, next)
  }

  /** For less than before: it holds from now on, also when it can't be written. That is thrown, so its owner tries again. */
  narrow(next: Approvals): void {
    this.known.set(this.nameOf(next.account, next.groupId), next)
    this.save(next)
  }

  /** This profile left that Group: what every account approved there goes, for which no vault is needed. */
  deleteGroup(groupId: string): void {
    const start = `${digest(groupId)}-`
    for (const name of [...this.known.keys()]) if (name.startsWith(start)) this.known.delete(name)
    try {
      for (const name of fs.readdirSync(this.root))
        if (name.startsWith(start)) fs.rmSync(join(this.root, name), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn('[groups] approved channel reads could not be deleted', { code: (error as NodeJS.ErrnoException).code })
    }
  }

  private nameOf(account: string, groupId: string): string {
    return `${digest(groupId)}-${digest(account)}.sealed`
  }

  private read(name: string, account: string, groupId: string): Approvals {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(join(this.root, name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { v: 1, account, groupId, count: 0, bots: [], done: [] }
      throw refusal('storage_unavailable')
    }
    try {
      const kept: unknown = JSON.parse(this.vault().decrypt(sealed) ?? '')
      if (valid(kept, account, groupId)) return kept
    } catch {
      // Answered below.
    }
    throw refusal('storage_unavailable')
  }

  private vault(): SecretCodec {
    let codec: SecretCodec | undefined
    try {
      codec = this.codec()
    } catch {
      // Answered below, as without one.
    }
    if (!codec?.osProtected?.()) throw refusal('unprotected')
    return codec
  }
}
